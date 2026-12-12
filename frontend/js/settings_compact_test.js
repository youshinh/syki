const assert = require('assert');
const SettingsCompact = require('./settings_compact.js');

// Lightweight DOM stub sufficient to exercise SettingsCompact.init / wrapSections / applySearchFilter.
function makeClassList(el, initial = []) {
  const set = new Set(initial);
  const sync = () => { el._className = Array.from(set).join(' '); };
  sync();
  return {
    add: (...cls) => { cls.forEach((c) => { if (c) set.add(c); }); sync(); },
    remove: (...cls) => { cls.forEach((c) => set.delete(c)); sync(); },
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); sync(); return false; }
        set.add(c); sync(); return true;
      }
      if (force) set.add(c); else set.delete(c);
      sync();
      return !!force;
    },
    contains: (c) => set.has(c),
    _resetFromString: (str) => {
      set.clear();
      String(str || '').trim().split(/\s+/).filter(Boolean).forEach((c) => set.add(c));
      sync();
    },
  };
}

function matchesSimpleSelector(el, sel) {
  const s = sel.trim();
  if (!s) return false;
  // Support direct-child combinator "A > B"
  if (s.includes('>')) {
    const parts = s.split('>').map((p) => p.trim());
    let cur = el;
    for (let i = parts.length - 1; i >= 0; i--) {
      if (!cur || !matchesSimpleSelector(cur, parts[i])) return false;
      cur = i > 0 ? cur.parentElement : cur;
    }
    return true;
  }
  // Support descendant combinator "A B"
  if (/\s+/.test(s)) {
    const parts = s.split(/\s+/);
    if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimpleSelector(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  // Single compound selector: tag#id.cls1.cls2[attr]
  let rest = s;
  const attrMatches = [];
  rest = rest.replace(/\[([^\]]+)\]/g, (_, a) => { attrMatches.push(a); return ''; });
  const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], '');
  }
  const classes = [];
  rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_, c) => { classes.push(c); return ''; });
  const tag = rest.trim().toLowerCase();
  if (tag && el.tagName.toLowerCase() !== tag) return false;
  for (const c of classes) {
    if (!el.classList.contains(c)) return false;
  }
  for (const a of attrMatches) {
    const eqIdx = a.indexOf('=');
    if (eqIdx === -1) {
      if (!el.hasAttribute(a)) return false;
    } else {
      const k = a.slice(0, eqIdx).trim();
      const v = a.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (el.getAttribute(k) !== v) return false;
    }
  }
  return true;
}

function matchesSelectorList(el, selectorList) {
  return selectorList.split(',').some((part) => matchesSimpleSelector(el, part));
}

function createEl(tagName, opts = {}) {
  const attrs = Object.assign({}, opts.attrs || {});
  const listeners = {};
  const el = {
    tagName: tagName.toUpperCase(),
    id: opts.id || '',
    children: [],
    parentElement: null,
    open: false,
    value: opts.value || '',
    checked: !!opts.checked,
    placeholder: opts.placeholder || '',
    type: opts.type || '',
    dataset: {},
    _text: opts.text || '',
    _className: '',
    get className() { return this._className; },
    set className(val) { this.classList._resetFromString(val); },
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    },
    set textContent(v) { this._text = String(v); },
    appendChild(child) {
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx !== -1) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = this;
      this.children.push(child);
      return child;
    },
    insertBefore(newNode, refNode) {
      if (newNode.parentElement) {
        const oldIdx = newNode.parentElement.children.indexOf(newNode);
        if (oldIdx !== -1) newNode.parentElement.children.splice(oldIdx, 1);
      }
      const idx = this.children.indexOf(refNode);
      newNode.parentElement = this;
      if (idx === -1) this.children.push(newNode);
      else this.children.splice(idx, 0, newNode);
      return newNode;
    },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    setAttribute(k, v) { attrs[k] = String(v); },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    dispatch(type, evt = {}) {
      (listeners[type] || []).forEach((fn) => fn(Object.assign({ target: this }, evt)));
    },
    click() { this.clicked = (this.clicked || 0) + 1; },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSelectorList(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSelectorList(child, sel)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  el.classList = makeClassList(el, opts.classes || []);
  return el;
}

function createDoc(root) {
  return {
    documentElement: { lang: 'en' },
    createElement: (tag) => createEl(tag),
    getElementById: (id) => {
      if (root.id === id) return root;
      return root.querySelector(`#${id}`);
    },
  };
}

