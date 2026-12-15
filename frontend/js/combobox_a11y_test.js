// Unit tests for frontend/js/combobox_a11y.js (shared accessible combobox controller).
const assert = require('assert');
const ComboboxA11y = require('./combobox_a11y.js');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS:', name);
}

function makeEl(tag, id = '', classes = []) {
  const el = {
    tagName: tag.toUpperCase(),
    id,
    attrs: {},
    children: [],
    textContent: '',
    ownerDocument: { documentElement: { lang: 'en' } },
    classList: {
      set: new Set(classes),
      contains(c) { return this.set.has(c); }
    }
  };
  el.getAttribute = (k) => (k in el.attrs ? String(el.attrs[k]) : null);
  el.setAttribute = (k, v) => { el.attrs[k] = String(v); };
  el.removeAttribute = (k) => { delete el.attrs[k]; };
  el.appendChild = (c) => { el.children.push(c); return c; };
  el.querySelectorAll = (sel) => {
    const parts = sel.split(',').map((s) => s.trim());
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        const hit = parts.some((p) => {
          if (p.startsWith('.')) return c.classList.contains(p.slice(1));
          return c.tagName.toLowerCase() === p.toLowerCase();
        });
        if (hit) out.push(c);
        walk(c);
      }
    };
    walk(el);
    return out;
  };
  return el;
}

test('pure helpers: optionId, nextActiveIndex, and formatResultCount', () => {
  assert.strictEqual(ComboboxA11y.optionId('quick-pick', 3), 'quick-pick-option-3');
  assert.strictEqual(ComboboxA11y.nextActiveIndex(0, 0, 'ArrowDown'), -1);
  assert.strictEqual(ComboboxA11y.nextActiveIndex(5, 0, 'ArrowDown'), 1);
  assert.strictEqual(ComboboxA11y.nextActiveIndex(5, 4, 'ArrowDown'), 0);
  assert.strictEqual(ComboboxA11y.nextActiveIndex(5, 0, 'ArrowUp'), 4);
  assert.strictEqual(ComboboxA11y.nextActiveIndex(5, 2, 'Home'), 0);
  assert.strictEqual(ComboboxA11y.nextActiveIndex(5, 2, 'End'), 4);
  assert.strictEqual(ComboboxA11y.nextActiveIndex(5, 2, 'Enter'), null);

  assert.strictEqual(ComboboxA11y.formatResultCount(0, 'en'), 'No results');
  assert.strictEqual(ComboboxA11y.formatResultCount(1, 'en'), '1 result');
  assert.strictEqual(ComboboxA11y.formatResultCount(7, 'en'), '7 results');
  assert.strictEqual(ComboboxA11y.formatResultCount(0, 'ja'), '0件の結果');
  assert.strictEqual(ComboboxA11y.formatResultCount(3, 'ja'), '3件の結果');
});

