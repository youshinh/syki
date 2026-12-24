// Unit tests for chrome_layout.js (toolbar / right-click menu visibility and order).
const assert = require('assert');

require('./chrome_layout.js');
const CL = globalThis.ChromeLayout;

const { createMockClassList, createMockNode } = require('../../tests/helpers/mock_dom.js');

// ---- a minimal DOM: just what the module touches -------------------------------------------
function makeDoc() {
  const byId = new Map();
  const doc = {
    mutations: 0,
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => createNode(tag),
    register(el) { byId.set(el.id, el); return el; }
  };
  function createNode(tag, id, opts = {}) {
    const initialClasses = opts.className ? opts.className.split(' ').filter(Boolean) : [];
    const el = createMockNode(tag, doc, {
      id: id || '',
      textContent: opts.text || '',
      attrs: opts.title ? { title: opts.title } : undefined,
      clearChildrenOnTextContent: true,
    });
    el.mutations = 0;
    let prevSet = new Set(initialClasses);
    el.classList = createMockClassList(initialClasses, {
      onChange(classes) {
        if (classes.size !== prevSet.size || Array.from(classes).some((c) => !prevSet.has(c))) {
          el.mutations++;
          prevSet = new Set(classes);
        }
      },
    });
    const origInsertBefore = el.insertBefore.bind(el);
    el.insertBefore = (child, ref) => {
      const res = origInsertBefore(child, ref);
      el.mutations++;
      doc.mutations++;
      return res;
    };
    el.cloneNode = () => createNode(el.tagName.toLowerCase(), '', { className: el.className });
    el.fire = (type) => el.dispatch(type, { target: el });
    return el;
  }
  doc.createNode = createNode;
  return doc;
}

// Toolbar: [a b c] | [d settings help]; context menu: [1 2] | [3] | [4 5]
function build() {
  const doc = makeDoc();
  const toolbar = doc.register(doc.createNode('div', 'header-actions'));
  const mk = (tag, id, opts) => {
    const e = doc.createNode(tag, id, opts);
    if (tag === 'button') e.appendChild(doc.createNode('svg', ''));
    return e;
  };
  const divider = (cls) => doc.createNode('div', '', { className: cls });
  const btn = (id, title) => mk('button', id, { title });
  [btn('btn-a', 'Open File (Ctrl+O)'), btn('btn-b', 'ファイルを開く（Ctrl+B）'), btn('btn-c', 'Split Editor Right (Ctrl+\\)'),
    divider('header-divider'),
    btn('btn-d', 'Mobile Drop (QR sync) (Ctrl+Shift+U)'), btn('btn-settings', 'Settings'), btn('btn-help', 'Help & Documentation')]
    .forEach((e) => { toolbar.appendChild(e); doc.register(e); });

  const menu = doc.register(doc.createNode('div', 'context-menu'));
  const item = (id, text) => {
    const e = doc.createNode('div', id, { className: 'menu-item' });
    e.appendChild(doc.createNode('svg', ''));
    e.appendChild(doc.createNode('span', '', { className: 'menu-label', text }));
    return e;
  };
  [item('ctx-1', 'Undo'), item('ctx-2', 'Redo'), divider('menu-divider'), item('ctx-3', 'Cut'),
    divider('menu-divider'), item('ctx-4', 'Find...'), item('ctx-5', 'Replace...')]
    .forEach((e) => { menu.appendChild(e); doc.register(e); });
  return { doc, toolbar, menu };
}

const ids = (container) => container.children.map((c) => c.id || (c.classList.contains('layout-hidden') ? '|(hidden)' : '|'));
const order = (container) => container.children.filter((c) => c.id).map((c) => c.id);
const fresh = () => { for (const k of ['toolbar', 'context']) Object.assign(CL._state[k], { defaults: null, applied: null, dirty: false, visible: null }); };
const dividerStates = (container, cls) => container.children.filter((c) => c.classList.contains(cls)).map((c) => !c.classList.contains('layout-hidden'));

// 1. A never-customised layout must not touch the DOM at all (the start-up cost promise).
{
  fresh();
  const { doc, toolbar, menu } = build();
  const before = doc.mutations + toolbar.children.reduce((n, c) => n + c.mutations, 0) + menu.children.reduce((n, c) => n + c.mutations, 0);
  assert.strictEqual(CL._apply('toolbar', { order: [], hidden: [] }, doc), false);
  assert.strictEqual(CL._apply('toolbar', undefined, doc), false);
  CL.applyAll({ general: {} }, doc);
  CL.applyAll({}, doc);
  CL.applyAll(null, doc);
  const after = doc.mutations + toolbar.children.reduce((n, c) => n + c.mutations, 0) + menu.children.reduce((n, c) => n + c.mutations, 0);
  assert.strictEqual(after, before, 'default layouts must leave the markup untouched');
  assert.strictEqual(CL.hasVisibleItems('toolbar'), true);
  console.log('PASS: a default layout is a no-op');
}

// 2. Hiding: items get the class, the locked Settings button can never be hidden, unknown ids are ignored.
{
  fresh();
  const { doc, toolbar } = build();
  CL._apply('toolbar', { order: [], hidden: ['btn-b', 'btn-settings', 'btn-does-not-exist'] }, doc);
  const hiddenIds = toolbar.children.filter((c) => c.id && c.classList.contains('layout-hidden')).map((c) => c.id);
  assert.deepStrictEqual(hiddenIds, ['btn-b'], 'only btn-b is hidden; btn-settings is locked');
  assert.deepStrictEqual(dividerStates(toolbar, 'header-divider'), [true], 'both sides still have icons: the divider stays');
  console.log('PASS: hiding works and Settings is never hidden');
}

// 3. Dividers only sit between two visible runs.
{
  fresh();
  const { doc, toolbar } = build();
  CL._apply('toolbar', { order: [], hidden: ['btn-a', 'btn-b', 'btn-c'] }, doc);
  assert.deepStrictEqual(dividerStates(toolbar, 'header-divider'), [false], 'nothing visible before it: no divider');
  CL._apply('toolbar', { order: [], hidden: ['btn-d', 'btn-help'] }, doc);
  assert.deepStrictEqual(dividerStates(toolbar, 'header-divider'), [true], 'Settings (locked) keeps the second group alive');

  const ctx = build();
  CL._apply('context', { order: [], hidden: ['ctx-3'] }, ctx.doc);
  assert.strictEqual(dividerStates(ctx.menu, 'menu-divider').filter(Boolean).length, 1, 'two dividers must not end up adjacent');
  CL._apply('context', { order: [], hidden: ['ctx-1', 'ctx-2'] }, ctx.doc);
  assert.deepStrictEqual(dividerStates(ctx.menu, 'menu-divider'), [false, true], 'no divider above the first visible item');
  CL._apply('context', { order: [], hidden: ['ctx-4', 'ctx-5'] }, ctx.doc);
  assert.deepStrictEqual(dividerStates(ctx.menu, 'menu-divider'), [true, false], 'no divider below the last visible item');
  console.log('PASS: dividers collapse correctly');
}

// 4. The menu can be emptied: the right-click handler is told in O(1).
{
  fresh();
  const { doc } = build();
  CL._apply('context', { order: [], hidden: ['ctx-1', 'ctx-2', 'ctx-3', 'ctx-4', 'ctx-5'] }, doc);
  assert.strictEqual(CL.hasVisibleItems('context'), false);
  CL._apply('context', { order: [], hidden: ['ctx-1'] }, doc);
  assert.strictEqual(CL.hasVisibleItems('context'), true);
  console.log('PASS: an empty menu is reported');
}

// 5. Ordering happens inside a group and never across dividers.
{
  fresh();
  const { doc, toolbar } = build();
  CL._apply('toolbar', { order: ['btn-c', 'btn-a', 'btn-b', 'btn-help', 'btn-settings', 'btn-d'], hidden: [] }, doc);
  assert.deepStrictEqual(ids(toolbar), ['btn-c', 'btn-a', 'btn-b', '|', 'btn-help', 'btn-settings', 'btn-d']);

  // an order that tries to pull a group-2 button into group 1 is honoured only inside its own group
  fresh();
  const other = build();
  CL._apply('toolbar', { order: ['btn-d', 'btn-a', 'btn-b', 'btn-c'], hidden: [] }, other.doc);
  assert.deepStrictEqual(ids(other.toolbar), ['btn-a', 'btn-b', 'btn-c', '|', 'btn-d', 'btn-settings', 'btn-help']);
  console.log('PASS: order is per group');
}

