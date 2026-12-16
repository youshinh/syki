// Unit tests for frontend/js/menu_a11y.js (shared accessible context menu & submenu controller).
const assert = require('assert');
const MenuA11y = require('./menu_a11y.js');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS:', name);
}

class ClassList {
  constructor(initial = []) { this.set = new Set(initial); }
  add(...names) { names.forEach((n) => this.set.add(n)); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); }
  contains(n) { return this.set.has(n); }
  toggle(n, force) {
    const want = force === undefined ? !this.set.has(n) : !!force;
    if (want) this.set.add(n); else this.set.delete(n);
    return want;
  }
}

function makeFakeDoc(lang = 'en') {
  const byId = new Map();
  const doc = {
    documentElement: { lang },
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    register(el) { if (el.id) byId.set(el.id, el); return el; }
  };

  function makeEl(tag, id = '', opts = {}) {
    const el = {
      tagName: tag.toUpperCase(),
      id,
      children: [],
      parentNode: null,
      attrs: Object.assign({}, opts.attrs || {}),
      handlers: {},
      isConnected: true,
      hidden: !!opts.hidden,
      disabled: !!opts.disabled,
      textContent: opts.text || '',
      clicked: 0,
      classList: new ClassList(opts.classes || [])
    };
    el.getAttribute = (k) => (k in el.attrs ? String(el.attrs[k]) : null);
    el.setAttribute = (k, v) => { el.attrs[k] = String(v); };
    el.removeAttribute = (k) => { delete el.attrs[k]; };
    el.appendChild = (child) => {
      child.parentNode = el;
      el.children.push(child);
      if (child.id) doc.register(child);
      return child;
    };
    el.contains = (node) => {
      let cur = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    };
    el.focus = () => { doc.activeElement = el; };
    el.click = () => { el.clicked++; };
    el.getBoundingClientRect = () => (opts.rect || { left: 100, top: 200, right: 200, bottom: 230, width: 100, height: 30 });
    el.addEventListener = (type, fn) => { (el.handlers[type] = el.handlers[type] || []).push(fn); };
    el.dispatchKey = (key, extra = {}) => {
      let prevented = false;
      let stopped = false;
      const evt = Object.assign({
        key,
        target: doc.activeElement || el,
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; }
      }, extra);
      (el.handlers.keydown || []).forEach((fn) => fn(evt));
      return { prevented, stopped };
    };
    el.querySelectorAll = (sel) => {
      const selectors = sel.split(',').map((s) => s.trim());
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (selectors.some((s) => s.startsWith('.') && c.classList.contains(s.slice(1)))) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(el);
      return out;
    };
    el.querySelector = (sel) => el.querySelectorAll(sel)[0] || null;
    if (id) doc.register(el);
    return el;
  }

  doc.makeEl = makeEl;
  return doc;
}

function buildContextMenuFixture() {
  const doc = makeFakeDoc('en');
  const editor = doc.makeEl('textarea', 'editor');
  const menu = doc.makeEl('div', 'context-menu', { classes: ['hidden'] });
  const mkItem = (id, label, classes = []) => {
    const item = doc.makeEl('div', id, { classes: ['menu-item', ...classes] });
    item.appendChild(doc.makeEl('svg', '', { classes: ['menu-icon'] }));
    item.appendChild(doc.makeEl('span', '', { classes: ['menu-label'], text: label }));
    return item;
  };
  const iUndo = mkItem('ctx-undo', 'Undo');
  const iRedo = mkItem('ctx-redo', 'Redo', ['disabled']);
  const div = doc.makeEl('div', '', { classes: ['menu-divider'] });
  const iHidden = mkItem('ctx-hidden', 'Hidden Action', ['layout-hidden']);
  const iCut = mkItem('ctx-cut', 'Cut');
  const iSwitch = mkItem('ctx-switch-tab', 'Open Notes', ['has-submenu']);
  iSwitch.appendChild(doc.makeEl('span', '', { classes: ['submenu-arrow'], text: '▶' }));
  const iSettings = mkItem('ctx-settings', 'Settings...');

  [iUndo, iRedo, div, iHidden, iCut, iSwitch, iSettings].forEach((el) => menu.appendChild(el));

  const submenu = doc.makeEl('div', 'ctx-tabs-submenu', { classes: ['context-submenu', 'hidden'] });
  const sub1 = doc.makeEl('div', '', { classes: ['submenu-item'] });
  sub1.appendChild(doc.makeEl('span', '', { classes: ['tab-check'], text: '' }));
  sub1.appendChild(doc.makeEl('span', '', { classes: ['submenu-tab-title'], text: 'Alpha.md' }));
  const sub2 = doc.makeEl('div', '', { classes: ['submenu-item', 'active'] });
  sub2.appendChild(doc.makeEl('span', '', { classes: ['tab-check'], text: '✓' }));
  sub2.appendChild(doc.makeEl('span', '', { classes: ['submenu-tab-title'], text: 'Beta.md' }));
  submenu.appendChild(sub1);
  submenu.appendChild(sub2);

  MenuA11y.registerSubmenuHandlers({
    open: (opts) => MenuA11y.openMenu(submenu, { doc, preferActive: true, focus: !(opts && opts.focus === false) }),
    close: () => {
      submenu.classList.add('hidden');
      iSwitch.setAttribute('aria-expanded', 'false');
    }
  });

  MenuA11y.init(doc);
  return { doc, editor, menu, submenu, iUndo, iRedo, div, iHidden, iCut, iSwitch, iSettings, sub1, sub2 };
}