test('createController initializes combobox, non-listbox container, scrollable tabindex, and live status region', () => {
  const input = makeEl('input', 'quick-pick-input');
  const listbox = makeEl('div', 'quick-pick-list');
  const statusEl = makeEl('div', 'quick-pick-status');

  const ctrl = ComboboxA11y.createController({
    input,
    listbox,
    statusEl,
    optionSelector: '.quick-pick-item',
    idPrefix: 'quick-pick',
    label: 'Commands'
  });

  assert.strictEqual(input.getAttribute('role'), 'combobox');
  assert.strictEqual(input.getAttribute('aria-autocomplete'), 'list');
  assert.strictEqual(input.getAttribute('aria-controls'), 'quick-pick-list');
  assert.strictEqual(input.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(listbox.getAttribute('role'), 'region');
  assert.strictEqual(listbox.getAttribute('aria-label'), 'Commands');
  assert.strictEqual(listbox.getAttribute('tabindex'), '0');
  assert.strictEqual(statusEl.getAttribute('role'), 'status');
  assert.strictEqual(statusEl.getAttribute('aria-live'), 'polite');

  ctrl.setExpanded(true);
  assert.strictEqual(input.getAttribute('aria-expanded'), 'true');
});

test('syncOptions assigns role=option, unique IDs, aria-selected, aria-activedescendant, and polite announcements', () => {
  const input = makeEl('input', 'quick-pick-input');
  const listbox = makeEl('div', 'quick-pick-list');
  const statusEl = makeEl('div', 'quick-pick-status');

  const opt0 = makeEl('div', '', ['quick-pick-item']);
  opt0.appendChild(makeEl('span', '', ['quick-pick-item-icon']));
  const opt1 = makeEl('div', '', ['quick-pick-item']);
  const opt2 = makeEl('div', '', ['quick-pick-item']);
  listbox.appendChild(opt0);
  listbox.appendChild(opt1);
  listbox.appendChild(opt2);

  const ctrl = ComboboxA11y.createController({
    input,
    listbox,
    statusEl,
    optionSelector: '.quick-pick-item',
    idPrefix: 'quick-pick',
    label: 'Commands'
  });

  const activeId = ctrl.syncOptions(1, { expanded: true, announce: true });
  assert.strictEqual(activeId, 'quick-pick-option-1');
  assert.strictEqual(listbox.getAttribute('role'), 'listbox');
  assert.strictEqual(input.getAttribute('aria-activedescendant'), 'quick-pick-option-1');
  assert.strictEqual(input.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(opt0.id, 'quick-pick-option-0');
  assert.strictEqual(opt0.getAttribute('role'), 'option');
  assert.strictEqual(opt0.getAttribute('aria-selected'), 'false');
  assert.strictEqual(opt0.children[0].getAttribute('aria-hidden'), 'true');
  assert.strictEqual(opt1.id, 'quick-pick-option-1');
  assert.strictEqual(opt1.getAttribute('aria-selected'), 'true');
  assert.strictEqual(opt2.getAttribute('aria-selected'), 'false');
  assert.strictEqual(statusEl.textContent, '3 results');

  // Selection move without announce keeps status text unchanged
  ctrl.syncOptions(2, { expanded: true, announce: false });
  assert.strictEqual(listbox.getAttribute('role'), 'listbox');
  assert.strictEqual(input.getAttribute('aria-activedescendant'), 'quick-pick-option-2');
  assert.strictEqual(opt1.getAttribute('aria-selected'), 'false');
  assert.strictEqual(opt2.getAttribute('aria-selected'), 'true');

  // Empty state removes role="listbox", sets aria-expanded="false", clears aria-activedescendant, and announces "No results"
  listbox.children = [];
  const none = ctrl.syncOptions(-1, { expanded: true, announce: true });
  assert.strictEqual(none, null);
  assert.strictEqual(listbox.getAttribute('role'), 'region');
  assert.strictEqual(input.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(input.getAttribute('aria-activedescendant'), null);
  assert.strictEqual(statusEl.textContent, 'No results');

  // Collapsing clears aria-activedescendant and status
  ctrl.setExpanded(false);
  assert.strictEqual(input.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(input.getAttribute('aria-activedescendant'), null);
  assert.strictEqual(statusEl.textContent, '');
});

test('setActiveIndex updates aria-selected and aria-activedescendant with zero querySelectorAll calls after syncOptions', () => {
  const input = makeEl('input', 'quick-pick-input');
  const listbox = makeEl('div', 'quick-pick-list');
  const statusEl = makeEl('div', 'quick-pick-status');

  const opt0 = makeEl('div', '', ['quick-pick-item']);
  opt0.appendChild(makeEl('span', '', ['quick-pick-item-icon']));
  const opt1 = makeEl('div', '', ['quick-pick-item']);
  const opt2 = makeEl('div', '', ['quick-pick-item']);
  listbox.appendChild(opt0);
  listbox.appendChild(opt1);
  listbox.appendChild(opt2);

  let qsaCalls = 0;
  const origListboxQsa = listbox.querySelectorAll;
  listbox.querySelectorAll = (sel) => {
    qsaCalls++;
    return origListboxQsa(sel);
  };
  for (const opt of [opt0, opt1, opt2]) {
    const origOptQsa = opt.querySelectorAll;
    opt.querySelectorAll = (sel) => {
      qsaCalls++;
      return origOptQsa(sel);
    };
  }

  const ctrl = ComboboxA11y.createController({
    input,
    listbox,
    statusEl,
    optionSelector: '.quick-pick-item',
    idPrefix: 'quick-pick',
    label: 'Commands'
  });

  ctrl.syncOptions(0, { expanded: true, announce: true });
  assert.ok(qsaCalls > 0, 'syncOptions queries DOM on initial full render');
  qsaCalls = 0;

  // Move to index 2 with zero querySelectorAll calls (isConnected is undefined on mock nodes)
  const id2 = ctrl.setActiveIndex(2, { expanded: true });
  assert.strictEqual(qsaCalls, 0, 'setActiveIndex must not call querySelectorAll');
  assert.strictEqual(id2, 'quick-pick-option-2');
  assert.strictEqual(input.getAttribute('aria-activedescendant'), 'quick-pick-option-2');
  assert.strictEqual(input.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(opt0.getAttribute('aria-selected'), 'false');
  assert.strictEqual(opt1.getAttribute('aria-selected'), 'false');
  assert.strictEqual(opt2.getAttribute('aria-selected'), 'true');

  // Same index preserves aria-selected="true" without clearing it or querying DOM
  const idSame = ctrl.setActiveIndex(2, { expanded: true });
  assert.strictEqual(qsaCalls, 0, 'setActiveIndex on same index must not call querySelectorAll');
  assert.strictEqual(idSame, 'quick-pick-option-2');
  assert.strictEqual(opt2.getAttribute('aria-selected'), 'true');

  // Move to index 1
  const id1 = ctrl.setActiveIndex(1, { expanded: true });
  assert.strictEqual(qsaCalls, 0);
  assert.strictEqual(id1, 'quick-pick-option-1');
  assert.strictEqual(opt2.getAttribute('aria-selected'), 'false');
  assert.strictEqual(opt1.getAttribute('aria-selected'), 'true');
  assert.strictEqual(input.getAttribute('aria-activedescendant'), 'quick-pick-option-1');

  // Detached option (isConnected === false) falls back to syncOptions
  opt1.isConnected = false;
  const fallbackId = ctrl.setActiveIndex(0, { expanded: true });
  assert.ok(qsaCalls > 0, 'detached cached option triggers syncOptions fallback');
  assert.strictEqual(fallbackId, 'quick-pick-option-0');
  assert.strictEqual(opt0.getAttribute('aria-selected'), 'true');
  assert.strictEqual(opt1.getAttribute('aria-selected'), 'false');

  // setExpanded(false) resets cache so a subsequent setActiveIndex falls back to syncOptions
  delete opt1.isConnected;
  ctrl.setExpanded(false);
  qsaCalls = 0;
  const afterCollapseId = ctrl.setActiveIndex(1, { expanded: true });
  assert.ok(qsaCalls > 0, 'setExpanded(false) clears option cache');
  assert.strictEqual(afterCollapseId, 'quick-pick-option-1');
  assert.strictEqual(opt1.getAttribute('aria-selected'), 'true');
});

console.log(`\ncombobox_a11y_test: ${passed} passed`);