// 6. Items the saved order does not know keep their default place, after the known ones.
{
  fresh();
  const { doc, toolbar } = build();
  CL._apply('toolbar', { order: ['btn-b', 'btn-a'], hidden: [] }, doc); // btn-c (added later) not mentioned
  assert.deepStrictEqual(ids(toolbar).slice(0, 3), ['btn-b', 'btn-a', 'btn-c']);
  console.log('PASS: newly added items are not lost');
}

// 7. Repeating the same layout is free; changing it applies again.
{
  fresh();
  const { doc, toolbar } = build();
  const layout = { order: ['btn-b', 'btn-a', 'btn-c'], hidden: ['btn-help'] };
  assert.strictEqual(CL._apply('toolbar', layout, doc), true);
  const settled = toolbar.children.reduce((n, c) => n + c.mutations, 0) + doc.mutations;
  assert.strictEqual(CL._apply('toolbar', layout, doc), false, 'same signature: nothing to do');
  assert.strictEqual(toolbar.children.reduce((n, c) => n + c.mutations, 0) + doc.mutations, settled);
  layout.hidden = [];
  assert.strictEqual(CL._apply('toolbar', layout, doc), true);
  console.log('PASS: applying is idempotent and change-aware');
}

// 8. Reset brings back the original order and applies each surface's calm hidden defaults.
{
  fresh();
  const { doc, toolbar } = build();
  const layout = CL.ensureLayout({ general: {} }, 'toolbar');
  CL._apply('toolbar', { order: ['btn-c', 'btn-b', 'btn-a', 'btn-help', 'btn-settings', 'btn-d'], hidden: ['btn-a', 'btn-b'] }, doc);
  assert.notDeepStrictEqual(order(toolbar), ['btn-a', 'btn-b', 'btn-c', 'btn-d', 'btn-settings', 'btn-help']);
  CL.reset('toolbar', layout, doc);
  assert.deepStrictEqual(layout.order, [], 'reset clears layout.order');
  assert.deepStrictEqual(layout.hidden, CL.CALM_TOOLBAR_HIDDEN, 'reset sets layout.hidden to calm toolbar defaults');
  assert.notStrictEqual(layout.hidden, CL.CALM_TOOLBAR_HIDDEN, 'reset assigns a fresh copy of CALM_TOOLBAR_HIDDEN');
  assert.deepStrictEqual(ids(toolbar), ['btn-a', 'btn-b', 'btn-c', '|', 'btn-d', 'btn-settings', 'btn-help'], 'default order is restored');
  const hiddenIds = toolbar.children.filter((c) => c.id && c.classList.contains('layout-hidden')).map((c) => c.id);
  assert.deepStrictEqual(hiddenIds, ['btn-help'], 'only calm-hidden toolbar items are hidden after reset');
  assert(!doc.getElementById('btn-settings').classList.contains('layout-hidden'), 'btn-settings remains visible after reset');
  assert.strictEqual(CL._state.toolbar.dirty, true, 'calm defaults mark surface state dirty so empty legacy restore can reapply');
  assert.deepStrictEqual(CL.defaultLayout('toolbar'), CL.calmToolbarLayout(), 'defaultLayout(toolbar) matches calmToolbarLayout()');
  assert.deepStrictEqual(CL.defaultLayout('context'), CL.calmContextMenuLayout(), 'defaultLayout(context) matches calmContextMenuLayout()');
  console.log('PASS: reset restores original order and applies calm defaults');
}

// 9. move(): swaps inside the group, refuses at the edges, records the whole order.
{
  fresh();
  const { doc, toolbar } = build();
  const layout = { order: [], hidden: [] };
  assert.strictEqual(CL._move('toolbar', layout, 'btn-b', -1, doc), true);
  assert.deepStrictEqual(order(toolbar).slice(0, 3), ['btn-b', 'btn-a', 'btn-c']);
  assert.strictEqual(layout.order.length, 6, 'the whole order is stored, all groups');
  assert.strictEqual(CL._move('toolbar', layout, 'btn-b', -1, doc), false, 'already first in its group');
  assert.strictEqual(CL._move('toolbar', layout, 'btn-d', -1, doc), false, 'first of the second group: cannot cross the divider');
  assert.strictEqual(CL._move('toolbar', layout, 'btn-c', 1, doc), false, 'last of its group');
  assert.strictEqual(CL._move('toolbar', layout, 'nope', 1, doc), false);
  assert.strictEqual(CL._move('toolbar', layout, 'btn-settings', 1, doc), true, 'Settings can be moved');
  assert.deepStrictEqual(order(toolbar).slice(3), ['btn-d', 'btn-help', 'btn-settings']);
  console.log('PASS: move() swaps within a group only');
}

// 10. Labels: shortcut hints are stripped from tooltips and extractable.
{
  assert.strictEqual(CL.stripShortcut('Open File (Ctrl+O)'), 'Open File');
  assert.strictEqual(CL.stripShortcut('ファイルを開く（Ctrl+O）'), 'ファイルを開く');
  assert.strictEqual(CL.stripShortcut('Split Editor Right (Ctrl+\\)'), 'Split Editor Right');
  assert.strictEqual(CL.stripShortcut('Mobile Drop (QR sync) (Ctrl+Shift+U)'), 'Mobile Drop (QR sync)');
  assert.strictEqual(CL.stripShortcut('Settings'), 'Settings');
  assert.strictEqual(CL.stripShortcut('Help & Documentation'), 'Help & Documentation');
  assert.strictEqual(CL.extractShortcut('Open File (Ctrl+O)'), 'Ctrl+O');
  assert.strictEqual(CL.extractShortcut('ファイルを開く（Ctrl+O）'), 'Ctrl+O');
  assert.strictEqual(CL.extractShortcut('Split Editor Right (Ctrl+\\)'), 'Ctrl+\\');
  assert.strictEqual(CL.extractShortcut('Mobile Drop (QR sync) (Ctrl+Shift+U)'), 'Ctrl+Shift+U');
  assert.strictEqual(CL.extractShortcut('Settings'), '');
  assert.strictEqual(CL.extractShortcut('Help & Documentation'), '');
  console.log('PASS: tooltip shortcuts are stripped and extracted from labels');
}

// 11. The settings editor: rows, icons, labels, locked / edge states, and it drives the layout.
{
  fresh();
  const { doc, toolbar, menu } = build();
  const layout = { order: [], hidden: [] };
  const host = doc.createNode('div', 'host');
  let changes = 0;
  const opts = { doc, labels: { up: 'Move up', down: 'Move down', locked: 'Always shown' }, onChange: () => { changes++; } };

  CL.renderEditor('toolbar', host, layout, opts);
  assert.strictEqual(host.children.length, 2, 'one block per group');
  const rows = host.children.flatMap((g) => g.children);
  assert.strictEqual(rows.length, 6, 'one row per icon');
  const rowLabel = (row) => row.children[2].textContent;
  assert.deepStrictEqual(rows.map(rowLabel), ['Open File', 'ファイルを開く', 'Split Editor Right', 'Mobile Drop (QR sync)', 'Settings', 'Help & Documentation']);
  assert(rows.every((r) => r.children[1].children.length === 1), 'each row shows a copy of the real icon');
  const checkOf = (row) => row.children[0];
  const upOf = (row) => row.children[3];
  const downOf = (row) => row.children[4];
  assert(checkOf(rows[4]).disabled && rows[4].title === 'Always shown', 'Settings cannot be unticked');
  assert(upOf(rows[0]).disabled && !downOf(rows[0]).disabled, 'first row: no up');
  assert(downOf(rows[2]).disabled && upOf(rows[3]).disabled, 'group edges: no crossing over the divider');
  assert(rows.every((r) => checkOf(r).checked));

  // unticking hides the real button immediately
  checkOf(rows[1]).checked = false;
  checkOf(rows[1]).fire('change');
  assert(toolbar.children.find((c) => c.id === 'btn-b').classList.contains('layout-hidden'));
  assert.deepStrictEqual(layout.hidden, ['btn-b']);
  assert.strictEqual(changes, 1);

  // the down arrow reorders the real toolbar and redraws the rows
  downOf(rows[0]).fire('click');
  assert.deepStrictEqual(order(toolbar).slice(0, 3), ['btn-b', 'btn-a', 'btn-c']);
  const rowsAfter = host.children.flatMap((g) => g.children);
  assert.strictEqual(rowLabel(rowsAfter[0]), 'ファイルを開く');
  assert(!checkOf(rowsAfter[0]).checked, 'the redrawn row keeps its hidden state');
  assert.strictEqual(changes, 2);

  // context menu: labels come from the menu's own text
  const menuHost = doc.createNode('div', 'menu-host');
  CL.renderEditor('context', menuHost, { order: [], hidden: [] }, opts);
  assert.deepStrictEqual(menuHost.children.flatMap((g) => g.children).map(rowLabel), ['Undo', 'Redo', 'Cut', 'Find...', 'Replace...']);
  assert.strictEqual(menuHost.children.length, 3);
  console.log('PASS: the editor lists, hides and reorders real items');
}

