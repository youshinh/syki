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
    click() {
      this.clicked = (this.clicked || 0) + 1;
      (listeners.click || []).forEach((fn) => fn({ target: this }));
    },
    focus() { this.focused = true; },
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

// 4. AI tier panel search auto-selects Thinking tier, opens nested override drawer, highlights #cfg-force-thinking-input, and restores prior state on clear
{
  const root = createEl('div', { classes: ['modal-card'] });
  const searchEl = createEl('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = createEl('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const tabModel = createEl('button', { id: 'tab-btn-model', classes: ['settings-tab-btn'] });
  const modalBody = createEl('div', { classes: ['modal-body'] });
  const paneGeneral = createEl('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneModel = createEl('div', { id: 'pane-model', classes: ['settings-pane', 'hidden'] });

  const aiHeader = createEl('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  aiHeader.appendChild(createEl('h3', { text: 'Writing & commands' }));

  const tierCard = createEl('div', { classes: ['ai-frame-card'] });
  const tierCardTitle = createEl('div', { classes: ['ai-frame-title'], text: '2. Models by Purpose' });
  const tierSelect = createEl('select', { id: 'cfg-text-tier-select', value: 'standard' });
  const tierTabs = createEl('div', { id: 'ai-tier-tabs', classes: ['ai-tier-tabs'] });
  const tabStd = createEl('button', { classes: ['ai-tier-tab', 'active'], attrs: { 'data-tier': 'standard' }, text: 'Standard' });
  tabStd.dataset.tier = 'standard';
  const tabFast = createEl('button', { classes: ['ai-tier-tab'], attrs: { 'data-tier': 'fast' }, text: 'Fast' });
  tabFast.dataset.tier = 'fast';
  const tabThink = createEl('button', { classes: ['ai-tier-tab'], attrs: { 'data-tier': 'thinking' }, text: 'Thinking' });
  tabThink.dataset.tier = 'thinking';
  tierTabs.appendChild(tabStd);
  tierTabs.appendChild(tabFast);
  tierTabs.appendChild(tabThink);

  const panelStd = createEl('div', { id: 'text-tier-panel-standard' });
  const stdModelGrp = createEl('div', { classes: ['form-group'], text: 'Model Name:' });
  const stdOverride = createEl('details', { classes: ['ai-override-box'] });
  stdOverride.appendChild(createEl('summary', { text: 'Advanced (limits)' }));
  stdOverride.appendChild(createEl('div', { classes: ['form-group'], text: 'Standard Max Output Chars (0 = default 1000)' }));
  panelStd.appendChild(stdModelGrp);
  panelStd.appendChild(stdOverride);

  const panelFast = createEl('div', { id: 'text-tier-panel-fast', classes: ['hidden'] });
  panelFast.appendChild(createEl('div', { classes: ['form-group'], text: 'Fast Model Name (optional):' }));
  const fastOverride = createEl('details', { classes: ['ai-override-box'] });
  fastOverride.appendChild(createEl('summary', { text: 'Advanced (limits & endpoint)' }));
  fastOverride.appendChild(createEl('div', { classes: ['form-group'], text: 'Fast Tier Max Input Chars (0 = default 300)' }));
  panelFast.appendChild(fastOverride);

  const panelThink = createEl('div', { id: 'text-tier-panel-thinking', classes: ['hidden'] });
  panelThink.appendChild(createEl('p', { classes: ['ai-tier-role-hint'], text: 'Automatically selected for long inputs (1500+ chars) or complex reasoning.' }));
  const thinkModelGrp = createEl('div', { classes: ['form-group'], text: 'Thinking Model Name (optional):' });
  const thinkOverride = createEl('details', { classes: ['ai-override-box'] });
  thinkOverride.appendChild(createEl('summary', { text: 'Advanced (Character limits & custom endpoint)' }));
  const thinkOverrideBody = createEl('div', { classes: ['ai-override-body'] });
  const forceThinkGrp = createEl('div', { classes: ['form-group'], text: 'Force Thinking Input Chars (0 = default 1500):' });
  forceThinkGrp.appendChild(createEl('input', { id: 'cfg-force-thinking-input', type: 'number', placeholder: '0 = 1500' }));
  const thinkMaxOutGrp = createEl('div', { classes: ['form-group'], text: 'Thinking Max Output Chars (0 = unlimited):' });
  thinkOverrideBody.appendChild(forceThinkGrp);
  thinkOverrideBody.appendChild(thinkMaxOutGrp);
  thinkOverride.appendChild(thinkOverrideBody);
  panelThink.appendChild(thinkModelGrp);
  panelThink.appendChild(thinkOverride);

  tierCard.appendChild(tierCardTitle);
  tierCard.appendChild(tierSelect);
  tierCard.appendChild(tierTabs);
  tierCard.appendChild(panelStd);
  tierCard.appendChild(panelFast);
  tierCard.appendChild(panelThink);

  paneModel.appendChild(aiHeader);
  paneModel.appendChild(tierCard);
  modalBody.appendChild(paneGeneral);
  modalBody.appendChild(paneModel);
  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(tabModel);
  root.appendChild(modalBody);

  const doc = createDoc(root);
  SettingsCompact.setSearchHooks(null);
  SettingsCompact.init(doc);

  // User manually opens Standard override drawer before searching
  stdOverride.open = true;

  // Search "thinking"
  searchEl.value = 'thinking';
  searchEl.dispatch('input');

  assert.strictEqual(tierSelect.value, 'thinking', 'should auto-select thinking tier');
  assert.strictEqual(panelThink.classList.contains('hidden'), false, 'thinking panel should be visible');
  assert.strictEqual(panelStd.classList.contains('hidden'), true, 'standard panel should be hidden');
  assert.strictEqual(tabThink.classList.contains('active'), true, 'thinking tier tab should be active');
  assert.strictEqual(tabThink.getAttribute('data-match-count'), '3', 'thinking tier tab should show exact 3 matches');
  assert.strictEqual(tabModel.getAttribute('data-match-count'), '3', 'AI tab should show exact 3 matches');
  assert.strictEqual(thinkOverride.open, true, 'nested thinking override drawer should open');
  assert.strictEqual(forceThinkGrp.classList.contains('settings-search-hit'), true, '#cfg-force-thinking-input group should be highlighted');
  assert.strictEqual(tabModel.clicked, 1, 'should auto-switch from General to AI tab');

  // Search "1500"
  searchEl.value = '1500';
  searchEl.dispatch('input');

  assert.strictEqual(tierSelect.value, 'thinking', '1500 should auto-select thinking tier');
  assert.strictEqual(thinkOverride.open, true, '1500 should open thinking override drawer');
  assert.strictEqual(forceThinkGrp.classList.contains('settings-search-hit'), true, '1500 should highlight force-thinking-input group');
  assert.strictEqual(thinkMaxOutGrp.classList.contains('settings-search-miss'), true, 'non-matching sibling in override drawer should be hidden');

  // Clear search -> restore prior tier (standard) and prior drawer open states
  searchEl.value = '';
  searchEl.dispatch('input');

  assert.strictEqual(tierSelect.value, 'standard', 'clearing search should restore prior standard tier');
  assert.strictEqual(panelStd.classList.contains('hidden'), false, 'standard panel should be visible again');
  assert.strictEqual(panelThink.classList.contains('hidden'), true, 'thinking panel should be hidden again');
  assert.strictEqual(thinkOverride.open, false, 'thinking override drawer should close again');
  assert.strictEqual(stdOverride.open, true, 'previously opened standard override drawer should stay open');
  assert.strictEqual(tabThink.getAttribute('data-match-count'), null, 'tier match badge should be cleared');
}

// 5. Flattened sectionSpeechEngine wraps independently and opens #speech-advanced on "diarization" / "whisper"
{
  const root = createEl('div', { classes: ['modal-card'] });
  const searchEl = createEl('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = createEl('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const tabMedia = createEl('button', { id: 'tab-btn-media', classes: ['settings-tab-btn'] });
  const modalBody = createEl('div', { classes: ['modal-body'] });
  const paneGeneral = createEl('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneMedia = createEl('div', { id: 'pane-media', classes: ['settings-pane', 'hidden'] });

  const voiceHeader = createEl('div', { classes: ['settings-section-header'] });
  voiceHeader.appendChild(createEl('h3', { text: 'Voice input' }));
  const voiceGrp = createEl('div', { classes: ['form-group'], text: 'Voice model' });

  const speechHeader = createEl('div', { classes: ['settings-section-header'] });
  speechHeader.appendChild(createEl('h3', { text: 'On-device speech recognition', attrs: { 'data-i18n': 'sectionSpeechEngine' } }));
  const speechBlock = createEl('div', { id: 'speech-engine-block', classes: ['hidden'] });
  const speechPanel = createEl('div', { id: 'speech-whisper-panel' });
  const runtimeGrp = createEl('div', { classes: ['form-group'], text: 'On-device speech engine Whisper' });
  const speechAdv = createEl('details', { id: 'speech-advanced', classes: ['form-group'] });
  speechAdv.appendChild(createEl('summary', { text: 'Advanced' }));
  const diarizeGrp = createEl('div', { classes: ['form-group'], text: 'Speaker identification (Diarization: label speakers in meetings)' });
  const enhanceGrp = createEl('div', { classes: ['form-group'], text: 'Audio enhancement' });
  speechAdv.appendChild(diarizeGrp);
  speechAdv.appendChild(enhanceGrp);
  speechPanel.appendChild(runtimeGrp);
  speechPanel.appendChild(speechAdv);
  speechBlock.appendChild(speechPanel);

  paneMedia.appendChild(voiceHeader);
  paneMedia.appendChild(voiceGrp);
  paneMedia.appendChild(speechHeader);
  paneMedia.appendChild(speechBlock);

  modalBody.appendChild(paneGeneral);
  modalBody.appendChild(paneMedia);
  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(tabMedia);
  root.appendChild(modalBody);

  const doc = createDoc(root);
  SettingsCompact.setSearchHooks(null);
  SettingsCompact.init(doc);

  const mediaSections = paneMedia.querySelectorAll('details.settings-section');
  assert.strictEqual(mediaSections.length, 2, 'Voice input and On-device speech recognition should be separate collapsible sections');

  searchEl.value = 'diarization';
  searchEl.dispatch('input');

  assert.strictEqual(mediaSections[1].open, true, 'On-device speech recognition section should open');
  assert.strictEqual(speechBlock.classList.contains('hidden'), false, 'speech-engine-block should be revealed during search');
  assert.strictEqual(speechAdv.open, true, '#speech-advanced should expand');
  assert.strictEqual(diarizeGrp.classList.contains('settings-search-hit'), true, 'diarization row should be highlighted');
  assert.strictEqual(enhanceGrp.classList.contains('settings-search-miss'), true, 'non-matching sibling should be hidden');

  // Clear restores #speech-advanced and #speech-engine-block hidden state
  searchEl.value = '';
  searchEl.dispatch('input');
  assert.strictEqual(speechAdv.open, false, '#speech-advanced should close on clear');
  assert.strictEqual(speechBlock.classList.contains('hidden'), true, 'speech-engine-block hidden state should be restored');
}

// 6. Lazy prepareSearch populates Shortcuts and Layout on first non-empty query, syncs filter, and reports exact shortcut row count
{
  const root = createEl('div', { classes: ['modal-card'] });
  const searchEl = createEl('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = createEl('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const tabShortcuts = createEl('button', { id: 'tab-btn-shortcuts', classes: ['settings-tab-btn'] });
  const modalBody = createEl('div', { classes: ['modal-body'] });
  const paneGeneral = createEl('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneShortcuts = createEl('div', { id: 'pane-shortcuts', classes: ['settings-pane', 'hidden'] });

  const layoutHeader = createEl('div', { classes: ['settings-section-header'] });
  layoutHeader.appendChild(createEl('h3', { text: 'Toolbar & context menu' }));
  const layoutBody = createEl('div', { id: 'cfg-layout-details', classes: ['settings-layout-body'] });
  const layoutToolbar = createEl('div', { id: 'cfg-layout-toolbar', classes: ['layout-list'] });
  layoutBody.appendChild(layoutToolbar);
  paneGeneral.appendChild(layoutHeader);
  paneGeneral.appendChild(layoutBody);

  const scFilter = createEl('input', { id: 'cfg-shortcuts-filter', type: 'text' });
  const scBody = createEl('tbody', { id: 'shortcuts-list-body' });
  paneShortcuts.appendChild(scFilter);
  paneShortcuts.appendChild(scBody);

  modalBody.appendChild(paneGeneral);
  modalBody.appendChild(paneShortcuts);
  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(tabShortcuts);
  root.appendChild(modalBody);

  let prepareCalls = 0;
  let lastSyncedQuery = null;
  const allShortcuts = [
    { label: 'Save Note', key: 'Ctrl+S' },
    { label: 'Save As', key: 'Ctrl+Shift+S' },
    { label: 'Toggle Preview', key: 'Ctrl+P' },
  ];
  const renderSc = (q) => {
    scBody.children = [];
    const ql = String(q || '').trim().toLowerCase();
    const matched = allShortcuts.filter((s) => !ql || s.label.toLowerCase().includes(ql) || s.key.toLowerCase().includes(ql));
    if (matched.length === 0 && ql) {
      scBody.appendChild(createEl('tr', { classes: ['shortcut-empty-row'], text: 'No matching shortcuts' }));
      return;
    }
    matched.forEach((s) => {
      scBody.appendChild(createEl('tr', { classes: ['shortcut-action-row'], text: `${s.label} ${s.key}` }));
    });
  };

  const doc = createDoc(root);
  SettingsCompact.setSearchHooks({
    prepareSearch: () => {
      prepareCalls++;
      if (layoutToolbar.children.length === 0) {
        const g = createEl('div', { classes: ['layout-group'] });
        g.appendChild(createEl('div', { classes: ['layout-row'], text: 'Focus Mode' }));
        g.appendChild(createEl('div', { classes: ['layout-row'], text: 'Quick Capture' }));
        layoutToolbar.appendChild(g);
      }
      if (scBody.children.length === 0) renderSc('');
    },
    syncShortcutsFilter: (q) => {
      lastSyncedQuery = q;
      scFilter.value = q;
      renderSc(q);
    },
  });
  SettingsCompact.init(doc);

  assert.strictEqual(prepareCalls, 0, 'lazy sections must not be rendered on init');

  // Search matching 2 shortcuts
  searchEl.value = 'save';
  searchEl.dispatch('input');

  assert.strictEqual(prepareCalls, 1, 'prepareSearch runs on first non-empty query');
  assert.strictEqual(lastSyncedQuery, 'save', 'shortcuts filter synced');
  assert.strictEqual(tabShortcuts.getAttribute('data-match-count'), '2', 'Shortcuts tab badge shows exact matching row count (2)');

  // Search matching a lazily rendered layout row
  searchEl.value = 'Focus Mode';
  searchEl.dispatch('input');

  const layoutSection = paneGeneral.querySelector('details.settings-section');
  assert.strictEqual(layoutSection.open, true, 'Layout section auto-opens on matching toolbar item');
  assert.strictEqual(tabGeneral.getAttribute('data-match-count'), '1', 'General tab shows 1 match for Focus Mode');
  assert.strictEqual(tabShortcuts.getAttribute('data-match-count'), null, 'Shortcuts tab has no badge on 0 matches');

  // Clear search restores unfiltered shortcuts table
  searchEl.value = '';
  searchEl.dispatch('input');

  assert.strictEqual(lastSyncedQuery, '', 'shortcuts filter cleared');
  assert.strictEqual(scBody.querySelectorAll('tr.shortcut-action-row').length, 3, 'all 3 shortcut rows restored');
  SettingsCompact.setSearchHooks(null);
}

// 7. Zero-match query shows localized empty state with Clear search button that resets and focuses search input
{
  const root = createEl('div', { classes: ['modal-card'] });
  const searchEl = createEl('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = createEl('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const modalBody = createEl('div', { classes: ['modal-body'] });
  const paneGeneral = createEl('div', { id: 'pane-general', classes: ['settings-pane'] });
  const header = createEl('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  header.appendChild(createEl('h3', { text: 'General' }));
  paneGeneral.appendChild(header);
  paneGeneral.appendChild(createEl('div', { classes: ['form-group'], text: 'Editor font' }));
  modalBody.appendChild(paneGeneral);
  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(modalBody);

  const doc = createDoc(root);
  SettingsCompact.init(doc);

  searchEl.value = 'zzzz-nonexistent';
  searchEl.dispatch('input');

  const emptyEl = doc.getElementById('settings-search-empty');
  assert.ok(emptyEl, 'empty state element should exist inside .modal-body');
  assert.strictEqual(emptyEl.classList.contains('hidden'), false, 'empty state should be visible on zero matches');
  assert.strictEqual(modalBody.classList.contains('is-search-empty'), true, 'modal-body should have is-search-empty class');
  const msgEl = emptyEl.querySelector('#settings-search-empty-msg');
  assert.ok(msgEl.textContent.includes('zzzz-nonexistent'), 'empty state message should include the query');

  const clearBtn = emptyEl.querySelector('#btn-settings-search-clear');
  assert.ok(clearBtn, 'Clear search button should exist');
  clearBtn.click();

  assert.strictEqual(searchEl.value, '', 'Clear search should clear the search input');
  assert.strictEqual(searchEl.focused, true, 'Clear search should return focus to #cfg-settings-search');
  assert.strictEqual(emptyEl.classList.contains('hidden'), true, 'empty state should hide after clearing');
  assert.strictEqual(modalBody.classList.contains('is-search-empty'), false, 'is-search-empty should be removed');
}

console.log('PASS: settings_compact_test.js');