test('pure helpers: isItemEnabled skips hidden, layout-hidden, and disabled items', () => {
  const { iUndo, iRedo, iHidden, iCut } = buildContextMenuFixture();
  assert.strictEqual(MenuA11y.isItemEnabled(iUndo), true);
  assert.strictEqual(MenuA11y.isItemEnabled(iRedo), false);
  assert.strictEqual(MenuA11y.isItemEnabled(iHidden), false);
  assert.strictEqual(MenuA11y.isItemEnabled(iCut), true);
});

test('pure helpers: getNextIndex, getEdgeIndex, and findTypeaheadIndex skip disabled and hidden items', () => {
  const { iUndo, iRedo, iHidden, iCut, iSwitch, iSettings } = buildContextMenuFixture();
  const items = [iUndo, iRedo, iHidden, iCut, iSwitch, iSettings];
  assert.strictEqual(MenuA11y.getNextIndex(items, 0, 1), 3); // skips Redo (disabled) and Hidden (layout-hidden)
  assert.strictEqual(MenuA11y.getNextIndex(items, 3, -1), 0);
  assert.strictEqual(MenuA11y.getNextIndex(items, 5, 1), 0); // wraps
  assert.strictEqual(MenuA11y.getEdgeIndex(items, 'first'), 0);
  assert.strictEqual(MenuA11y.getEdgeIndex(items, 'last'), 5);
  assert.strictEqual(MenuA11y.findTypeaheadIndex(items, 0, 's'), 5); // Settings...
  assert.strictEqual(MenuA11y.findTypeaheadIndex(items, 0, 'r'), -1); // Redo is disabled
  assert.strictEqual(MenuA11y.findTypeaheadIndex(items, 0, 'h'), -1); // Hidden is layout-hidden
});

test('pure helpers: computeAnchorPoint clamps to viewport', () => {
  const pt = MenuA11y.computeAnchorPoint(
    { getBoundingClientRect: () => ({ left: 50, top: 80, width: 100, height: 24, bottom: 104 }) },
    { width: 800, height: 600 }
  );
  assert.deepStrictEqual(pt, { x: 74, y: 106 });

  const fallback = MenuA11y.computeAnchorPoint(null, { width: 800, height: 600 });
  assert.deepStrictEqual(fallback, { x: 400, y: 300 });
});