// 12. ensureLayout tolerates whatever is in a saved config.
{
  const config = { general: { toolbarLayout: { order: ['a', 1, null], hidden: 'oops' } } };
  const layout = CL.ensureLayout(config, 'toolbar');
  assert.deepStrictEqual(layout, { order: ['a'], hidden: [] });
  assert.deepStrictEqual(CL.ensureLayout({}, 'context'), { order: [], hidden: [] });
  console.log('PASS: malformed saved layouts are sanitised');
}

// 14. CALM_TOOLBAR_HIDDEN leaves the 5 calm header buttons visible (+ 2 in #tab-index-left = 7 total) and contains only real #header-actions button IDs.
{
  const fs = require('fs');
  const path = require('path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const headerMatch = html.match(/<div id="header-actions">([\s\S]*?)<\/div>\s*<\/header>/);
  assert.ok(headerMatch, 'header-actions block exists in index.html');
  const allHeaderIds = Array.from(headerMatch[1].matchAll(/<button[^>]*\bid="([^"]+)"/g), (m) => m[1]);
  const headerIds = new Set(allHeaderIds);
  const hidden = CL.CALM_TOOLBAR_HIDDEN;
  const expectedHidden = [
    'btn-new-file', 'btn-open-file', 'btn-open-folder', 'btn-search-scraps',
    'btn-voice-input', 'btn-quick-capture',
    'btn-toggle-split', 'btn-preview-side', 'btn-agent-side', 'btn-zen', 'btn-fullscreen',
    'btn-help'
  ];
  assert.deepStrictEqual(hidden.slice().sort(), expectedHidden.slice().sort(), 'CALM_TOOLBAR_HIDDEN must match the 12 hidden toolbar IDs');
  assert.strictEqual(hidden.includes('btn-mobile-drop'), false, 'btn-mobile-drop does not exist and must not be listed');
  for (const id of hidden) {
    assert.ok(headerIds.has(id), `CALM_TOOLBAR_HIDDEN id "${id}" must exist in #header-actions`);
  }
  const hiddenSet = new Set(hidden);
  const visibleToolIds = allHeaderIds.filter((id) => id !== 'btn-header-overflow' && !hiddenSet.has(id));
  assert.deepStrictEqual(
    visibleToolIds,
    ['btn-save-file', 'btn-find', 'btn-header-llm', 'btn-toggle-preview', 'btn-settings'],
    'fresh calm profile must leave exactly the 5 core buttons visible in #header-actions'
  );
  console.log('PASS: CALM_TOOLBAR_HIDDEN leaves 5 calm header buttons visible and has no nonexistent IDs');
}

// 15. CALM_CONTEXT_MENU_HIDDEN keeps the 11 core editing items visible, leaves agent items dynamically gated, and collapses dividers cleanly.
{
  const fs = require('fs');
  const path = require('path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'partials', 'context-menu.html'), 'utf8');
  const ctxMatch = html.match(/<div id="context-menu"[^>]*>([\s\S]*?)<\/div>\s*<!-- Context Submenu/);
  assert.ok(ctxMatch, '#context-menu block exists in partials/context-menu.html');
  const block = ctxMatch[1];

  const coreIds = [
    'ctx-undo', 'ctx-redo', 'ctx-cut', 'ctx-copy', 'ctx-paste', 'ctx-select-all',
    'ctx-find', 'ctx-replace', 'ctx-llm-query', 'ctx-ai-correct', 'ctx-toggle-preview'
  ];
  const agentIds = [
    'ctx-harness-template', 'ctx-harness-start', 'ctx-harness-stop',
    'ctx-session-dispatch', 'ctx-session-continue-existing', 'ctx-session-continue-new', 'ctx-session-review'
  ];

  // Parse all .menu-item and .menu-divider children in order
  const tokenRe = /<div class="([^"]*)"(?:\s+id="([^"]+)")?[^>]*>/g;
  const doc = makeDoc();
  const menu = doc.register(doc.createNode('div', 'context-menu'));
  const allMenuIds = new Set();
  let m;
  while ((m = tokenRe.exec(block)) !== null) {
    const cls = m[1];
    const id = m[2] || '';
    if (cls.includes('menu-divider')) {
      menu.appendChild(doc.createNode('div', '', { className: cls }));
    } else if (cls.includes('menu-item') && id) {
      allMenuIds.add(id);
      const item = doc.createNode('div', id, { className: cls });
      menu.appendChild(item);
      doc.register(item);
    }
  }

  const hidden = CL.CALM_CONTEXT_MENU_HIDDEN;
  assert.ok(Array.isArray(hidden) && hidden.length > 0, 'CALM_CONTEXT_MENU_HIDDEN must be a non-empty array');
  for (const id of hidden) {
    assert.ok(allMenuIds.has(id), `CALM_CONTEXT_MENU_HIDDEN id "${id}" must exist in #context-menu`);
    assert.strictEqual(coreIds.includes(id), false, `core item "${id}" must not be hidden in calm preset`);
    assert.strictEqual(agentIds.includes(id), false, `agent item "${id}" must be dynamically gated, not layout-hidden`);
  }
  for (const id of agentIds) {
    const el = doc.getElementById(id);
    assert.ok(el && el.classList.contains('hidden'), `agent item "${id}" must start hidden in index.html`);
  }

  fresh();
  const layout = CL.calmContextMenuLayout();
  assert.deepStrictEqual(layout, { order: [], hidden: hidden.slice() });
  CL._apply('context', layout, doc);

  const visibleItems = menu.children
    .filter((c) => c.classList.contains('menu-item') && !c.classList.contains('layout-hidden') && !c.classList.contains('hidden'))
    .map((c) => c.id);
  assert.deepStrictEqual(visibleItems, coreIds, 'new profile context menu must show exactly the 11 core items');

  // Verify no leading, trailing, or consecutive visible dividers
  const visibleSequence = menu.children
    .filter((c) => (c.classList.contains('menu-divider') && !c.classList.contains('layout-hidden'))
      || (c.classList.contains('menu-item') && !c.classList.contains('layout-hidden') && !c.classList.contains('hidden')))
    .map((c) => (c.classList.contains('menu-divider') ? '|' : c.id));
  assert.notStrictEqual(visibleSequence[0], '|', 'no leading divider');
  assert.notStrictEqual(visibleSequence[visibleSequence.length - 1], '|', 'no trailing divider');
  for (let i = 1; i < visibleSequence.length; i++) {
    assert.ok(!(visibleSequence[i] === '|' && visibleSequence[i - 1] === '|'), 'no consecutive dividers');
  }

  // Revealing an agent item + syncDividers restores the divider before the agent group
  doc.getElementById('ctx-session-dispatch').classList.remove('hidden');
  CL.syncDividers('context', doc);
  const withAgent = menu.children
    .filter((c) => (c.classList.contains('menu-divider') && !c.classList.contains('layout-hidden'))
      || (c.classList.contains('menu-item') && !c.classList.contains('layout-hidden') && !c.classList.contains('hidden')))
    .map((c) => (c.classList.contains('menu-divider') ? '|' : c.id));
  assert.strictEqual(withAgent[withAgent.length - 1], 'ctx-session-dispatch');
  assert.strictEqual(withAgent[withAgent.length - 2], '|', 'divider appears before newly revealed agent group');

  // Hiding it again collapses the trailing divider
  doc.getElementById('ctx-session-dispatch').classList.add('hidden');
  CL.syncDividers('context', doc);
  const afterHide = menu.children
    .filter((c) => (c.classList.contains('menu-divider') && !c.classList.contains('layout-hidden'))
      || (c.classList.contains('menu-item') && !c.classList.contains('layout-hidden') && !c.classList.contains('hidden')))
    .map((c) => (c.classList.contains('menu-divider') ? '|' : c.id));
  assert.notStrictEqual(afterHide[afterHide.length - 1], '|', 'trailing divider collapses when agent group hides');

  console.log('PASS: CALM_CONTEXT_MENU_HIDDEN shows 11 core items and collapses dividers cleanly');
}

// 16. Responsive overflow trigger (#btn-header-overflow) activates only on width overflow, reserves triggerW only when overflowing, and respects body.tabs-top.
{
  fresh();
  const { doc, toolbar } = build();
  const header = doc.register(doc.createNode('header', 'header'));
  const title = doc.register(doc.createNode('div', 'header-title'));
  header.appendChild(title);
  header.appendChild(toolbar);

  const overflowBtn = doc.createNode('button', 'btn-header-overflow', { title: 'More actions' });
  overflowBtn.setAttribute = (k, v) => { overflowBtn.attrs[k] = String(v); };
  toolbar.appendChild(overflowBtn);
  doc.register(overflowBtn);

  // Excluded from toolbar customization
  CL._apply('toolbar', { order: ['btn-header-overflow', 'btn-a'], hidden: ['btn-header-overflow', 'btn-b'] }, doc);
  assert(!overflowBtn.classList.contains('layout-hidden'), '#btn-header-overflow must never be hidden by toolbar layout');
  assert.strictEqual(toolbar.children[toolbar.children.length - 1], overflowBtn, '#btn-header-overflow must stay at the end');

  // getLayoutHiddenToolbarButtons returns layout-hidden buttons in DOM order and excludes dynamically hidden ones
  assert.deepStrictEqual(CL.getLayoutHiddenToolbarButtons(doc).map((e) => e.id), ['btn-b'], 'returns layout-hidden toolbar buttons');
  doc.getElementById('btn-b').classList.add('hidden');
  assert.deepStrictEqual(CL.getLayoutHiddenToolbarButtons(doc).map((e) => e.id), [], 'excludes dynamically hidden buttons');
  doc.getElementById('btn-b').classList.remove('hidden');

  // Narrow viewport (320px, available after 86px title + 8px pad = 226px):
  // 5 enabled buttons + divider = 5*28 + 9 + 5*2 = 159 <= 226 -> all 5 fit, so trigger stays hidden despite layout-hidden btn-b!
  let overflowed = CL.recomputeToolbarOverflow(doc, { headerWidth: 320 });
  assert.deepStrictEqual(overflowed.map((e) => e.id), [], 'all 5 enabled buttons fit at 320px');
  assert(!overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), 'overflow trigger stays hidden when enabled buttons fit even with layout-hidden buttons');
  assert.strictEqual(overflowBtn.getAttribute('aria-expanded'), 'false', 'aria-expanded stays false when trigger is hidden');

  // Tight viewport (260px, available = 260 - 8 - 86 = 166px):
  // 5 enabled buttons + divider = 159px <= 166px -> triggerW is NOT reserved when buttons fit!
  overflowed = CL.recomputeToolbarOverflow(doc, { headerWidth: 260 });
  assert.deepStrictEqual(overflowed.map((e) => e.id), [], 'trigger width is not reserved when all enabled buttons fit');
  assert(!overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), 'overflow trigger stays hidden at 260px when buttons fit');
  assert(!doc.getElementById('btn-b').classList.contains(CL.OVERFLOW_CLASS), 'layout-hidden button never receives overflow class');

  // Overflow threshold (250px, available = 250 - 8 - 86 = 156px < 159px):
  // Enabled buttons exceed available width -> triggerW (28 + 2 = 30px) is now reserved (budget = 126px), overflowing right-side buttons.
  overflowed = CL.recomputeToolbarOverflow(doc, { headerWidth: 250 });
  assert.deepStrictEqual(overflowed.map((e) => e.id), ['btn-settings', 'btn-help'], 'trigger width is reserved once buttons overflow');
  assert(overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), 'overflow trigger activates when buttons overflow');
  assert(!doc.getElementById('btn-b').classList.contains(CL.OVERFLOW_CLASS), 'layout-hidden button never receives overflow class');

  // Very narrow viewport (180px, available = 180 - 8 - 86 = 86px): budget = 86 - 28 - 2 = 56px -> only 1 button fits (28px; 2 would need 58px)
  overflowed = CL.recomputeToolbarOverflow(doc, { headerWidth: 180 });
  assert.deepStrictEqual(overflowed.map((e) => e.id), ['btn-c', 'btn-d', 'btn-settings', 'btn-help'], 'right-side enabled buttons overflow; layout-hidden btn-b is excluded');
  assert(overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), 'overflow trigger shows when buttons overflow');
  assert(!toolbar.children.find((c) => c.id === 'btn-b').classList.contains(CL.OVERFLOW_CLASS), 'layout-hidden button must not get overflow class');
  assert(toolbar.children.find((c) => c.classList.contains('header-divider')).classList.contains(CL.OVERFLOW_CLASS), 'orphaned divider collapses when second group overflows');

  // Wide viewport (1280px) with layout-hidden btn-b: all enabled buttons return inline, trigger hides automatically
  overflowed = CL.recomputeToolbarOverflow(doc, { headerWidth: 1280 });
  assert.deepStrictEqual(overflowed, [], 'no buttons overflow at 1280px');
  assert(!overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), 'overflow trigger hides at 1280px even when layout-hidden buttons exist');
  assert.strictEqual(overflowBtn.getAttribute('aria-expanded'), 'false', 'aria-expanded resets when trigger hides');
  assert(toolbar.children.find((c) => c.id === 'btn-b').classList.contains('layout-hidden'), 'layout-hidden state is preserved across overflow recomputations');

  // body.tabs-top forces #btn-new-file and #btn-open-file visible even when layout-hidden
  const body = doc.createNode('body', '');
  doc.body = body;
  const btnNewFile = doc.createNode('button', 'btn-new-file', { title: 'New Tab (Ctrl+N)' });
  const btnOpenFile = doc.createNode('button', 'btn-open-file', { title: 'Open File (Ctrl+O)' });
  toolbar.insertBefore(btnNewFile, toolbar.children[0]);
  toolbar.insertBefore(btnOpenFile, toolbar.children[1]);
  doc.register(btnNewFile);
  doc.register(btnOpenFile);
  CL._apply('toolbar', { order: [], hidden: ['btn-new-file', 'btn-open-file', 'btn-b'] }, doc);
  assert.deepStrictEqual(
    CL.getLayoutHiddenToolbarButtons(doc).map((e) => e.id),
    ['btn-b', 'btn-new-file', 'btn-open-file'],
    'without tabs-top, btn-new-file and btn-open-file are layout-hidden'
  );
  body.classList.add('tabs-top');
  assert.deepStrictEqual(
    CL.getLayoutHiddenToolbarButtons(doc).map((e) => e.id),
    ['btn-b'],
    'with body.tabs-top, btn-new-file and btn-open-file are excluded from layout-hidden'
  );
  // At 260px (available = 166px), 7 enabled buttons (5 + 2 forced by tabs-top) + divider = 7*28 + 9 + 7*2 = 219px > 166px -> overflows!
  overflowed = CL.recomputeToolbarOverflow(doc, { headerWidth: 260 });
  assert(overflowed.length > 0, 'tabs-top forced buttons count toward toolbar width overflow');
  assert(overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), 'overflow trigger activates when tabs-top buttons cause overflow');
  body.classList.remove('tabs-top');

  // Restore all toolbar buttons so none are layout-hidden: trigger hides automatically when everything fits
  CL._apply('toolbar', { order: [], hidden: [] }, doc);
  assert.deepStrictEqual(CL.getLayoutHiddenToolbarButtons(doc), [], 'no layout-hidden buttons after restoring all');
  overflowed = CL.recomputeToolbarOverflow(doc, { headerWidth: 1280 });
  assert.deepStrictEqual(overflowed, [], 'no buttons overflow at 1280px with all buttons restored');
  assert(!overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), 'overflow trigger hides when no items overflow');
  assert.strictEqual(overflowBtn.getAttribute('aria-expanded'), 'false', 'aria-expanded resets when trigger hides');

  console.log('PASS: #btn-header-overflow activates only on width overflow, reserves triggerW only when overflowing, and respects body.tabs-top');
}