// 1. planSections flags hidden headers and preserves section boundaries
{
  const plan = SettingsCompact.planSections([
    { header: false }, // intro before first header
    { header: true, basic: true, plain: false, hidden: false },
    { header: false }, // field 1
    { header: true, basic: false, plain: false, hidden: true }, // #sendto-section (hidden)
    { header: false }, // #sendto-card
    { header: false }, // #filetypes-card
    { header: true, basic: false, plain: true, hidden: false }, // plain section
    { header: false }, // field 2
  ]);

  assert.strictEqual(plan.length, 3);
  assert.deepStrictEqual(plan[0], { start: 1, end: 3, basic: true, plain: false, hidden: false });
  assert.deepStrictEqual(plan[1], { start: 3, end: 6, basic: false, plain: false, hidden: true });
  assert.deepStrictEqual(plan[2], { start: 6, end: 8, basic: false, plain: true, hidden: false });

  // Omitting `hidden` defaults cleanly to false
  const legacyPlan = SettingsCompact.planSections([
    { header: true, basic: false, plain: false },
    { header: false },
  ]);
  assert.deepStrictEqual(legacyPlan, [{ start: 0, end: 2, basic: false, plain: false, hidden: false }]);
}

// 2. wrapSections creates no <details> for hidden #sendto-section and preserves boundaries
{
  const root = createEl('div', { classes: ['modal-card'] });
  const paneGeneral = createEl('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneTools = createEl('div', { id: 'pane-tools', classes: ['settings-pane'] });

  const cmdHeader = createEl('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  cmdHeader.appendChild(createEl('h3', { text: 'Commands', attrs: { 'data-i18n': 'sectionAgentCommands' } }));
  const cmdGroup = createEl('div', { classes: ['form-group'], text: 'Open CLI execution results in a new tab' });

  const sendToHeader = createEl('div', { id: 'sendto-section', classes: ['settings-section-header', 'hidden'] });
  sendToHeader.appendChild(createEl('h3', { text: 'OS Integration (Send To)', attrs: { 'data-i18n': 'sectionSendTo' } }));
  const sendToCard = createEl('div', { id: 'sendto-card', classes: ['local-ai-card', 'hidden'], text: 'Send To menu' });
  const fileTypesCard = createEl('div', { id: 'filetypes-card', classes: ['local-ai-card', 'hidden'], text: 'Open text files with syki' });

  paneTools.appendChild(cmdHeader);
  paneTools.appendChild(cmdGroup);
  paneTools.appendChild(sendToHeader);
  paneTools.appendChild(sendToCard);
  paneTools.appendChild(fileTypesCard);

  root.appendChild(paneGeneral);
  root.appendChild(paneTools);

  const doc = createDoc(root);
  SettingsCompact.init(doc);

  const wrappedDetails = paneTools.querySelectorAll('details.settings-section');
  assert.strictEqual(wrappedDetails.length, 1, 'only the visible Commands section should be wrapped in <details>');
  assert.strictEqual(wrappedDetails[0].querySelector('summary .settings-section-header'), cmdHeader);
  assert.strictEqual(wrappedDetails[0].querySelector('#sendto-section'), null, 'hidden #sendto-section must not be inside any <details>');
  assert.strictEqual(wrappedDetails[0].querySelector('#sendto-card'), null, 'trailing #sendto-card must not be folded into previous section');
  assert.strictEqual(wrappedDetails[0].querySelector('#filetypes-card'), null, 'trailing #filetypes-card must not be folded into previous section');
  assert.strictEqual(sendToHeader.parentElement, paneTools, 'hidden #sendto-section stays directly under #pane-tools');
  assert.strictEqual(sendToCard.parentElement, paneTools, 'trailing #sendto-card stays directly under #pane-tools');
  assert.strictEqual(fileTypesCard.parentElement, paneTools, 'trailing #filetypes-card stays directly under #pane-tools');
}

// 3. applySearchFilter ignores hidden details.settings-section elements
{
  const root = createEl('div', { classes: ['modal-card'] });
  const searchEl = createEl('input', { id: 'cfg-settings-search', type: 'text' });
  const tabGeneral = createEl('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const tabTools = createEl('button', { id: 'tab-btn-tools', classes: ['settings-tab-btn'] });
  const paneGeneral = createEl('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneTools = createEl('div', { id: 'pane-tools', classes: ['settings-pane'] });

  const visibleHeader = createEl('div', { classes: ['settings-section-header'] });
  visibleHeader.appendChild(createEl('h3', { text: 'Agent Commands' }));
  const visibleGroup = createEl('div', { classes: ['form-group'], text: 'Run command output placement' });

  const laterHiddenHeader = createEl('div', { id: 'sendto-section', classes: ['settings-section-header'] });
  laterHiddenHeader.appendChild(createEl('h3', { text: 'OS Integration (Send To)' }));
  const laterHiddenCard = createEl('div', { id: 'sendto-card', classes: ['local-ai-card'], text: 'Send To OCR shortcut' });

  paneTools.appendChild(visibleHeader);
  paneTools.appendChild(visibleGroup);
  paneTools.appendChild(laterHiddenHeader);
  paneTools.appendChild(laterHiddenCard);

  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(tabTools);
  root.appendChild(paneGeneral);
  root.appendChild(paneTools);

  const doc = createDoc(root);
  SettingsCompact.init(doc);

  // Simulate hiding the wrapped details.settings-section after init()
  const detailsList = paneTools.querySelectorAll('details.settings-section');
  assert.strictEqual(detailsList.length, 2);
  const sendToDetails = detailsList[1];
  sendToDetails.classList.add('hidden');
  sendToDetails.open = false;

  // Search for a term that only appears inside the hidden section
  searchEl.value = 'Send To';
  searchEl.dispatch('input');

  assert.strictEqual(tabTools.getAttribute('data-match-count'), null, 'hidden section must not inflate tab match count');
  assert.strictEqual(sendToDetails.open, false, 'hidden section must not be opened by search');
  assert.strictEqual(laterHiddenCard.classList.contains('settings-search-hit'), false, 'hidden section children must not be marked as search hits');

  // Search for a term in the visible section still works
  searchEl.value = 'placement';
  searchEl.dispatch('input');

  assert.strictEqual(tabTools.getAttribute('data-match-count'), '1', 'visible matching section should report exact count');
  assert.strictEqual(detailsList[0].open, true, 'visible matching section should auto-open');
  assert.strictEqual(sendToDetails.open, false, 'hidden section remains closed');
}

// 4. applySearchFilter updates #cfg-settings-section option match counts, resets on clear, and syncs auto-jump
{
  const root = createEl('div', { classes: ['modal-card'] });
  const searchEl = createEl('input', { id: 'cfg-settings-search', type: 'text' });
  const tabGeneral = createEl('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'], text: 'General' });
  const tabTools = createEl('button', { id: 'tab-btn-tools', classes: ['settings-tab-btn'], text: 'Tools & Search' });
  const picker = createEl('select', { id: 'cfg-settings-section', value: 'general' });
  const optGeneral = createEl('option', { value: 'general', text: 'General' });
  const optTools = createEl('option', { value: 'tools', text: 'Tools & Search' });
  picker.appendChild(optGeneral);
  picker.appendChild(optTools);

  const paneGeneral = createEl('div', { id: 'pane-general', classes: ['settings-pane'] });
  const genHeader = createEl('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  genHeader.appendChild(createEl('h3', { text: 'Basic Settings' }));
  const genGroup = createEl('div', { classes: ['form-group'], text: 'Editor font Cascadia Code' });
  paneGeneral.appendChild(genHeader);
  paneGeneral.appendChild(genGroup);

  const paneTools = createEl('div', { id: 'pane-tools', classes: ['settings-pane'] });
  const toolsHeader = createEl('div', { classes: ['settings-section-header'] });
  toolsHeader.appendChild(createEl('h3', { text: 'Agent Commands' }));
  const toolsGroup1 = createEl('div', { classes: ['form-group'], text: 'Semantic index rebuild' });
  const toolsGroup2 = createEl('div', { classes: ['form-group'], text: 'Semantic vector threshold' });
  paneTools.appendChild(toolsHeader);
  paneTools.appendChild(toolsGroup1);
  paneTools.appendChild(toolsGroup2);

  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(tabTools);
  root.appendChild(picker);
  root.appendChild(paneGeneral);
  root.appendChild(paneTools);

  const doc = createDoc(root);
  SettingsCompact.init(doc);

  searchEl.value = 'semantic';
  searchEl.dispatch('input');

  assert.strictEqual(optGeneral.textContent, 'General', 'non-matching tab option stays clean');
  assert.strictEqual(optTools.textContent, 'Tools & Search (2)', 'matching tab option appends match count');
  assert.strictEqual(tabTools.clicked, 1, 'auto-jump clicks matching tab button');
  assert.strictEqual(picker.value, 'tools', 'auto-jump updates picker value to matching tab');

  // Clearing search restores clean option labels
  searchEl.value = '';
  searchEl.dispatch('input');
  assert.strictEqual(optGeneral.textContent, 'General');
  assert.strictEqual(optTools.textContent, 'Tools & Search', 'clearing search removes match count suffix');
}

console.log('PASS: settings_compact_test.js');