test('init assigns menu/menuitem/separator roles, aria-hidden on icons, aria-disabled, and submenu ARIA', () => {
  const { menu, submenu, iUndo, iRedo, div, iSwitch } = buildContextMenuFixture();
  assert.strictEqual(menu.getAttribute('role'), 'menu');
  assert.strictEqual(submenu.getAttribute('role'), 'menu');
  assert.strictEqual(iUndo.getAttribute('role'), 'menuitem');
  assert.strictEqual(iRedo.getAttribute('aria-disabled'), 'true');
  assert.strictEqual(iUndo.getAttribute('aria-disabled'), null);
  assert.strictEqual(div.getAttribute('role'), 'separator');
  assert.strictEqual(iUndo.querySelector('.menu-icon').getAttribute('aria-hidden'), 'true');
  assert.strictEqual(iSwitch.querySelector('.submenu-arrow').getAttribute('aria-hidden'), 'true');
  assert.strictEqual(iSwitch.getAttribute('aria-haspopup'), 'menu');
  assert.strictEqual(iSwitch.getAttribute('aria-controls'), 'ctx-tabs-submenu');
  assert.strictEqual(iSwitch.getAttribute('aria-expanded'), 'false');
});

test('openMenu focuses first enabled item with roving tabindex and keyboard navigates full menu', () => {
  const { doc, editor, menu, iUndo, iCut, iSwitch, iSettings } = buildContextMenuFixture();
  editor.focus();
  MenuA11y.openMenu(menu, { doc, opener: editor });

  assert.strictEqual(doc.activeElement, iUndo);
  assert.strictEqual(iUndo.getAttribute('tabindex'), '0');
  assert.strictEqual(iCut.getAttribute('tabindex'), '-1');

  menu.dispatchKey('ArrowDown');
  assert.strictEqual(doc.activeElement, iCut);
  assert.strictEqual(iCut.getAttribute('tabindex'), '0');
  assert.strictEqual(iUndo.getAttribute('tabindex'), '-1');

  menu.dispatchKey('End');
  assert.strictEqual(doc.activeElement, iSettings);

  menu.dispatchKey('Home');
  assert.strictEqual(doc.activeElement, iUndo);

  menu.dispatchKey('o'); // typeahead -> Open Notes
  assert.strictEqual(doc.activeElement, iSwitch);

  menu.dispatchKey('ArrowUp');
  assert.strictEqual(doc.activeElement, iCut);

  menu.dispatchKey('Enter');
  assert.strictEqual(iCut.clicked, 1);

  menu.dispatchKey(' ');
  assert.strictEqual(iCut.clicked, 2);
});