// 17. Layout editor accessibility: <label for>, aria-hidden SVGs, item-scoped move names, focus restore, A11y.announce, and ARIA groups.
{
  fresh();
  const { doc } = build();
  const layout = { order: [], hidden: [] };
  const host = doc.createNode('div', 'host');
  const announcements = [];
  const mockA11y = {
    announce(msg, politeness, d) { announcements.push({ msg, politeness, doc: d }); }
  };
  const enOpts = {
    doc,
    a11y: mockA11y,
    labels: {
      up: 'Move up',
      down: 'Move down',
      moveItemUp: 'Move {item} up',
      moveItemDown: 'Move {item} down',
      movedUp: 'Moved {item} up',
      movedDown: 'Moved {item} down',
      locked: 'Always shown'
    }
  };

  CL.renderEditor('toolbar', host, layout, enOpts);
  const rows = host.children.flatMap((g) => g.children);
  const checkOf = (row) => row.children[0];
  const iconOf = (row) => row.children[1];
  const labelOf = (row) => row.children[2];
  const upOf = (row) => row.children[3];
  const downOf = (row) => row.children[4];

  // Checkbox <-> <label for> pairing and unique IDs
  const expectedIds = ['btn-a', 'btn-b', 'btn-c', 'btn-d', 'btn-settings', 'btn-help'];
  const expectedNames = ['Open File', 'ファイルを開く', 'Split Editor Right', 'Mobile Drop (QR sync)', 'Settings', 'Help & Documentation'];
  rows.forEach((row, idx) => {
    const expectedCheckId = `layout-toolbar-${expectedIds[idx]}`;
    assert.strictEqual(checkOf(row).id, expectedCheckId, 'checkbox id is prefixed with surface name');
    assert.strictEqual(labelOf(row).tagName, 'LABEL', 'row label is a native <label>');
    assert.strictEqual(labelOf(row).getAttribute('for'), expectedCheckId, '<label for> matches checkbox id');
    assert.strictEqual(labelOf(row).htmlFor, expectedCheckId, 'label.htmlFor matches checkbox id');
    assert.strictEqual(labelOf(row).textContent, expectedNames[idx]);
    assert.strictEqual(iconOf(row).children[0].getAttribute('aria-hidden'), 'true', 'cloned decorative SVG is aria-hidden');
    assert.strictEqual(upOf(row).getAttribute('aria-label'), `Move ${expectedNames[idx]} up`);
    assert.strictEqual(upOf(row).title, `Move ${expectedNames[idx]} up`);
    assert.strictEqual(downOf(row).getAttribute('aria-label'), `Move ${expectedNames[idx]} down`);
    assert.strictEqual(downOf(row).title, `Move ${expectedNames[idx]} down`);
    assert.strictEqual(upOf(row).hasAttribute('data-a11y-label'), false, 'hand-set aria-label must not set data-a11y-label');
    assert.strictEqual(downOf(row).hasAttribute('data-a11y-label'), false, 'hand-set aria-label must not set data-a11y-label');
  });

  // Mid-group move: btn-a moves from index 0 -> 1 in [btn-a, btn-b, btn-c]; down arrow stays enabled and keeps focus
  downOf(rows[0]).fire('click');
  const rowsMid = host.children.flatMap((g) => g.children);
  assert.strictEqual(labelOf(rowsMid[1]).textContent, 'Open File');
  assert.strictEqual(doc.activeElement, downOf(rowsMid[1]), 'mid-group move keeps focus on the same arrow button');
  assert.strictEqual(announcements.length, 1);
  assert.deepStrictEqual(announcements[0], { msg: 'Moved Open File down', politeness: 'polite', doc });

  // Group-edge move: btn-a moves from index 1 -> 2 (bottom edge); down arrow disables, focus falls back to opposite (up) arrow
  downOf(rowsMid[1]).fire('click');
  const rowsEdge = host.children.flatMap((g) => g.children);
  assert.strictEqual(labelOf(rowsEdge[2]).textContent, 'Open File');
  assert.strictEqual(downOf(rowsEdge[2]).disabled, true, 'down arrow is disabled at group bottom');
  assert.strictEqual(doc.activeElement, upOf(rowsEdge[2]), 'boundary move focuses opposite enabled arrow');
  assert.strictEqual(announcements.length, 2);
  assert.deepStrictEqual(announcements[1], { msg: 'Moved Open File down', politeness: 'polite', doc });

  // Move back up to top edge: index 2 -> 1 (retains up), then 1 -> 0 (falls back to down)
  upOf(rowsEdge[2]).fire('click');
  const rowsUpMid = host.children.flatMap((g) => g.children);
  assert.strictEqual(doc.activeElement, upOf(rowsUpMid[1]), 'mid-group move up keeps focus on up arrow');
  upOf(rowsUpMid[1]).fire('click');
  const rowsTop = host.children.flatMap((g) => g.children);
  assert.strictEqual(upOf(rowsTop[0]).disabled, true, 'up arrow is disabled at group top');
  assert.strictEqual(doc.activeElement, downOf(rowsTop[0]), 'top-edge move focuses opposite enabled down arrow');
  assert.strictEqual(announcements[announcements.length - 1].msg, 'Moved Open File up');

  // Japanese templates & context surface prefix
  const menuHost = doc.createNode('div', 'menu-host');
  const jaOpts = {
    doc,
    a11y: mockA11y,
    labels: {
      up: '上へ',
      down: '下へ',
      moveItemUp: '{item}を上へ移動',
      moveItemDown: '{item}を下へ移動',
      movedUp: '{item}を上へ移動しました',
      movedDown: '{item}を下へ移動しました'
    }
  };
  CL.renderEditor('context', menuHost, { order: [], hidden: [] }, jaOpts);
  const ctxRows = menuHost.children.flatMap((g) => g.children);
  assert.strictEqual(checkOf(ctxRows[0]).id, 'layout-context-ctx-1');
  assert.strictEqual(labelOf(ctxRows[0]).getAttribute('for'), 'layout-context-ctx-1');
  assert.strictEqual(upOf(ctxRows[0]).getAttribute('aria-label'), 'Undoを上へ移動');
  assert.strictEqual(downOf(ctxRows[0]).getAttribute('aria-label'), 'Undoを下へ移動');

  // Fallback formatter when templates are omitted
  CL.renderEditor('context', menuHost, { order: [], hidden: [] }, { doc, labels: { up: 'Move up', down: 'Move down' } });
  const fallbackRows = menuHost.children.flatMap((g) => g.children);
  assert.strictEqual(upOf(fallbackRows[0]).getAttribute('aria-label'), 'Move up: Undo');
  assert.strictEqual(downOf(fallbackRows[0]).getAttribute('aria-label'), 'Move down: Undo');

  // Single-item group fallback: unlocked focuses checkbox; locked skips disabled checkbox
  doc.activeElement = null;
  CL.renderEditor('context', menuHost, { order: [], hidden: [] }, { doc }, { itemId: 'ctx-3', dir: 'up' });
  const singleCtxRow = menuHost.children[1].children[0];
  assert.strictEqual(doc.activeElement, checkOf(singleCtxRow), 'single-item unlocked group falls back to enabled checkbox');

  const lockedDoc = makeDoc();
  const lockedToolbar = lockedDoc.register(lockedDoc.createNode('div', 'header-actions'));
  const lockedBtn = lockedDoc.createNode('button', 'btn-settings', { title: 'Settings' });
  lockedToolbar.appendChild(lockedBtn);
  lockedDoc.register(lockedBtn);
  const lockedHost = lockedDoc.createNode('div', 'locked-host');
  CL.renderEditor('toolbar', lockedHost, { order: [], hidden: [] }, { doc: lockedDoc }, { itemId: 'btn-settings', dir: 'up' });
  assert.strictEqual(lockedDoc.activeElement, null, 'single-item locked group does not focus disabled checkbox');

  // settings-modal.html ARIA group contract
  const fs = require('fs');
  const path = require('path');
  const modalHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
  assert.ok(/id="cfg-layout-toolbar-title"/.test(modalHtml), 'toolbar title heading has id');
  assert.ok(/id="cfg-layout-toolbar"[^>]*role="group"[^>]*aria-labelledby="cfg-layout-toolbar-title"/.test(modalHtml), '#cfg-layout-toolbar has role=group and aria-labelledby');
  assert.ok(/id="cfg-layout-context-title"/.test(modalHtml), 'context title heading has id');
  assert.ok(/id="cfg-layout-context"[^>]*role="group"[^>]*aria-labelledby="cfg-layout-context-title"/.test(modalHtml), '#cfg-layout-context has role=group and aria-labelledby');

  console.log('PASS: layout editor accessibility (labels, aria-hidden SVGs, move names, focus restore, announce, ARIA groups)');
}

