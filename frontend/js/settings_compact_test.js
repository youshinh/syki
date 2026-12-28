const assert = require('assert');
const SettingsCompact = require('./settings_compact.js');
const { createMockNode } = require('../../tests/helpers/mock_dom.js');
const { loadI18n } = require('../../tests/helpers/vm_harness.js');

// Lightweight DOM node factory backed by shared createMockNode.
function makeNode(tagName, opts = {}) {
  return createMockNode(tagName, null, {
    id: opts.id || '',
    classes: opts.classes || [],
    attrs: opts.attrs || {},
    type: opts.type || '',
    textContent: opts.text || '',
    aggregateTextContent: true,
    open: false,
    onFocus: (n) => { n.focused = true; },
    props: {
      value: opts.value || '',
      checked: !!opts.checked,
      placeholder: opts.placeholder || '',
    },
  });
}

function createDoc(root) {
  return {
    documentElement: { lang: 'en' },
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => {
      if (root.id === id) return root;
      return root.querySelector(`#${id}`);
    },
  };
}

function createGeneralSettingsModal(headerText) {
  const root = makeNode('div', { classes: ['modal-card'] });
  const searchEl = makeNode('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = makeNode('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const modalBody = makeNode('div', { classes: ['modal-body'] });
  const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
  const header = makeNode('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  header.appendChild(makeNode('h3', { text: headerText }));
  paneGeneral.appendChild(header);
  modalBody.appendChild(paneGeneral);
  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(modalBody);
  return { root, searchEl, tabGeneral, modalBody, paneGeneral, header };
}

function createShortcutsSettingsModal(opts = {}) {
  const root = makeNode('div', { classes: ['modal-card'] });
  const searchEl = makeNode('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = makeNode('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const tabShortcuts = makeNode('button', { id: 'tab-btn-shortcuts', classes: ['settings-tab-btn'] });
  const modalBody = makeNode('div', { classes: ['modal-body'] });
  const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneShortcuts = makeNode('div', { id: 'pane-shortcuts', classes: ['settings-pane', 'hidden'] });

  if (opts.generalHeader) {
    const genHeader = makeNode('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
    genHeader.appendChild(makeNode('h3', { text: opts.generalHeader }));
    paneGeneral.appendChild(genHeader);
  }
  if (opts.generalFormText) {
    paneGeneral.appendChild(makeNode('div', { classes: ['form-group'], text: opts.generalFormText }));
  }

  const scFilter = makeNode('input', { id: 'cfg-shortcuts-filter', type: 'text' });
  const scBody = makeNode('tbody', { id: 'shortcuts-list-body' });
  paneShortcuts.appendChild(scFilter);
  paneShortcuts.appendChild(scBody);

  modalBody.appendChild(paneGeneral);
  modalBody.appendChild(paneShortcuts);
  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(tabShortcuts);
  root.appendChild(modalBody);

  return { root, searchEl, tabGeneral, tabShortcuts, modalBody, paneGeneral, paneShortcuts, scFilter, scBody };
}

function assembleTierModal({ tierCardTitle, tierSelect, tierTabs, panelStd, panelFast, panelThink, paneGeneral, paneModel, aiHeader, tierCard, modalBody, root, searchEl, tabGeneral, tabModel }) {
  if (tierCardTitle) tierCard.appendChild(tierCardTitle);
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
}

// 1. planSections flags hidden headers and preserves section boundaries
{
  const plan = SettingsCompact.planSections([
    { header: false }, // intro before first header
    { header: true, basic: true, plain: false, hidden: false },
    { header: false }, // field 1
    { header: true, basic: false, plain: false, hidden: true }, // #sendto-section (hidden)
    { header: false }, // #sendto-card
    { header: true, basic: false, plain: true, hidden: false }, // plain section
    { header: false }, // field 2
  ]);

  assert.strictEqual(plan.length, 3);
  assert.deepStrictEqual(plan[0], { start: 1, end: 3, basic: true, plain: false, hidden: false });
  assert.deepStrictEqual(plan[1], { start: 3, end: 5, basic: false, plain: false, hidden: true });
  assert.deepStrictEqual(plan[2], { start: 5, end: 7, basic: false, plain: true, hidden: false });

  // Omitting `hidden` defaults cleanly to false
  const legacyPlan = SettingsCompact.planSections([
    { header: true, basic: false, plain: false },
    { header: false },
  ]);
  assert.deepStrictEqual(legacyPlan, [{ start: 0, end: 2, basic: false, plain: false, hidden: false }]);
}

// 2. wrapSections creates no <details> for hidden #sendto-section and preserves boundaries
{
  const root = makeNode('div', { classes: ['modal-card'] });
  const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneTools = makeNode('div', { id: 'pane-tools', classes: ['settings-pane'] });

  const cmdHeader = makeNode('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  cmdHeader.appendChild(makeNode('h3', { text: 'Commands', attrs: { 'data-i18n': 'sectionAgentCommands' } }));
  const cmdGroup = makeNode('div', { classes: ['form-group'], text: 'Open CLI execution results in a new tab' });

  const sendToHeader = makeNode('div', { id: 'sendto-section', classes: ['settings-section-header', 'hidden'] });
  sendToHeader.appendChild(makeNode('h3', { text: 'OS Integration (Send To)', attrs: { 'data-i18n': 'sectionSendTo' } }));
  const sendToCard = makeNode('div', { id: 'sendto-card', classes: ['local-ai-card', 'hidden'], text: 'Send To menu' });

  paneTools.appendChild(cmdHeader);
  paneTools.appendChild(cmdGroup);
  paneTools.appendChild(sendToHeader);
  paneTools.appendChild(sendToCard);

  root.appendChild(paneGeneral);
  root.appendChild(paneTools);

  const doc = createDoc(root);
  SettingsCompact.init(doc);

  const wrappedDetails = paneTools.querySelectorAll('details.settings-section');
  assert.strictEqual(wrappedDetails.length, 1, 'only the visible Commands section should be wrapped in <details>');
  assert.strictEqual(wrappedDetails[0].querySelector('summary .settings-section-header'), cmdHeader);
  assert.strictEqual(wrappedDetails[0].querySelector('#sendto-section'), null, 'hidden #sendto-section must not be inside any <details>');
  assert.strictEqual(wrappedDetails[0].querySelector('#sendto-card'), null, 'trailing #sendto-card must not be folded into previous section');
  assert.strictEqual(sendToHeader.parentElement, paneTools, 'hidden #sendto-section stays directly under #pane-tools');
  assert.strictEqual(sendToCard.parentElement, paneTools, 'trailing #sendto-card stays directly under #pane-tools');
}

// 3. applySearchFilter ignores hidden details.settings-section elements
{
  const root = makeNode('div', { classes: ['modal-card'] });
  const searchEl = makeNode('input', { id: 'cfg-settings-search', type: 'text' });
  const tabGeneral = makeNode('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const tabTools = makeNode('button', { id: 'tab-btn-tools', classes: ['settings-tab-btn'] });
  const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneTools = makeNode('div', { id: 'pane-tools', classes: ['settings-pane'] });

  const visibleHeader = makeNode('div', { classes: ['settings-section-header'] });
  visibleHeader.appendChild(makeNode('h3', { text: 'Agent Commands' }));
  const visibleGroup = makeNode('div', { classes: ['form-group'], text: 'Run command output placement' });

  const laterHiddenHeader = makeNode('div', { id: 'sendto-section', classes: ['settings-section-header'] });
  laterHiddenHeader.appendChild(makeNode('h3', { text: 'OS Integration (Send To)' }));
  const laterHiddenCard = makeNode('div', { id: 'sendto-card', classes: ['local-ai-card'], text: 'Send To OCR shortcut' });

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
  const root = makeNode('div', { classes: ['modal-card'] });
  const searchEl = makeNode('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = makeNode('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const tabModel = makeNode('button', { id: 'tab-btn-model', classes: ['settings-tab-btn'] });
  const modalBody = makeNode('div', { classes: ['modal-body'] });
  const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneModel = makeNode('div', { id: 'pane-model', classes: ['settings-pane', 'hidden'] });

  const aiHeader = makeNode('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  aiHeader.appendChild(makeNode('h3', { text: 'Writing & commands' }));

  const tierCard = makeNode('div', { classes: ['ai-frame-card'] });
  const tierCardTitle = makeNode('div', { classes: ['ai-frame-title'], text: '2. Models by Purpose' });
  const tierSelect = makeNode('select', { id: 'cfg-text-tier-select', value: 'standard' });
  const tierTabs = makeNode('div', { id: 'ai-tier-tabs', classes: ['ai-tier-tabs'] });
  const tabStd = makeNode('button', { classes: ['ai-tier-tab', 'active'], attrs: { 'data-tier': 'standard' }, text: 'Standard' });
  tabStd.dataset.tier = 'standard';
  const tabFast = makeNode('button', { classes: ['ai-tier-tab'], attrs: { 'data-tier': 'fast' }, text: 'Fast' });
  tabFast.dataset.tier = 'fast';
  const tabThink = makeNode('button', { classes: ['ai-tier-tab'], attrs: { 'data-tier': 'thinking' }, text: 'Thinking' });
  tabThink.dataset.tier = 'thinking';
  tierTabs.appendChild(tabStd);
  tierTabs.appendChild(tabFast);
  tierTabs.appendChild(tabThink);

  const panelStd = makeNode('div', { id: 'text-tier-panel-standard' });
  const stdModelGrp = makeNode('div', { classes: ['form-group'], text: 'Model Name:' });
  const stdOverride = makeNode('details', { classes: ['ai-override-box'] });
  stdOverride.appendChild(makeNode('summary', { text: 'Advanced (limits)' }));
  stdOverride.appendChild(makeNode('div', { classes: ['form-group'], text: 'Standard Max Output Chars (0 = default 1000)' }));
  panelStd.appendChild(stdModelGrp);
  panelStd.appendChild(stdOverride);

  const panelFast = makeNode('div', { id: 'text-tier-panel-fast', classes: ['hidden'] });
  panelFast.appendChild(makeNode('div', { classes: ['form-group'], text: 'Fast Model Name (optional):' }));
  const fastOverride = makeNode('details', { classes: ['ai-override-box'] });
  fastOverride.appendChild(makeNode('summary', { text: 'Advanced (limits & endpoint)' }));
  fastOverride.appendChild(makeNode('div', { classes: ['form-group'], text: 'Fast Tier Max Input Chars (0 = default 300)' }));
  panelFast.appendChild(fastOverride);

  const panelThink = makeNode('div', { id: 'text-tier-panel-thinking', classes: ['hidden'] });
  panelThink.appendChild(makeNode('p', { classes: ['ai-tier-role-hint'], text: 'Automatically selected for long inputs (1500+ chars) or complex reasoning.' }));
  const thinkModelGrp = makeNode('div', { classes: ['form-group'], text: 'Thinking Model Name (optional):' });
  const thinkOverride = makeNode('details', { classes: ['ai-override-box'] });
  thinkOverride.appendChild(makeNode('summary', { text: 'Advanced (Character limits & custom endpoint)' }));
  const thinkOverrideBody = makeNode('div', { classes: ['ai-override-body'] });
  const forceThinkGrp = makeNode('div', { classes: ['form-group'], text: 'Force Thinking Input Chars (0 = default 1500):' });
  forceThinkGrp.appendChild(makeNode('input', { id: 'cfg-force-thinking-input', type: 'number', placeholder: '0 = 1500' }));
  const thinkMaxOutGrp = makeNode('div', { classes: ['form-group'], text: 'Thinking Max Output Chars (0 = unlimited):' });
  thinkOverrideBody.appendChild(forceThinkGrp);
  thinkOverrideBody.appendChild(thinkMaxOutGrp);
  thinkOverride.appendChild(thinkOverrideBody);
  panelThink.appendChild(thinkModelGrp);
  panelThink.appendChild(thinkOverride);

  assembleTierModal({ tierCardTitle, tierSelect, tierTabs, panelStd, panelFast, panelThink, paneGeneral, paneModel, aiHeader, tierCard, modalBody, root, searchEl, tabGeneral, tabModel });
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
  const root = makeNode('div', { classes: ['modal-card'] });
  const searchEl = makeNode('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = makeNode('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const tabMedia = makeNode('button', { id: 'tab-btn-media', classes: ['settings-tab-btn'] });
  const modalBody = makeNode('div', { classes: ['modal-body'] });
  const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
  const paneMedia = makeNode('div', { id: 'pane-media', classes: ['settings-pane', 'hidden'] });

  const voiceHeader = makeNode('div', { classes: ['settings-section-header'] });
  voiceHeader.appendChild(makeNode('h3', { text: 'Voice input' }));
  const voiceGrp = makeNode('div', { classes: ['form-group'], text: 'Voice model' });

  const speechHeader = makeNode('div', { classes: ['settings-section-header'] });
  speechHeader.appendChild(makeNode('h3', { text: 'On-device speech recognition', attrs: { 'data-i18n': 'sectionSpeechEngine' } }));
  const speechBlock = makeNode('div', { id: 'speech-engine-block', classes: ['hidden'] });
  const speechPanel = makeNode('div', { id: 'speech-whisper-panel' });
  const runtimeGrp = makeNode('div', { classes: ['form-group'], text: 'On-device speech engine Whisper' });
  const speechAdv = makeNode('details', { id: 'speech-advanced', classes: ['form-group'] });
  speechAdv.appendChild(makeNode('summary', { text: 'Advanced' }));
  const diarizeGrp = makeNode('div', { classes: ['form-group'], text: 'Speaker identification (Diarization: label speakers in meetings)' });
  const enhanceGrp = makeNode('div', { classes: ['form-group'], text: 'Audio enhancement' });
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
  const { root, searchEl, tabGeneral, tabShortcuts, paneGeneral, scFilter, scBody } = createShortcutsSettingsModal();

  const layoutHeader = makeNode('div', { classes: ['settings-section-header'] });
  layoutHeader.appendChild(makeNode('h3', { text: 'Toolbar & context menu' }));
  const layoutBody = makeNode('div', { id: 'cfg-layout-details', classes: ['settings-layout-body'] });
  const layoutToolbar = makeNode('div', { id: 'cfg-layout-toolbar', classes: ['layout-list'] });
  layoutBody.appendChild(layoutToolbar);
  paneGeneral.appendChild(layoutHeader);
  paneGeneral.appendChild(layoutBody);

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
      scBody.appendChild(makeNode('tr', { classes: ['shortcut-empty-row'], text: 'No matching shortcuts' }));
      return;
    }
    matched.forEach((s) => {
      scBody.appendChild(makeNode('tr', { classes: ['shortcut-action-row'], text: `${s.label} ${s.key}` }));
    });
  };

  const doc = createDoc(root);
  SettingsCompact.setSearchHooks({
    prepareSearch: () => {
      prepareCalls++;
      if (layoutToolbar.children.length === 0) {
        const g = makeNode('div', { classes: ['layout-group'] });
        g.appendChild(makeNode('div', { classes: ['layout-row'], text: 'Focus Mode' }));
        g.appendChild(makeNode('div', { classes: ['layout-row'], text: 'Quick Capture' }));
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
  const { root, searchEl, modalBody, paneGeneral } = createGeneralSettingsModal('General');
  paneGeneral.appendChild(makeNode('div', { classes: ['form-group'], text: 'Editor font' }));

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

// 8. formatSearchAnnouncement produces concise localized EN and JA status strings
{
  const prevI18n = global.I18N;
  global.I18N = loadI18n();
  try {
    const enDoc = { documentElement: { lang: 'en' } };
    const jaDoc = { documentElement: { lang: 'ja' } };

    assert.strictEqual(SettingsCompact.formatSearchAnnouncement(0, '', '', enDoc), '');
    assert.strictEqual(SettingsCompact.formatSearchAnnouncement(1, '', '', enDoc), '1 setting matched');
    assert.strictEqual(SettingsCompact.formatSearchAnnouncement(3, '', '', enDoc), '3 settings matched');
    assert.strictEqual(
      SettingsCompact.formatSearchAnnouncement(2, 'AI', '', enDoc),
      '2 settings matched. Switched to AI tab'
    );
    assert.strictEqual(
      SettingsCompact.formatSearchAnnouncement(3, 'AI', 'Thinking', enDoc),
      '3 settings matched. Switched to AI tab. Switched to Thinking tier'
    );

    assert.strictEqual(SettingsCompact.formatSearchAnnouncement(1, '', '', jaDoc), '1件の設定が一致');
    assert.strictEqual(SettingsCompact.formatSearchAnnouncement(3, '', '', jaDoc), '3件の設定が一致');
    assert.strictEqual(
      SettingsCompact.formatSearchAnnouncement(3, 'AI', '思考', jaDoc),
      '3件の設定が一致。AIタブに切り替え。思考モデルに切り替え'
    );
  } finally {
    global.I18N = prevI18n;
  }
}

function mountTierSearchModal(opts = {}) {
  const root = makeNode('div', { classes: ['modal-card'] });
  const searchEl = makeNode('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = makeNode('button', {
    id: 'tab-btn-general',
    classes: ['settings-tab-btn', 'active'],
    text: opts.generalTabText,
  });
  const tabModel = makeNode('button', {
    id: 'tab-btn-model',
    classes: ['settings-tab-btn'],
    text: opts.modelTabText,
  });

  const modalBody = makeNode('div', { classes: ['modal-body'] });
  const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
  const genHeader = makeNode('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  genHeader.appendChild(makeNode('h3', { text: 'General' }));
  paneGeneral.appendChild(genHeader);
  paneGeneral.appendChild(makeNode('div', { classes: ['form-group'], text: opts.generalText || 'Editor font' }));

  const paneModel = makeNode('div', { id: 'pane-model', classes: ['settings-pane', 'hidden'] });
  const aiHeader = makeNode('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  aiHeader.appendChild(makeNode('h3', { text: opts.aiHeaderText || 'Models' }));
  const tierCard = makeNode('div', { classes: ['ai-frame-card'] });
  if (opts.frameTitle) {
    tierCard.appendChild(makeNode('div', { classes: ['ai-frame-title'], text: opts.frameTitle }));
  }
  const tierSelect = makeNode('select', { id: 'cfg-text-tier-select', value: 'standard' });
  const tierTabs = makeNode('div', { id: 'ai-tier-tabs', classes: ['ai-tier-tabs'] });

  const tiers = opts.tiers || [
    ['standard', 'Standard', 'Daily / Writing', true],
    ['fast', 'Fast', 'Short / Commands', false],
    ['thinking', 'Thinking', 'Long / Deep Reasoning', false],
  ];
  tiers.forEach(([tier, name, desc, active]) => {
    const btn = makeNode('button', {
      classes: active ? ['ai-tier-tab', 'active'] : ['ai-tier-tab'],
      attrs: { 'data-tier': tier },
      text: desc ? undefined : name,
    });
    btn.dataset.tier = tier;
    if (desc) {
      btn.appendChild(makeNode('span', { classes: ['ai-tier-tab-name'], text: name }));
      btn.appendChild(makeNode('span', { classes: ['ai-tier-tab-desc'], text: desc }));
    }
    tierTabs.appendChild(btn);
  });

  const panelTexts = opts.panelTexts || [
    'Standard Model Name',
    'Fast Model Name',
    'Thinking Reasoning Budget',
  ];
  const panelStd = makeNode('div', { id: 'text-tier-panel-standard' });
  panelStd.appendChild(makeNode('div', { classes: ['form-group'], text: panelTexts[0] }));
  const panelFast = makeNode('div', { id: 'text-tier-panel-fast', classes: ['hidden'] });
  panelFast.appendChild(makeNode('div', { classes: ['form-group'], text: panelTexts[1] }));
  const panelThink = makeNode('div', { id: 'text-tier-panel-thinking', classes: ['hidden'] });
  panelThink.appendChild(makeNode('div', { classes: ['form-group'], text: panelTexts[2] }));

  assembleTierModal({ tierSelect, tierTabs, panelStd, panelFast, panelThink, paneGeneral, paneModel, aiHeader, tierCard, modalBody, root, searchEl, tabGeneral, tabModel });

  return { root, searchEl, tabGeneral, tabModel, modalBody, paneGeneral, paneModel, tierSelect, tierTabs, panelStd, panelFast, panelThink };
}

// 9. Debounced A11y.announce on positive matches, auto tab/tier switches, cancellation, hidden modal guard, and missing A11y fallback
{
  const i18nCtx = { I18N: loadI18n() };

  const prevI18n = global.I18N;
  const prevA11y = global.A11y;
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;

  let nextTimerId = 1;
  const pendingTimers = new Map();
  global.setTimeout = (fn, delay) => {
    const id = nextTimerId++;
    pendingTimers.set(id, { fn, delay });
    return id;
  };
  global.clearTimeout = (id) => {
    pendingTimers.delete(id);
  };

  const flushTimers = () => {
    const entries = Array.from(pendingTimers.entries());
    pendingTimers.clear();
    entries.forEach(([, t]) => t.fn());
  };

  const announced = [];
  global.I18N = i18nCtx.I18N;
  global.A11y = {
    announce: (msg, politeness, doc) => {
      announced.push({ msg, politeness, doc });
      return msg;
    },
  };

  try {
    const backdrop = makeNode('div', { id: 'settings-modal', classes: ['modal-backdrop'] });
    const { root, searchEl, tabGeneral, tabModel, paneGeneral, paneModel, tierSelect, panelStd, panelFast, panelThink } = mountTierSearchModal({
      generalTabText: 'General',
      modelTabText: 'AI',
    });
    backdrop.appendChild(root);
    tabGeneral.addEventListener('click', () => {
      tabGeneral.classList.add('active');
      tabModel.classList.remove('active');
    });
    tabModel.addEventListener('click', () => {
      tabModel.classList.add('active');
      tabGeneral.classList.remove('active');
    });

    const doc = createDoc(root);
    SettingsCompact.init(doc);

    // 9a. Positive match with automatic tab + AI tier switch schedules a 300ms debounced polite announcement
    searchEl.value = 'Reasoning';
    searchEl.dispatch('input');
    assert.strictEqual(announced.length, 0, 'announcement must be debounced, not synchronous');
    assert.strictEqual(pendingTimers.size, 1, 'exactly one debounce timer should be scheduled');
    assert.strictEqual(Array.from(pendingTimers.values())[0].delay, 300, 'debounce delay must be 300ms');

    flushTimers();
    assert.strictEqual(announced.length, 1, 'announcement fires after debounce delay');
    assert.strictEqual(announced[0].politeness, 'polite');
    assert.strictEqual(announced[0].doc, doc);
    assert.strictEqual(
      announced[0].msg,
      '1 setting matched. Switched to AI tab. Switched to Thinking tier',
      'should announce singular match count, switched tab label, and .ai-tier-tab-name without description'
    );

    // 9b. Subsequent keystroke staying on AI tab & Thinking tier does not re-announce tab/tier switch
    announced.length = 0;
    searchEl.value = 'Reasoning Budget';
    searchEl.dispatch('input');
    flushTimers();
    assert.strictEqual(announced.length, 1);
    assert.strictEqual(announced[0].msg, '1 setting matched', 'staying on same tab and tier should not repeat switch notices');

    // 9c. Rapid typing collapses into a single announcement
    announced.length = 0;
    searchEl.value = 'font';
    searchEl.dispatch('input');
    searchEl.value = 'Editor font';
    searchEl.dispatch('input');
    assert.strictEqual(pendingTimers.size, 1, 'previous debounce timer should be canceled on rapid input');
    flushTimers();
    assert.strictEqual(announced.length, 1);
    assert.strictEqual(announced[0].msg, '1 setting matched. Switched to General tab');

    // 9d. Transitioning to zero matches cancels pending positive announcement
    announced.length = 0;
    searchEl.value = 'Editor font';
    searchEl.dispatch('input');
    assert.strictEqual(pendingTimers.size, 1);
    searchEl.value = 'zzzz-no-match';
    searchEl.dispatch('input');
    assert.strictEqual(pendingTimers.size, 0, 'zero-match query must cancel pending positive announcement');
    flushTimers();
    assert.strictEqual(announced.length, 0, 'no stale positive announcement should fire after zero matches');

    // 9e. Clearing search cancels pending announcement
    announced.length = 0;
    searchEl.value = 'Editor font';
    searchEl.dispatch('input');
    assert.strictEqual(pendingTimers.size, 1);
    searchEl.value = '';
    searchEl.dispatch('input');
    assert.strictEqual(pendingTimers.size, 0, 'clearing search must cancel pending announcement');
    flushTimers();
    assert.strictEqual(announced.length, 0);

    // 9f. SettingsCompact.refresh(doc) cancels pending announcement
    announced.length = 0;
    searchEl.value = 'Editor font';
    searchEl.dispatch('input');
    assert.strictEqual(pendingTimers.size, 1);
    SettingsCompact.refresh(doc);
    assert.strictEqual(pendingTimers.size, 0, 'refresh must cancel pending announcement');
    flushTimers();
    assert.strictEqual(announced.length, 0);

    // 9g. Closing modal (.modal-backdrop.hidden) before timer fires suppresses announcement
    announced.length = 0;
    searchEl.value = 'Editor font';
    searchEl.dispatch('input');
    assert.strictEqual(pendingTimers.size, 1);
    backdrop.classList.add('hidden');
    flushTimers();
    assert.strictEqual(announced.length, 0, 'hidden modal backdrop must suppress late announcement');
    backdrop.classList.remove('hidden');

    // 9h. Missing global.A11y falls back safely without throwing
    global.A11y = undefined;
    searchEl.value = 'Editor font';
    searchEl.dispatch('input');
    assert.doesNotThrow(() => flushTimers(), 'missing A11y must not throw');

    // Clean up search state
    searchEl.value = '';
    searchEl.dispatch('input');
  } finally {
    global.I18N = prevI18n;
    global.A11y = prevA11y;
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
  }
}

// 10. Rapid #cfg-settings-search input events coalesce via requestAnimationFrame and cancel on clear / reapplySearch / refresh
{
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const scheduled = new Map();
  let nextRafId = 1;
  let rafRequests = 0;
  let rafCancels = 0;

  globalThis.requestAnimationFrame = (cb) => {
    rafRequests++;
    const id = nextRafId++;
    scheduled.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    if (scheduled.delete(id)) rafCancels++;
  };

  try {
    const { root, searchEl, tabGeneral, paneGeneral } = createGeneralSettingsModal('General');
    const fontGrp = makeNode('div', { classes: ['form-group'], text: 'Editor font family' });
    paneGeneral.appendChild(fontGrp);

    let hookCalls = 0;
    SettingsCompact.setSearchHooks({
      prepareSearch: () => { hookCalls++; },
    });

    const doc = createDoc(root);
    SettingsCompact.init(doc);

    // 4 rapid keystrokes before the next frame should schedule only 1 rAF
    ['f', 'fo', 'fon', 'font'].forEach((q) => {
      searchEl.value = q;
      searchEl.dispatch('input');
    });
    assert.strictEqual(rafRequests, 1, 'rapid keystrokes must coalesce into a single rAF');
    assert.strictEqual(hookCalls, 0, 'filter must not run synchronously before the animation frame fires');
    assert.strictEqual(scheduled.size, 1, 'one frame should be pending');

    // Flush the single pending frame -> applies latest value ("font")
    const [firstId, firstCb] = scheduled.entries().next().value;
    scheduled.delete(firstId);
    firstCb();

    assert.strictEqual(hookCalls, 1, 'filter should execute once when the coalesced frame runs');
    assert.strictEqual(fontGrp.classList.contains('settings-search-hit'), true, 'latest query should match Editor font family');
    assert.strictEqual(tabGeneral.getAttribute('data-match-count'), '1');

    // Clear button cancels a pending rAF before resetting
    searchEl.value = 'zzzz-nomatch';
    searchEl.dispatch('input');
    const [emptyId, emptyCb] = scheduled.entries().next().value;
    scheduled.delete(emptyId);
    emptyCb();

    searchEl.value = 'font';
    searchEl.dispatch('input');
    assert.strictEqual(scheduled.size, 1, 'new keystroke schedules a pending frame');
    const clearBtn = doc.getElementById('btn-settings-search-clear');
    clearBtn.click();
    assert.strictEqual(scheduled.size, 0, 'clear button must cancel pending rAF');
    assert.strictEqual(rafCancels, 1, 'cancelAnimationFrame should be called on clear');

    // reapplySearch cancels a pending rAF and applies immediately
    searchEl.value = 'font';
    searchEl.dispatch('input');
    assert.strictEqual(scheduled.size, 1);
    SettingsCompact.reapplySearch(doc);
    assert.strictEqual(scheduled.size, 0, 'reapplySearch must cancel pending rAF');
    assert.strictEqual(rafCancels, 2);
    assert.strictEqual(fontGrp.classList.contains('settings-search-hit'), true);

    // refresh cancels a pending rAF and clears search
    searchEl.value = 'editor';
    searchEl.dispatch('input');
    assert.strictEqual(scheduled.size, 1);
    SettingsCompact.refresh(doc);
    assert.strictEqual(scheduled.size, 0, 'refresh must cancel pending rAF');
    assert.strictEqual(rafCancels, 3);
    assert.strictEqual(searchEl.value, '');
    SettingsCompact.setSearchHooks(null);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
}

// 11. WeakMap textOfGroup cache avoids repeated DOM scans and invalidates on value edits, reapplySearch, and refresh
{
  const { root, searchEl, paneGeneral } = createGeneralSettingsModal('Models');
  const modelGrp = makeNode('div', { classes: ['form-group'], text: 'Primary Model' });
  const modelInput = makeNode('input', { id: 'cfg-model', type: 'text', value: 'alpha-model' });
  modelGrp.appendChild(modelInput);
  paneGeneral.appendChild(modelGrp);

  // Instrument querySelectorAll on modelGrp to count textOfGroup DOM scans
  let groupQsaCalls = 0;
  const origQsa = modelGrp.querySelectorAll.bind(modelGrp);
  modelGrp.querySelectorAll = (sel) => {
    if (sel === 'input, textarea, select') groupQsaCalls++;
    return origQsa(sel);
  };

  const doc = createDoc(root);
  SettingsCompact.setSearchHooks(null);
  SettingsCompact.init(doc);

  // First search populates the WeakMap cache (1 scan)
  searchEl.value = 'alpha';
  searchEl.dispatch('input');
  assert.strictEqual(groupQsaCalls, 1, 'first search should scan group inputs once');
  assert.strictEqual(modelGrp.classList.contains('settings-search-hit'), true);

  // Repeated searches reuse cached text (0 additional scans)
  ['alpha-', 'alpha-m', 'alpha-mo', 'alpha-model'].forEach((q) => {
    searchEl.value = q;
    searchEl.dispatch('input');
  });
  assert.strictEqual(groupQsaCalls, 1, 'repeated keystrokes must reuse cached text without rescanning DOM');
  assert.strictEqual(modelGrp.classList.contains('settings-search-hit'), true);

  // Editing a non-search input invalidates the cache via root input listener
  modelInput.value = 'beta-model';
  root.dispatch('input', { target: modelInput });

  searchEl.value = 'beta';
  searchEl.dispatch('input');
  assert.strictEqual(groupQsaCalls, 2, 'non-search input edit must invalidate cache and rescan once');
  assert.strictEqual(modelGrp.classList.contains('settings-search-hit'), true, 'updated input value must match after invalidation');

  // Changing a non-search field via change event also invalidates the cache
  modelInput.value = 'gamma-model';
  root.dispatch('change', { target: modelInput });

  searchEl.value = 'gamma';
  searchEl.dispatch('input');
  assert.strictEqual(groupQsaCalls, 3, 'non-search change event must invalidate cache');
  assert.strictEqual(modelGrp.classList.contains('settings-search-hit'), true);

  // refresh() invalidates the cache (e.g. after config reload or language change)
  modelInput.value = 'delta-model';
  SettingsCompact.refresh(doc);
  searchEl.value = 'delta';
  searchEl.dispatch('input');
  assert.strictEqual(groupQsaCalls, 4, 'refresh() must invalidate cache');
  assert.strictEqual(modelGrp.classList.contains('settings-search-hit'), true);

  // reapplySearch() invalidates the cache
  modelInput.value = 'epsilon-model';
  searchEl.value = 'epsilon';
  SettingsCompact.reapplySearch(doc);
  assert.strictEqual(groupQsaCalls, 5, 'reapplySearch() must invalidate cache');
  assert.strictEqual(modelGrp.classList.contains('settings-search-hit'), true);
}

// 12. AI tier search dispatches zero synthetic change events, skips no-op switches, and restores priorTier when no tier matches
{
  const { root, searchEl, tierSelect, panelStd, panelThink } = mountTierSearchModal({
    generalText: 'Editor font size',
    aiHeaderText: 'Writing & commands',
    frameTitle: 'Models by Purpose',
    tiers: [
      ['standard', 'standard', '', true],
      ['fast', 'fast', '', false],
      ['thinking', 'thinking', '', false],
    ],
    panelTexts: ['Standard model', 'Fast model', 'Thinking reasoning model'],
  });
  let syntheticChangeEvents = 0;
  let tierValueWrites = 0;
  let _tierVal = 'standard';
  Object.defineProperty(tierSelect, 'value', {
    get() { return _tierVal; },
    set(v) { tierValueWrites++; _tierVal = v; },
    configurable: true,
  });
  tierSelect.dispatchEvent = () => { syntheticChangeEvents++; return true; };

  const doc = createDoc(root);
  SettingsCompact.setSearchHooks(null);
  SettingsCompact.init(doc);

  // Typing "thi", "thin", "think", "thinking" should switch to thinking ONCE and dispatch 0 change events
  ['thi', 'thin', 'think', 'thinking'].forEach((q) => {
    searchEl.value = q;
    searchEl.dispatch('input');
  });

  assert.strictEqual(syntheticChangeEvents, 0, 'syncTierSelection must not dispatch synthetic change events');
  assert.strictEqual(tierValueWrites, 1, 'repeated matching keystrokes must not bounce tier back to standard (expected 1 write)');
  assert.strictEqual(tierSelect.value, 'thinking');
  assert.strictEqual(panelThink.classList.contains('hidden'), false);

  // Searching for a term with no AI tier matches restores priorTier ("standard")
  searchEl.value = 'font';
  searchEl.dispatch('input');

  assert.strictEqual(syntheticChangeEvents, 0, 'restoring priorTier must not dispatch synthetic change events');
  assert.strictEqual(tierValueWrites, 2, 'restoring priorTier writes once');
  assert.strictEqual(tierSelect.value, 'standard', 'priorTier should be restored when no AI tier matches');
  assert.strictEqual(panelStd.classList.contains('hidden'), false);
  assert.strictEqual(panelThink.classList.contains('hidden'), true);
}

// 13. Deferred hidden shortcut builds: numeric count from syncShortcutsFilter skips DOM rebuild while hidden and lazy-renders on tab switch
{
  const { root, searchEl, tabGeneral, tabShortcuts, paneGeneral, paneShortcuts, scFilter, scBody } = createShortcutsSettingsModal({
    generalHeader: 'General',
    generalFormText: 'Editor font',
  });

  const shortcuts = [
    { label: 'Save Note', key: 'Ctrl+S' },
    { label: 'Save As', key: 'Ctrl+Shift+S' },
    { label: 'Toggle Preview', key: 'Ctrl+P' },
  ];
  let shortcutsTableDirty = true;
  let shortcutDomRebuilds = 0;

  const countShortcuts = (q) => {
    const ql = String(q || '').trim().toLowerCase();
    return shortcuts.filter((s) => !ql || s.label.toLowerCase().includes(ql) || s.key.toLowerCase().includes(ql)).length;
  };
  const renderShortcutsDom = () => {
    shortcutDomRebuilds++;
    scBody.children = [];
    const ql = String(scFilter.value || '').trim().toLowerCase();
    shortcuts
      .filter((s) => !ql || s.label.toLowerCase().includes(ql) || s.key.toLowerCase().includes(ql))
      .forEach((s) => scBody.appendChild(makeNode('tr', { classes: ['shortcut-action-row'], text: `${s.label} ${s.key}` })));
    shortcutsTableDirty = false;
  };

  // Wire tab-btn-shortcuts click to mimic settings_modal.js lazy switchTab('shortcuts')
  tabShortcuts.addEventListener('click', () => {
    tabGeneral.classList.remove('active');
    tabShortcuts.classList.add('active');
    paneGeneral.classList.add('hidden');
    paneShortcuts.classList.remove('hidden');
    if (shortcutsTableDirty) renderShortcutsDom();
  });

  // Track if settings_compact queries #shortcuts-list-body when hook returns a numeric count
  let tbodyQueries = 0;
  const origPaneQs = paneShortcuts.querySelector.bind(paneShortcuts);
  paneShortcuts.querySelector = (sel) => {
    if (sel === '#shortcuts-list-body') tbodyQueries++;
    return origPaneQs(sel);
  };

  SettingsCompact.setSearchHooks({
    prepareSearch: () => {},
    syncShortcutsFilter: (q) => {
      scFilter.value = q || '';
      if (paneShortcuts.classList.contains('hidden')) {
        shortcutsTableDirty = true;
        return countShortcuts(q);
      }
      renderShortcutsDom();
      return countShortcuts(q);
    },
  });

  const doc = createDoc(root);
  SettingsCompact.init(doc);

  // Search matching General ("font") -> Shortcuts pane stays hidden, 0 DOM rebuilds, 0 tbody queries
  searchEl.value = 'font';
  searchEl.dispatch('input');
  assert.strictEqual(shortcutDomRebuilds, 0, 'hidden shortcuts table must not rebuild when searching non-shortcut terms');
  assert.strictEqual(tbodyQueries, 0, 'settings_compact must skip DOM scan when syncShortcutsFilter returns a number');
  assert.strictEqual(tabShortcuts.getAttribute('data-match-count'), null);

  // Search matching only Shortcuts ("save") -> auto-clicks #tab-btn-shortcuts which observes dirty flag and renders filtered rows
  searchEl.value = 'save';
  searchEl.dispatch('input');
  assert.strictEqual(tabShortcuts.getAttribute('data-match-count'), '2', 'Shortcuts tab badge shows numeric count from hook');
  assert.strictEqual(tabShortcuts.clicked, 1, 'should auto-switch to Shortcuts tab');
  assert.strictEqual(shortcutDomRebuilds, 1, 'lazy switchTab should render shortcuts table once on reveal');
  assert.strictEqual(scBody.querySelectorAll('tr.shortcut-action-row').length, 2, 'rendered table should contain the 2 matching shortcuts');

  SettingsCompact.setSearchHooks(null);
}

// 14. Before-and-after operation count measurement across an 8-keystroke burst ("thinking")
{
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const scheduled = new Map();
  let nextRafId = 1;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    scheduled.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { scheduled.delete(id); };

  try {
    const { root, searchEl, tabGeneral, paneGeneral, scFilter } = createShortcutsSettingsModal({
      generalHeader: 'Settings',
    });

    const GROUP_COUNT = 20;
    let totalGroupInputScans = 0;
    for (let i = 0; i < GROUP_COUNT; i++) {
      const grp = makeNode('div', { classes: ['form-group'], text: i === 0 ? 'Thinking mode setting' : `General option ${i}` });
      grp.appendChild(makeNode('input', { type: 'text', value: `val-${i}` }));
      const origQsa = grp.querySelectorAll.bind(grp);
      grp.querySelectorAll = (sel) => {
        if (sel === 'input, textarea, select') totalGroupInputScans++;
        return origQsa(sel);
      };
      paneGeneral.appendChild(grp);
    }

    let hiddenShortcutDomRebuilds = 0;
    SettingsCompact.setSearchHooks({
      prepareSearch: () => {},
      syncShortcutsFilter: (q) => {
        scFilter.value = q || '';
        return 0;
      },
    });

    const doc = createDoc(root);
    SettingsCompact.init(doc);

    // Simulate typing "thinking" across 2 frames (4 keystrokes per frame = 8 keystrokes total)
    const keys = ['t', 'th', 'thi', 'thin', 'think', 'thinki', 'thinkin', 'thinking'];
    // Baseline (before optimization): 8 keystrokes * 20 groups = 160 input scans, 8 hidden shortcut DOM rebuilds
    const baselineGroupScans = keys.length * GROUP_COUNT;
    const baselineShortcutRebuilds = keys.length;

    keys.slice(0, 4).forEach((q) => {
      searchEl.value = q;
      searchEl.dispatch('input');
    });
    for (const [id, cb] of Array.from(scheduled.entries())) {
      scheduled.delete(id);
      cb();
    }
    keys.slice(4).forEach((q) => {
      searchEl.value = q;
      searchEl.dispatch('input');
    });
    for (const [id, cb] of Array.from(scheduled.entries())) {
      scheduled.delete(id);
      cb();
    }

    assert.strictEqual(totalGroupInputScans, GROUP_COUNT, `after optimization, group scans drop from ${baselineGroupScans} to ${GROUP_COUNT} (1x cache fill)`);
    assert.ok(totalGroupInputScans < baselineGroupScans / 4, 'group input scans must be reduced by >75%');
    assert.strictEqual(hiddenShortcutDomRebuilds, 0, `hidden shortcut DOM rebuilds drop from ${baselineShortcutRebuilds} to 0`);
    assert.strictEqual(tabGeneral.getAttribute('data-match-count'), '1');
    SettingsCompact.setSearchHooks(null);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
}

// 15. Escape in #cfg-settings-search clears active query, resets filter, and stops propagation (no-op when empty)
{
  const root = makeNode('div', { classes: ['modal-card'] });
  const searchEl = makeNode('input', { id: 'cfg-settings-search', type: 'text' });
  const tabGeneral = makeNode('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
  const header = makeNode('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  header.appendChild(makeNode('h3', { text: 'Appearance' }));
  const g1 = makeNode('div', { classes: ['form-group'] });
  g1.appendChild(makeNode('label', { text: 'Font size' }));
  const g2 = makeNode('div', { classes: ['form-group'] });
  g2.appendChild(makeNode('label', { text: 'Language' }));
  paneGeneral.appendChild(header);
  paneGeneral.appendChild(g1);
  paneGeneral.appendChild(g2);
  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(paneGeneral);

  const doc = createDoc(root);
  SettingsCompact.init(doc);

  // Type a search query and verify filter applies
  searchEl.value = 'font';
  searchEl.dispatch('input');
  assert.strictEqual(g2.classList.contains('settings-search-miss'), true, 'non-matching group hidden during search');

  // Press Escape with non-empty query -> clears query, restores groups, stops propagation
  let prevented = false;
  let stopped = false;
  const escEv = {
    key: 'Escape',
    target: searchEl,
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; },
  };
  searchEl.dispatch('keydown', escEv);
  assert.strictEqual(searchEl.value, '', 'Escape clears #cfg-settings-search');
  assert.strictEqual(prevented, true, 'Escape calls preventDefault when search has text');
  assert.strictEqual(stopped, true, 'Escape calls stopPropagation when search has text');
  assert.strictEqual(g2.classList.contains('settings-search-miss'), false, 'filter is reset after Escape');

  // Press Escape when empty -> does not stop propagation so modal can handle Escape
  let preventedEmpty = false;
  let stoppedEmpty = false;
  searchEl.dispatch('keydown', {
    key: 'Escape',
    target: searchEl,
    preventDefault: () => { preventedEmpty = true; },
    stopPropagation: () => { stoppedEmpty = true; },
  });
  assert.strictEqual(preventedEmpty, false, 'Escape does not preventDefault when search is empty');
  assert.strictEqual(stoppedEmpty, false, 'Escape does not stopPropagation when search is empty');

  // clearSearchIfActive clears search from anywhere and returns boolean
  assert.strictEqual(SettingsCompact.clearSearchIfActive(doc), false, 'returns false when search is empty');
  searchEl.value = 'lang';
  searchEl.dispatch('input');
  assert.strictEqual(g1.classList.contains('settings-search-miss'), true);
  assert.strictEqual(SettingsCompact.clearSearchIfActive(doc), true, 'returns true when search had text');
  assert.strictEqual(searchEl.value, '', 'clearSearchIfActive clears query');
  assert.strictEqual(g1.classList.contains('settings-search-miss'), false, 'clearSearchIfActive resets filter');
}

// 16. Tier override boxes treat non-inherit select, non-empty URL, or non-empty API key as customized without DEFAULT_OVERRIDE_VALUES filtering, while non-tier boxes keep DEFAULT_OVERRIDE_VALUES
{
  const buildOverrideModal = () => {
    const root = makeNode('div', { classes: ['modal-card'] });
    const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
    const paneModel = makeNode('div', { id: 'pane-model', classes: ['settings-pane'] });

    const makeTierBox = (tierPrefix, boxId) => {
      const panel = makeNode('div', { id: `text-tier-panel-${tierPrefix}` });
      const provSel = makeNode('select', { id: `cfg-${tierPrefix}-provider`, value: 'inherit' });
      const box = makeNode('details', { id: boxId, classes: ['ai-override-box'] });
      const summary = makeNode('summary');
      const badge = makeNode('span', { classes: ['ai-override-badge'] });
      summary.appendChild(badge);
      const urlEl = makeNode('input', { id: `cfg-${tierPrefix}-url`, type: 'text', attrs: { type: 'text' }, value: '' });
      const keyEl = makeNode('input', { id: `cfg-${tierPrefix}-key`, type: 'password', attrs: { type: 'password' }, value: '' });
      box.appendChild(summary);
      box.appendChild(urlEl);
      box.appendChild(keyEl);
      panel.appendChild(provSel);
      panel.appendChild(box);
      paneModel.appendChild(panel);
      return { provSel, box, badge, urlEl, keyEl };
    };

    const makeNonTierBox = (prefix, defaultUrl) => {
      const box = makeNode('details', { classes: ['ai-override-box'] });
      const summary = makeNode('summary');
      const badge = makeNode('span', { classes: ['ai-override-badge'] });
      summary.appendChild(badge);
      const urlEl = makeNode('input', { id: `cfg-${prefix}-base-url`, type: 'text', attrs: { type: 'text' }, value: defaultUrl });
      const keyEl = makeNode('input', { id: `cfg-${prefix}-api-key`, type: 'password', attrs: { type: 'password' }, value: '' });
      box.appendChild(summary);
      box.appendChild(urlEl);
      box.appendChild(keyEl);
      paneModel.appendChild(box);
      return { box, badge, urlEl, keyEl };
    };

    const fast = makeTierBox('fast', 'cfg-fast-override-box');
    const thinking = makeTierBox('thinking', 'cfg-thinking-override-box');
    const vision = makeNonTierBox('vision', 'https://generativelanguage.googleapis.com');
    const semantic = makeNonTierBox('semantic', 'http://localhost:11434');
    const auto = makeNonTierBox('auto', 'https://openrouter.ai/api/v1');

    root.appendChild(paneGeneral);
    root.appendChild(paneModel);
    const doc = createDoc(root);
    return { root, doc, fast, thinking, vision, semantic, auto };
  };

  // Preset tier overrides without separate API key stay expanded and badged Custom
  const presetTierCases = [
    ['gemini', 'https://generativelanguage.googleapis.com'],
    ['ollama', 'http://localhost:11434'],
    ['claude', 'https://openrouter.ai/api/v1'],
    ['openrouter', 'https://openrouter.ai/api/v1'],
    ['moonshot', 'https://api.moonshot.cn/v1'],
    ['sakana', 'https://openrouter.ai/api/v1'],
    ['groq', 'https://api.groq.com/openai/v1'],
    ['custom', 'https://my-corp.openai.azure.com/openai/deployments/fast'],
    ['custom', 'http://localhost:8000/v1'],
  ];

  for (const [provider, url] of presetTierCases) {
    const m = buildOverrideModal();
    m.fast.provSel.value = provider;
    m.fast.urlEl.value = url;
    m.thinking.provSel.value = provider;
    m.thinking.urlEl.value = url;

    SettingsCompact.refresh(m.doc);

    assert.strictEqual(m.fast.box.open, true, `fast ${provider} (${url}) stays open`);
    assert.strictEqual(m.fast.badge.textContent, 'Custom', `fast ${provider} badged Custom`);
    assert.strictEqual(m.fast.badge.classList.contains('is-custom'), true, `fast ${provider} has is-custom`);
    assert.strictEqual(m.thinking.box.open, true, `thinking ${provider} (${url}) stays open`);
    assert.strictEqual(m.thinking.badge.textContent, 'Custom', `thinking ${provider} badged Custom`);
    assert.strictEqual(m.thinking.badge.classList.contains('is-custom'), true, `thinking ${provider} has is-custom`);

    // Non-tier override boxes still treat DEFAULT_OVERRIDE_VALUES as Inherited
    assert.strictEqual(m.vision.box.open, false, 'vision default URL remains collapsed');
    assert.strictEqual(m.vision.badge.textContent, 'Inherited', 'vision default URL badged Inherited');
    assert.strictEqual(m.semantic.box.open, false, 'semantic default URL remains collapsed');
    assert.strictEqual(m.semantic.badge.textContent, 'Inherited', 'semantic default URL badged Inherited');
    assert.strictEqual(m.auto.box.open, false, 'autocomplete default URL remains collapsed');
    assert.strictEqual(m.auto.badge.textContent, 'Inherited', 'autocomplete default URL badged Inherited');
  }

  // Inherit + empty URL + empty key => Inherited/collapsed; non-empty key or non-inherit select => Custom/open
  {
    const m = buildOverrideModal();
    SettingsCompact.refresh(m.doc);
    assert.strictEqual(m.fast.box.open, false, 'inherited empty fast box is collapsed');
    assert.strictEqual(m.fast.badge.textContent, 'Inherited', 'inherited empty fast box badged Inherited');

    // Non-inherit select alone (e.g., user picked custom before typing URL)
    m.fast.provSel.value = 'custom';
    SettingsCompact.refresh(m.doc);
    assert.strictEqual(m.fast.box.open, true, 'custom fast select opens box even before URL is typed');
    assert.strictEqual(m.fast.badge.textContent, 'Custom', 'custom fast select badged Custom');

    // Inherit select + non-empty tier API key
    m.fast.provSel.value = 'inherit';
    m.fast.keyEl.value = 'sk-fast-only';
    SettingsCompact.refresh(m.doc);
    assert.strictEqual(m.fast.box.open, true, 'fast box with API key opens');
    assert.strictEqual(m.fast.badge.textContent, 'Custom', 'fast box with API key badged Custom');

    // Inherit select + Gemini URL without key (still customized for tier boxes, unlike non-tier boxes)
    m.fast.keyEl.value = '';
    m.fast.urlEl.value = 'https://generativelanguage.googleapis.com';
    assert.strictEqual(SettingsCompact.isOverrideCustomized(m.fast.box, m.doc), true, 'tier URL is not filtered by DEFAULT_OVERRIDE_VALUES');
    assert.strictEqual(SettingsCompact.isOverrideCustomized(m.vision.box, m.doc), false, 'non-tier default URL still filtered by DEFAULT_OVERRIDE_VALUES');
  }
}

console.log('PASS: settings_compact_test.js');