test('ArrowRight opens #ctx-tabs-submenu focusing active tab, ArrowLeft/Escape returns focus to #ctx-switch-tab', () => {
  const { doc, editor, menu, submenu, iSwitch, sub1, sub2 } = buildContextMenuFixture();
  editor.focus();
  MenuA11y.openMenu(menu, { doc, opener: editor });

  menu.dispatchKey('o'); // focus #ctx-switch-tab
  assert.strictEqual(doc.activeElement, iSwitch);

  menu.dispatchKey('ArrowRight');
  assert.strictEqual(submenu.classList.contains('hidden'), false);
  assert.strictEqual(iSwitch.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(doc.activeElement, sub2); // active tab item preferred
  assert.strictEqual(sub2.getAttribute('tabindex'), '0');

  submenu.dispatchKey('ArrowUp');
  assert.strictEqual(doc.activeElement, sub1);

  submenu.dispatchKey('ArrowLeft');
  assert.strictEqual(submenu.classList.contains('hidden'), true);
  assert.strictEqual(iSwitch.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(doc.activeElement, iSwitch);

  // Enter also opens submenu, Escape closes submenu back to #ctx-switch-tab
  menu.dispatchKey('Enter');
  assert.strictEqual(submenu.classList.contains('hidden'), false);
  assert.strictEqual(doc.activeElement, sub2);

  submenu.dispatchKey('Escape');
  assert.strictEqual(submenu.classList.contains('hidden'), true);
  assert.strictEqual(doc.activeElement, iSwitch);
});

test('Escape and Tab close open context menu and restore focus to recorded opener', () => {
  const { doc, editor, menu } = buildContextMenuFixture();
  editor.focus();
  MenuA11y.openMenu(menu, { doc, opener: editor });
  assert.strictEqual(MenuA11y.hasOpenMenu(doc), true);

  menu.dispatchKey('Escape');
  assert.strictEqual(MenuA11y.hasOpenMenu(doc), false);
  assert.strictEqual(doc.activeElement, editor);

  // Re-open and dismiss with Tab
  MenuA11y.openMenu(menu, { doc, opener: editor });
  assert.strictEqual(MenuA11y.hasOpenMenu(doc), true);
  menu.dispatchKey('Tab');
  assert.strictEqual(MenuA11y.hasOpenMenu(doc), false);
  assert.strictEqual(doc.activeElement, editor);
});

test('header-overflow-menu syncs aria-expanded on #btn-header-overflow and supports full keyboard navigation', () => {
  const doc = makeFakeDoc('en');
  const trigger = doc.makeEl('button', 'btn-header-overflow', { attrs: { 'aria-expanded': 'false' } });
  const overflowMenu = doc.makeEl('div', 'header-overflow-menu', { classes: ['hidden'] });
  const mkOverflowItem = (label) => {
    const item = doc.makeEl('button', '', { classes: ['menu-item', 'overflow-menu-item'] });
    item.appendChild(doc.makeEl('svg', '', { classes: ['menu-icon'] }));
    item.appendChild(doc.makeEl('span', '', { classes: ['menu-label', 'overflow-menu-label'], text: label }));
    return item;
  };
  const iPreview = mkOverflowItem('Toggle Preview');
  const iSettings = mkOverflowItem('Settings');
  const iHelp = mkOverflowItem('Help & Documentation');
  [iPreview, iSettings, iHelp].forEach((el) => overflowMenu.appendChild(el));

  MenuA11y.init(doc);
  assert.strictEqual(overflowMenu.getAttribute('role'), 'menu');
  assert.strictEqual(overflowMenu.getAttribute('aria-label'), 'More actions');

  trigger.focus();
  MenuA11y.openMenu(overflowMenu, { doc, opener: trigger });
  assert.strictEqual(overflowMenu.classList.contains('hidden'), false);
  assert.strictEqual(trigger.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(doc.activeElement, iPreview);

  overflowMenu.dispatchKey('s'); // typeahead -> Settings
  assert.strictEqual(doc.activeElement, iSettings);
  overflowMenu.dispatchKey('End');
  assert.strictEqual(doc.activeElement, iHelp);
  overflowMenu.dispatchKey('Home');
  assert.strictEqual(doc.activeElement, iPreview);
  overflowMenu.dispatchKey('ArrowDown');
  assert.strictEqual(doc.activeElement, iSettings);
  overflowMenu.dispatchKey('Enter');
  assert.strictEqual(iSettings.clicked, 1);

  overflowMenu.dispatchKey('Escape');
  assert.strictEqual(overflowMenu.classList.contains('hidden'), true);
  assert.strictEqual(trigger.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(doc.activeElement, trigger);
});

test('syncMenu and openMenu preserve menuitemcheckbox, menuitemradio, aria-checked, and keyboard navigation in header-overflow-menu', () => {
  const doc = makeFakeDoc('en');
  const trigger = doc.makeEl('button', 'btn-header-overflow', { attrs: { 'aria-expanded': 'false' } });
  const overflowMenu = doc.makeEl('div', 'header-overflow-menu', { classes: ['hidden'] });
  const mkOverflowItem = (label, attrs = {}, classes = []) => {
    const item = doc.makeEl('button', '', { classes: ['menu-item', 'overflow-menu-item', ...classes], attrs });
    item.appendChild(doc.makeEl('svg', '', { classes: ['menu-icon'] }));
    item.appendChild(doc.makeEl('span', '', { classes: ['menu-label', 'overflow-menu-label'], text: label }));
    return item;
  };
  const iPreview = mkOverflowItem('Toggle Preview');
  const iFullscreen = mkOverflowItem('Full screen', { role: 'menuitemcheckbox', 'aria-checked': 'false' });
  const iCheckedRadio = mkOverflowItem('Compact Density', { role: 'menuitemradio', 'aria-checked': 'true' }, ['active']);
  const iLegacyRole = mkOverflowItem('Settings', { role: 'button' });
  [iPreview, iFullscreen, iCheckedRadio, iLegacyRole].forEach((el) => overflowMenu.appendChild(el));

  MenuA11y.init(doc);
  assert.strictEqual(iPreview.getAttribute('role'), 'menuitem');
  assert.strictEqual(iFullscreen.getAttribute('role'), 'menuitemcheckbox');
  assert.strictEqual(iFullscreen.getAttribute('aria-checked'), 'false');
  assert.strictEqual(iFullscreen.getAttribute('aria-pressed'), null);
  assert.strictEqual(iCheckedRadio.getAttribute('role'), 'menuitemradio');
  assert.strictEqual(iCheckedRadio.getAttribute('aria-checked'), 'true');
  assert.strictEqual(iLegacyRole.getAttribute('role'), 'menuitem');

  trigger.focus();
  MenuA11y.openMenu(overflowMenu, { doc, opener: trigger });
  assert.strictEqual(doc.activeElement, iPreview);
  assert.strictEqual(iFullscreen.getAttribute('role'), 'menuitemcheckbox');
  assert.strictEqual(iFullscreen.getAttribute('aria-checked'), 'false');
  assert.strictEqual(iCheckedRadio.getAttribute('role'), 'menuitemradio');
  assert.strictEqual(iCheckedRadio.getAttribute('aria-checked'), 'true');

  // Re-syncing while open (e.g. during viewport resize) preserves roles and checked state
  iFullscreen.setAttribute('aria-checked', 'true');
  MenuA11y.syncMenu(overflowMenu, doc);
  assert.strictEqual(iFullscreen.getAttribute('role'), 'menuitemcheckbox');
  assert.strictEqual(iFullscreen.getAttribute('aria-checked'), 'true');
  assert.strictEqual(iCheckedRadio.getAttribute('role'), 'menuitemradio');
  assert.strictEqual(iCheckedRadio.getAttribute('aria-checked'), 'true');

  // Keyboard navigation traverses menuitem, menuitemcheckbox, and menuitemradio seamlessly
  overflowMenu.dispatchKey('ArrowDown');
  assert.strictEqual(doc.activeElement, iFullscreen);
  overflowMenu.dispatchKey(' ');
  assert.strictEqual(iFullscreen.clicked, 1);

  overflowMenu.dispatchKey('ArrowDown');
  assert.strictEqual(doc.activeElement, iCheckedRadio);
  overflowMenu.dispatchKey('Enter');
  assert.strictEqual(iCheckedRadio.clicked, 1);

  overflowMenu.dispatchKey('ArrowDown');
  assert.strictEqual(doc.activeElement, iLegacyRole);

  overflowMenu.dispatchKey('Escape');
  assert.strictEqual(overflowMenu.classList.contains('hidden'), true);
  assert.strictEqual(doc.activeElement, trigger);
});

test('secondary-pane-overflow-menu syncs aria-expanded on #btn-secondary-overflow and supports keyboard navigation', () => {
  const doc = makeFakeDoc('en');
  const trigger = doc.makeEl('button', 'btn-secondary-overflow', { attrs: { 'aria-expanded': 'false' } });
  const paneMenu = doc.makeEl('div', 'secondary-pane-overflow-menu', { classes: ['hidden'] });
  const mkItem = (label, attrs = {}) => {
    const item = doc.makeEl('button', '', { classes: ['menu-item', 'overflow-menu-item'], attrs });
    item.appendChild(doc.makeEl('span', '', { classes: ['menu-label', 'overflow-menu-label'], text: label }));
    return item;
  };
  const iSync = mkItem('Toggle Scroll Synchronization', { role: 'menuitemcheckbox', 'aria-checked': 'true' });
  const iPrint = mkItem('Print or save as PDF');
  const iAgent = mkItem('Switch to Agent Terminal', { role: 'menuitemcheckbox', 'aria-checked': 'false' });
  [iSync, iPrint, iAgent].forEach((el) => paneMenu.appendChild(el));

  MenuA11y.init(doc);
  trigger.focus();
  MenuA11y.openMenu(paneMenu, { doc, opener: trigger });
  assert.strictEqual(paneMenu.classList.contains('hidden'), false);
  assert.strictEqual(trigger.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(doc.activeElement, iSync);

  paneMenu.dispatchKey('ArrowDown');
  assert.strictEqual(doc.activeElement, iPrint);
  paneMenu.dispatchKey('Enter');
  assert.strictEqual(iPrint.clicked, 1);

  paneMenu.dispatchKey('Escape');
  assert.strictEqual(paneMenu.classList.contains('hidden'), true);
  assert.strictEqual(trigger.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(doc.activeElement, trigger);
});

console.log(`\nmenu_a11y_test: ${passed} passed`);