// 18. 640px header title budget reserves >= 140px and overflows excess buttons into #btn-header-overflow.
{
  fresh();
  const doc = makeDoc();
  const header = doc.register(doc.createNode('header', 'header'));
  const title = doc.register(doc.createNode('div', 'header-title'));
  const toolbar = doc.register(doc.createNode('div', 'header-actions'));
  header.appendChild(title);
  header.appendChild(toolbar);

  for (let i = 1; i <= 17; i++) {
    const btn = doc.createNode('button', `btn-tool-${i}`, { title: `Tool ${i}` });
    toolbar.appendChild(btn);
    doc.register(btn);
  }
  const overflowBtn = doc.createNode('button', 'btn-header-overflow', { title: 'More actions' });
  overflowBtn.setAttribute = (k, v) => { overflowBtn.attrs[k] = String(v); };
  toolbar.appendChild(overflowBtn);
  doc.register(overflowBtn);

  // At 640px: headerPad=8, titleReserve = 20 + 8 + 140 = 168 -> available = 464px.
  // 17 buttons * 28 + 16 * 2 = 508px > 464px -> must overflow right-side buttons and activate #btn-header-overflow.
  const overflowed640 = CL.recomputeToolbarOverflow(doc, { headerWidth: 640 });
  assert(overflowed640.length >= 2, `expected excess buttons to overflow at 640px (got ${overflowed640.length})`);
  assert(overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), '#btn-header-overflow must activate at 640px');

  // At 1280px: all 17 buttons fit inline and #btn-header-overflow hides.
  const overflowed1280 = CL.recomputeToolbarOverflow(doc, { headerWidth: 1280 });
  assert.deepStrictEqual(overflowed1280, [], 'all 17 buttons fit inline at 1280px');
  assert(!overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), '#btn-header-overflow hides at 1280px');
  console.log('PASS: 640px header title budget reserves >= 140px and overflows excess toolbar buttons');
}

// 19. Resetting toolbar and context menu against real markup restores 5 calm toolbar buttons (zero overflow at 640px) and 11 calm context menu items.
{
  fresh();
  const fs = require('fs');
  const path = require('path');
  const doc = makeDoc();

  // Build real #header-actions from frontend/index.html
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const headerMatch = indexHtml.match(/<div id="header-actions">([\s\S]*?)<\/div>\s*<\/header>/);
  assert.ok(headerMatch, '#header-actions block exists in index.html');
  const header = doc.register(doc.createNode('header', 'header'));
  const title = doc.register(doc.createNode('div', 'header-title'));
  const toolbar = doc.register(doc.createNode('div', 'header-actions'));
  header.appendChild(title);
  header.appendChild(toolbar);

  const headerTokenRe = /<(button|div)\b([^>]*)>/g;
  let hm;
  while ((hm = headerTokenRe.exec(headerMatch[1])) !== null) {
    const tag = hm[1];
    const attrs = hm[2];
    const idMatch = attrs.match(/\bid="([^"]+)"/);
    const clsMatch = attrs.match(/\bclass="([^"]+)"/);
    const titleMatch = attrs.match(/\btitle="([^"]+)"/);
    if (tag === 'div' && clsMatch && clsMatch[1].includes('header-divider')) {
      toolbar.appendChild(doc.createNode('div', '', { className: clsMatch[1] }));
    } else if (tag === 'button' && idMatch) {
      const btn = doc.createNode('button', idMatch[1], {
        className: clsMatch ? clsMatch[1] : '',
        title: titleMatch ? titleMatch[1] : idMatch[1]
      });
      toolbar.appendChild(btn);
      doc.register(btn);
    }
  }
  const overflowBtn = doc.getElementById('btn-header-overflow');
  assert.ok(overflowBtn, '#btn-header-overflow exists in index.html');

  // Start with all 17 customizable buttons visible -> overflows at 640px
  const toolbarLayout = { order: ['btn-help', 'btn-settings'], hidden: [] };
  CL._apply('toolbar', toolbarLayout, doc);
  const overflowBefore = CL.recomputeToolbarOverflow(doc, { headerWidth: 640 });
  assert(overflowBefore.length > 0, 'all 17 toolbar buttons overflow at 640px before reset');
  assert(overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), '#btn-header-overflow is active before reset');

  // Reset toolbar -> restores calm defaults (5 visible buttons) and clears 640px overflow
  CL.reset('toolbar', toolbarLayout, doc);
  assert.deepStrictEqual(toolbarLayout.order, []);
  assert.deepStrictEqual(toolbarLayout.hidden, CL.CALM_TOOLBAR_HIDDEN);
  const visibleToolbarIds = toolbar.children
    .filter((c) => c.tagName === 'BUTTON' && c.id && c.id !== 'btn-header-overflow' && !c.classList.contains('layout-hidden'))
    .map((c) => c.id);
  assert.deepStrictEqual(
    visibleToolbarIds,
    ['btn-save-file', 'btn-find', 'btn-header-llm', 'btn-toggle-preview', 'btn-settings'],
    'reset leaves exactly the 5 calm toolbar buttons visible'
  );
  const overflowAfter = CL.recomputeToolbarOverflow(doc, { headerWidth: 640 });
  assert.deepStrictEqual(overflowAfter, [], 'zero toolbar overflow at 640px after reset');
  assert(!overflowBtn.classList.contains(CL.OVERFLOW_ACTIVE_CLASS), '#btn-header-overflow is inactive at 640px after reset');

  // Build real #context-menu from frontend/partials/context-menu.html
  const ctxHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'context-menu.html'), 'utf8');
  const ctxMatch = ctxHtml.match(/<div id="context-menu"[^>]*>([\s\S]*?)<\/div>\s*<!-- Context Submenu/);
  assert.ok(ctxMatch, '#context-menu block exists in partials/context-menu.html');
  const menu = doc.register(doc.createNode('div', 'context-menu'));
  const ctxTokenRe = /<div class="([^"]*)"(?:\s+id="([^"]+)")?[^>]*>/g;
  let cm;
  while ((cm = ctxTokenRe.exec(ctxMatch[1])) !== null) {
    const cls = cm[1];
    const id = cm[2] || '';
    if (cls.includes('menu-divider')) {
      menu.appendChild(doc.createNode('div', '', { className: cls }));
    } else if (cls.includes('menu-item') && id) {
      const item = doc.createNode('div', id, { className: cls });
      menu.appendChild(item);
      doc.register(item);
    }
  }

  const contextLayout = { order: ['ctx-replace', 'ctx-find'], hidden: ['ctx-undo'] };
  CL._apply('context', contextLayout, doc);
  CL.reset('context', contextLayout, doc);
  assert.deepStrictEqual(contextLayout.order, []);
  assert.deepStrictEqual(contextLayout.hidden, CL.CALM_CONTEXT_MENU_HIDDEN);
  assert.notStrictEqual(contextLayout.hidden, CL.CALM_CONTEXT_MENU_HIDDEN, 'context reset assigns a fresh copy');
  const visibleContextIds = menu.children
    .filter((c) => c.classList.contains('menu-item') && !c.classList.contains('layout-hidden') && !c.classList.contains('hidden'))
    .map((c) => c.id);
  assert.deepStrictEqual(
    visibleContextIds,
    [
      'ctx-undo', 'ctx-redo', 'ctx-cut', 'ctx-copy', 'ctx-paste', 'ctx-select-all',
      'ctx-find', 'ctx-replace', 'ctx-llm-query', 'ctx-ai-correct', 'ctx-toggle-preview'
    ],
    'reset leaves exactly the 11 calm static context menu items visible'
  );
  console.log('PASS: reset restores 5 calm toolbar buttons (0 overflow at 640px) and 11 calm context menu items');
}

// 20. On-demand #context-menu hydration before rendering #cfg-layout-context (layout section open,
//     Customize toolbar, Settings search, Reset to default, concurrency, failure, and detached host).
(async () => {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const ctxHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'context-menu.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const settingsHelpSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');

  // Cold start: index.html must keep #context-menu lazy (absent from initial markup).
  assert.strictEqual(/id="context-menu"/.test(indexHtml), false, 'index.html must omit #context-menu on cold start');

  function populateHeaderFromIndex(doc) {
    const headerMatch = indexHtml.match(/<div id="header-actions">([\s\S]*?)<\/div>\s*<\/header>/);
    assert.ok(headerMatch, '#header-actions block exists in index.html');
    const header = doc.register(doc.createNode('header', 'header'));
    const title = doc.register(doc.createNode('div', 'header-title'));
    const toolbar = doc.register(doc.createNode('div', 'header-actions'));
    header.appendChild(title);
    header.appendChild(toolbar);
    const re = /<(button|div)\b([^>]*)>/g;
    let m;
    while ((m = re.exec(headerMatch[1])) !== null) {
      const tag = m[1];
      const attrs = m[2];
      const idMatch = attrs.match(/\bid="([^"]+)"/);
      const clsMatch = attrs.match(/\bclass="([^"]+)"/);
      const titleMatch = attrs.match(/\btitle="([^"]+)"/);
      if (tag === 'div' && clsMatch && clsMatch[1].includes('header-divider')) {
        toolbar.appendChild(doc.createNode('div', '', { className: clsMatch[1] }));
      } else if (tag === 'button' && idMatch) {
        const btn = doc.createNode('button', idMatch[1], {
          className: clsMatch ? clsMatch[1] : '',
          title: titleMatch ? titleMatch[1] : idMatch[1]
        });
        toolbar.appendChild(btn);
        doc.register(btn);
      }
    }
    return toolbar;
  }

  function hydrateContextMenuIntoDoc(doc) {
    if (doc.getElementById('context-menu')) return doc.getElementById('context-menu');
    const ctxMatch = ctxHtml.match(/<div id="context-menu"[^>]*>([\s\S]*?)<\/div>\s*<!-- Context Submenu/);
    assert.ok(ctxMatch, '#context-menu block exists in partials/context-menu.html');
    const menu = doc.register(doc.createNode('div', 'context-menu'));
    const re = /<div class="([^"]*)"(?:\s+id="([^"]+)")?[^>]*>/g;
    let m;
    while ((m = re.exec(ctxMatch[1])) !== null) {
      const cls = m[1];
      const id = m[2] || '';
      if (cls.includes('menu-divider')) {
        menu.appendChild(doc.createNode('div', '', { className: cls }));
      } else if (cls.includes('menu-item') && id) {
        const item = doc.createNode('div', id, { className: cls });
        item.appendChild(doc.createNode('span', '', { className: 'menu-label', text: id }));
        menu.appendChild(item);
        doc.register(item);
      }
    }
    return menu;
  }

  function extractSnippet(src, startAnchor, endAnchor) {
    const start = src.indexOf(startAnchor);
    assert.ok(start >= 0, `anchor not found: ${startAnchor}`);
    const end = src.indexOf(endAnchor, start);
    assert.ok(end > start, `end anchor not found: ${endAnchor}`);
    return src.slice(start, end);
  }

  const layoutEditorsSnippet = extractSnippet(
    appSrc,
    '  let layoutEditorsRenderToken = 0;',
    '  // --- Go to Line Modal ---'
  );
  const customizeToolbarSnippet = extractSnippet(
    appSrc,
    '  async function openCustomizeToolbarSettings()',
    '  function populateHeaderOverflowMenu()'
  );
  const searchHooksSnippet = extractSnippet(
    settingsHelpSrc,
    '  let settingsSearchHooksBound = false;',
    '  let settingsControlsBound = false;'
  );
  const resetHandlerSnippet = extractSnippet(
    settingsHelpSrc,
    '    const btnLayoutReset = getBtnLayoutReset();',
    '    const shortcutsFilterEl = document.getElementById(\'cfg-shortcuts-filter\');'
  );

  function createHarness(opts = {}) {
    fresh();
    const doc = makeDoc();
    globalThis.document = doc;
    populateHeaderFromIndex(doc);

    const section = doc.register(doc.createNode('details', 'layout-section', { className: 'settings-section' }));
    section.open = false;
    section.matches = (sel) => sel === 'details.settings-section';
    section.contains = (child) => child === layoutDetailsEl;

    const layoutDetailsEl = doc.register(doc.createNode('div', 'cfg-layout-details'));
    layoutDetailsEl.closest = (sel) => (sel === 'details.settings-section' ? section : null);

    const toolbarHost = doc.register(doc.createNode('div', 'cfg-layout-toolbar'));
    toolbarHost.isConnected = true;
    const contextHost = doc.register(doc.createNode('div', 'cfg-layout-context'));
    contextHost.isConnected = true;

    const searchEl = doc.register(doc.createNode('input', 'cfg-settings-search'));
    searchEl.value = '';

    const btnLayoutReset = doc.register(doc.createNode('button', 'btn-layout-reset'));

    const docListeners = new Map();
    doc.addEventListener = (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    };
    doc.dispatch = (type, event) => {
      for (const fn of (docListeners.get(type) || [])) fn(event);
    };

    const config = opts.config || {
      general: {
        toolbarLayout: CL.calmToolbarLayout(),
        contextMenuLayout: CL.calmContextMenuLayout()
      }
    };
    CL.applyAll(config, doc, { deferContext: true });

    let hydrateCalls = 0;
    let inFlightHydration = null;
    let scrollCalls = [];
    let reapplySearchCalls = 0;
    let dirtyUiUpdates = 0;
    let errorLogs = [];
    let searchHooks = null;

    section.scrollIntoView = (arg) => {
      scrollCalls.push({
        arg,
        contextRows: contextHost.children.flatMap((g) => g.children).length,
        hasContextMenu: !!doc.getElementById('context-menu')
      });
    };

    const sandbox = {
      document: doc,
      window: {
        ChromeLayout: CL,
        SettingsCompact: {
          setSearchHooks(hooks) { searchHooks = hooks; },
          reapplySearch() { reapplySearchCalls++; }
        }
      },
      console: {
        error(...args) { errorLogs.push(args.join(' ')); }
      },
      config,
      S: { config },
      t: (k) => k,
      getLayoutDetailsEl: () => layoutDetailsEl,
      getLayoutToolbarHostEl: () => toolbarHost,
      getLayoutContextHostEl: () => contextHost,
      getBtnLayoutReset: () => btnLayoutReset,
      openSettings: async () => {},
      ensureSettingsModal: () => ({ updateDirtyUi() { dirtyUiUpdates++; } }),
      getPaneShortcuts: () => null,
      countMatchingShortcuts: () => 0,
      renderShortcutsTable: () => {},
      ensureContextMenuHydrated: () => {
        if (doc.getElementById('context-menu')) return Promise.resolve(doc.getElementById('context-menu'));
        if (inFlightHydration) return inFlightHydration;
        hydrateCalls++;
        const run = async () => {
          if (opts.hydrateGate) await opts.hydrateGate();
          if (opts.failHydration) throw new Error('network failed');
          const menu = hydrateContextMenuIntoDoc(doc);
          CL.applyAll(config, doc);
          return menu;
        };
        inFlightHydration = run().finally(() => { inFlightHydration = null; });
        return inFlightHydration;
      }
    };
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(
      `${layoutEditorsSnippet}\n${customizeToolbarSnippet}\n${searchHooksSnippet}\nfunction bindReset(){\n${resetHandlerSnippet}\n}\nbindSettingsSearchHooksOnce();\nbindReset();\nthis.__exports = { renderLayoutEditors, openCustomizeToolbarSettings };`,
      ctx
    );

    const getContextRows = () => contextHost.children.flatMap((g) => g.children);
    const getToolbarRows = () => toolbarHost.children.flatMap((g) => g.children);

    return {
      doc, section, toolbarHost, contextHost, searchEl, btnLayoutReset, config,
      exports: sandbox.__exports,
      getSearchHooks: () => searchHooks,
      getHydrateCalls: () => hydrateCalls,
      getScrollCalls: () => scrollCalls,
      getReapplySearchCalls: () => reapplySearchCalls,
      getDirtyUiUpdates: () => dirtyUiUpdates,
      getErrorLogs: () => errorLogs,
      getContextRows,
      getToolbarRows
    };
  }

  // 20a. Opening layout section (toggle) before any right-click hydrates #context-menu and renders all 36 rows.
  {
    let releaseHydration;
    const h = createHarness({
      hydrateGate: () => new Promise((resolve) => { releaseHydration = resolve; })
    });
    assert.strictEqual(h.doc.getElementById('context-menu'), null, 'cold start leaves #context-menu unhydrated');

    h.section.open = true;
    h.doc.dispatch('toggle', { target: h.section });
    // Toolbar renders synchronously before context menu hydration finishes.
    assert.strictEqual(h.getToolbarRows().length, 17, 'toolbar editor renders synchronously');
    assert.strictEqual(h.getContextRows().length, 0, 'context editor awaits hydration');
    assert.strictEqual(h.getHydrateCalls(), 1, 'hydration triggered once on section open');

    releaseHydration();
    await new Promise((r) => setImmediate(r));

    assert.ok(h.doc.getElementById('context-menu'), '#context-menu hydrated on demand');
    const rows = h.getContextRows();
    assert.strictEqual(rows.length, 36, 'all 36 context menu rows are rendered');
    const unchecked = rows.filter((r) => !r.children[0].checked).map((r) => r.children[0].id.replace('layout-context-', ''));
    assert.deepStrictEqual(unchecked.slice().sort(), CL.CALM_CONTEXT_MENU_HIDDEN.slice().sort(), '18 calm-hidden items are unchecked');
  }

  // 20b. Saved custom contextMenuLayout is applied when hydrating on demand.
  {
    const h = createHarness({
      config: {
        general: {
          toolbarLayout: CL.calmToolbarLayout(),
          contextMenuLayout: { order: [], hidden: ['ctx-undo', 'ctx-find'] }
        }
      }
    });
    await h.exports.renderLayoutEditors();
    const rows = h.getContextRows();
    assert.strictEqual(rows.length, 36, 'all 36 rows rendered with saved custom layout');
    const unchecked = rows.filter((r) => !r.children[0].checked).map((r) => r.children[0].id.replace('layout-context-', ''));
    assert.deepStrictEqual(unchecked.slice().sort(), ['ctx-find', 'ctx-undo'], 'saved custom hidden items are reflected in checkboxes');
  }

  // 20c. Clicking Customize toolbar awaits renderLayoutEditors before scrollIntoView.
  {
    let releaseHydration;
    const h = createHarness({
      hydrateGate: () => new Promise((resolve) => { releaseHydration = resolve; })
    });
    const p = h.exports.openCustomizeToolbarSettings();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(h.getScrollCalls().length, 0, 'scrollIntoView waits for context hydration');
    releaseHydration();
    await p;
    assert.strictEqual(h.getScrollCalls().length, 1, 'scrollIntoView called once after renderLayoutEditors resolves');
    assert.strictEqual(h.getScrollCalls()[0].hasContextMenu, true, '#context-menu hydrated before scrollIntoView');
    assert.strictEqual(h.getScrollCalls()[0].contextRows, 36, 'all 36 context rows rendered before scrollIntoView');
  }

  // 20d. Settings search (prepareSearch) hydrates #context-menu even if toolbar is already rendered,
  //      and calls SettingsCompact.reapplySearch() only if query is still non-empty.
  {
    const h = createHarness();
    // Simulate toolbar already rendered while context host is still empty.
    CL.renderEditor('toolbar', h.toolbarHost, CL.ensureLayout(h.config, 'toolbar'), { doc: h.doc });
    assert.strictEqual(h.getToolbarRows().length, 17);
    assert.strictEqual(h.getContextRows().length, 0);

    // Toggle listener during active search must NOT skip when contextHost is empty.
    h.searchEl.value = 'copy';
    h.section.open = true;
    h.doc.dispatch('toggle', { target: h.section });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(h.getContextRows().length, 36, 'toggle during active search renders missing context host');

    // Fresh harness for prepareSearch + reapplySearch.
    const h2 = createHarness();
    CL.renderEditor('toolbar', h2.toolbarHost, CL.ensureLayout(h2.config, 'toolbar'), { doc: h2.doc });
    h2.searchEl.value = 'copy';
    h2.getSearchHooks().prepareSearch();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(h2.getContextRows().length, 36, 'prepareSearch hydrates and renders context rows');
    assert.strictEqual(h2.getReapplySearchCalls(), 1, 'SettingsCompact.reapplySearch called after async hydration');

    // Clearing the search query during hydration suppresses reapplySearch.
    let releaseHydration;
    const h3 = createHarness({
      hydrateGate: () => new Promise((resolve) => { releaseHydration = resolve; })
    });
    h3.searchEl.value = 'copy';
    h3.getSearchHooks().prepareSearch();
    h3.searchEl.value = '   ';
    releaseHydration();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(h3.getContextRows().length, 36, 'context rows still populated');
    assert.strictEqual(h3.getReapplySearchCalls(), 0, 'reapplySearch skipped when query was cleared');
  }

  // 20e. Clicking Reset to default (#btn-layout-reset) before right-click hydrates #context-menu with calm defaults.
  {
    const h = createHarness({
      config: {
        general: {
          toolbarLayout: { order: ['btn-help', 'btn-settings'], hidden: [] },
          contextMenuLayout: { order: ['ctx-replace', 'ctx-find'], hidden: ['ctx-undo'] }
        }
      }
    });
    assert.strictEqual(h.doc.getElementById('context-menu'), null);
    await h.btnLayoutReset.onclick();
    assert.ok(h.doc.getElementById('context-menu'), '#context-menu hydrated on reset');
    const rows = h.getContextRows();
    assert.strictEqual(rows.length, 36, 'reset renders all 36 context rows');
    const unchecked = rows.filter((r) => !r.children[0].checked).map((r) => r.children[0].id.replace('layout-context-', ''));
    assert.deepStrictEqual(unchecked.slice().sort(), CL.CALM_CONTEXT_MENU_HIDDEN.slice().sort(), 'reset unchecks the 18 calm-hidden items');
    assert.strictEqual(h.getDirtyUiUpdates(), 1, 'dirty UI updated after reset completes');
  }

  // 20f. Concurrent renderLayoutEditors calls share hydration and discard stale render via token.
  {
    let releaseHydration;
    const h = createHarness({
      hydrateGate: () => new Promise((resolve) => { releaseHydration = resolve; })
    });
    const origRenderEditor = CL.renderEditor;
    let contextRenderCount = 0;
    CL.renderEditor = function (name, ...rest) {
      if (name === 'context') contextRenderCount++;
      return origRenderEditor.call(this, name, ...rest);
    };
    try {
      const p1 = h.exports.renderLayoutEditors();
      const p2 = h.exports.renderLayoutEditors();
      assert.strictEqual(h.getHydrateCalls(), 1, 'concurrent calls share single hydration promise');
      releaseHydration();
      await Promise.all([p1, p2]);
      assert.strictEqual(contextRenderCount, 1, 'stale concurrent call discarded by render token');
      assert.strictEqual(h.getContextRows().length, 36);
    } finally {
      CL.renderEditor = origRenderEditor;
    }
  }

  // 20g. Hydration failure keeps #cfg-layout-toolbar intact and does not trigger reapplySearch loop.
  {
    const h = createHarness({ failHydration: true });
    h.searchEl.value = 'copy';
    h.getSearchHooks().prepareSearch();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(h.getToolbarRows().length, 17, 'toolbar editor remains intact when context hydration fails');
    assert.strictEqual(h.getContextRows().length, 0, 'context host stays empty on hydration failure');
    assert.strictEqual(h.getReapplySearchCalls(), 0, 'reapplySearch is not called when context hydration fails');
    assert.strictEqual(h.getErrorLogs().length, 1, 'hydration error is logged');
  }

  // 20h. Disconnected host during hydration exits cleanly without rendering into detached DOM.
  {
    let releaseHydration;
    const h = createHarness({
      hydrateGate: () => new Promise((resolve) => { releaseHydration = resolve; })
    });
    const p = h.exports.renderLayoutEditors();
    h.contextHost.isConnected = false;
    releaseHydration();
    await p;
    assert.strictEqual(h.getContextRows().length, 0, 'disconnected context host is not mutated after hydration');
  }

  console.log('PASS: on-demand context menu hydration works across layout open, customize toolbar, settings search, reset, concurrency, and failure');
  console.log('\nAll chrome layout tests PASSED!');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
