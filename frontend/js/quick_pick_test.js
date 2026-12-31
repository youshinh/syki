// Regression tests for Quick Pick in-place selection updates, session-scoped heading cache,
// precomputed searchText filtering, DocumentFragment batching, and edge cases in frontend/js/app.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ComboboxA11y = require('./combobox_a11y.js');
const DocOutline = require('./doc_outline.js');
const { createMockClassList } = require('../../tests/helpers/mock_dom.js');

console.log('=== quick_pick (app.js) ===');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'deferred_quick_pick.js'), 'utf8');

function extractQuickPickSlice(src) {
  const startMarker = '  // --- Quick Pick Palette & Fast Fuzzy Search (Ctrl+Shift+P / Ctrl+P) ---';
  const endMarker = '    return { openQuickPick, closeQuickPick };';
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker);
  assert.ok(start !== -1 && end > start, 'Expected Quick Pick section in frontend/js/deferred_quick_pick.js');
  return src.slice(start, end)
    .replace(/\bS\.workspaceNotes\b/g, 'workspaceNotes')
    .replace(/\bS\.recentFiles\b/g, 'recentFiles')
    .replace(/\bS\.isPreviewMode\b/g, 'isPreviewMode');
}

function makeFakeElement(tag, id = '', classes = []) {
  const attrs = {};
  const listeners = {};
  const classList = createMockClassList(classes);
  const classSet = classList._set;
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id,
    value: '',
    placeholder: '',
    textContent: '',
    style: {},
    children: [],
    scrollIntoViewCalls: 0,
    focusCalls: 0,
    selectCalls: 0,
    appendChildCalls: 0,
    ownerDocument: { documentElement: { lang: 'en' } },
    classList,
    get className() {
      return Array.from(classSet).join(' ');
    },
    set className(val) {
      classSet.clear();
      String(val || '').trim().split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
    },
    get innerHTML() {
      return this._innerHTML || '';
    },
    set innerHTML(val) {
      this._innerHTML = String(val || '');
      this.children = [];
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? String(attrs[k]) : null;
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
    },
    removeAttribute(k) {
      delete attrs[k];
    },
    appendChild(child) {
      el.appendChildCalls++;
      if (child && child.__isFragment) {
        for (const c of child.children) {
          el.children.push(c);
        }
        child.children = [];
        return child;
      }
      el.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    dispatch(type, eventObj = {}) {
      const ev = Object.assign({
        type,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; }
      }, eventObj);
      for (const fn of (listeners[type] || []).slice()) {
        fn(ev);
      }
      return ev;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const parts = String(sel).split(',').map((s) => s.trim());
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          const hit = parts.some((p) => {
            if (p.startsWith('.')) return c.classList && c.classList.contains(p.slice(1));
            return c.tagName && c.tagName.toLowerCase() === p.toLowerCase();
          });
          if (hit) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    scrollIntoView() {
      el.scrollIntoViewCalls++;
    },
    focus() {
      el.focusCalls++;
    },
    select() {
      el.selectCalls++;
    }
  };
  return el;
}

function createHarness(opts = {}) {
  const modal = makeFakeElement('div', 'quick-pick-modal', ['modal-backdrop', 'hidden']);
  const badge = makeFakeElement('label', '', ['inline-prompt-badge']);
  const input = makeFakeElement('input', 'quick-pick-input', ['quick-pick-input']);
  const list = makeFakeElement('div', 'quick-pick-list', ['quick-pick-list']);
  const statusEl = makeFakeElement('div', 'quick-pick-status');
  const editorEl = makeFakeElement('textarea', 'editor');
  modal.appendChild(badge);
  modal.appendChild(input);
  modal.appendChild(list);
  modal.appendChild(statusEl);

  let outlineContent = opts.initialContent !== undefined
    ? opts.initialContent
    : '# Alpha\nIntro\n## Beta\nBody\n### Gamma\nEnd\n';
  let parseCalls = 0;
  let ensureOutlineCalls = 0;
  let resolveOutlineLoad = null;
  const jumpedHeadings = [];
  const ranCommands = [];

  const wrappedDocOutline = {
    parseHeadings(src) {
      parseCalls++;
      return DocOutline.parseHeadings(src);
    },
    filterHeadings(headings, query) {
      return DocOutline.filterHeadings(headings, query);
    }
  };

  let fragmentCreates = 0;
  const document = {
    documentElement: { lang: 'en' },
    getElementById(id) {
      if (id === 'quick-pick-modal') return modal;
      if (id === 'quick-pick-input') return input;
      if (id === 'quick-pick-list') return list;
      if (id === 'quick-pick-status') return statusEl;
      return null;
    },
    createElement(tag) {
      return makeFakeElement(tag);
    },
    createDocumentFragment() {
      fragmentCreates++;
      return {
        __isFragment: true,
        children: [],
        appendChild(c) { this.children.push(c); return c; }
      };
    }
  };

  const windowObj = {
    ComboboxA11y,
    DocOutline: opts.deferOutline ? null : wrappedDocOutline,
    backend: null
  };

  const noop = () => {};
  const ctx = {
    window: windowObj,
    document,
    isMac: false,
    isPreviewMode: false,
    editorEl,
    recentFiles: opts.recentFiles || [],
    workspaceNotes: opts.workspaceNotes || [
      { path: '/notes/alpha.md', relPath: 'notes/alpha.md', title: 'Alpha Note', snippet: 'First workspace note' },
      { path: '/notes/beta.md', relPath: 'notes/beta.md', title: 'Beta Note', snippet: 'Second workspace note' }
    ],
    getQuickPickModal: () => modal,
    getQuickPickInput: () => input,
    getQuickPickList: () => list,
    getActiveEditor: () => editorEl,
    clearGhostText: noop,
    isImeComposingKey: (e) => Boolean(e && (e.isComposing || e.keyCode === 229)),
    escapeHtml: (s) => String(s || ''),
    t: (key) => key,
    formatShortcutForDisplay: (sc) => sc,
    paletteDescWithShortcut: (k) => k,
    resultBlockPaletteCommands: () => [],
    markdownFormatPaletteCommands: () => [],
    voiceInputPaletteDesc: () => 'voice',
    pathKey: (p) => String(p || '').toLowerCase(),
    createTab: () => ranCommands.push('createTab'),
    openFile: () => ranCommands.push('openFile'),
    openFolder: () => ranCommands.push('openFolder'),
    reopenClosedTab: () => ranCommands.push('reopenClosedTab'),
    openSettings: (tab) => ranCommands.push(tab ? `openSettings:${tab}` : 'openSettings'),
    openAiModelsSettings: () => ranCommands.push('openAiModelsSettings'),
    openAboutDialog: () => ranCommands.push('openAboutDialog'),
    openWelcomeNoteTab: () => ranCommands.push('openWelcomeNoteTab'),
    saveActiveFile: () => ranCommands.push('saveActiveFile'),
    openFindBar: () => ranCommands.push('openFindBar'),
    togglePreview: () => ranCommands.push('togglePreview'),
    openPreviewToSide: () => ranCommands.push('openPreviewToSide'),
    toggleAgentPane: () => ranCommands.push('toggleAgentPane'),
    openScrapsSearchModal: () => ranCommands.push('openScrapsSearchModal'),
    getTabOverflow: () => null,
    openInlinePromptBar: () => ranCommands.push('openInlinePromptBar'),
    openCommandBar: () => ranCommands.push('openCommandBar'),
    triggerVoiceToggle: () => ranCommands.push('triggerVoiceToggle'),
    openAskBarWithPreset: () => ranCommands.push('openAskBarWithPreset'),
    convertSelectionToMermaid: () => ranCommands.push('convertSelectionToMermaid'),
    generateImageFromMermaid: () => ranCommands.push('generateImageFromMermaid'),
    generateImagePromptFromMermaid: () => ranCommands.push('generateImagePromptFromMermaid'),
    renderMermaidToImage: () => ranCommands.push('renderMermaidToImage'),
    triggerAICorrection: () => ranCommands.push('triggerAICorrection'),
    executeToggleComment: () => ranCommands.push('executeToggleComment'),
    exportPlainText: () => ranCommands.push('exportPlainText'),
    copyAsRichText: () => ranCommands.push('copyAsRichText'),
    toggleZenMode: () => ranCommands.push('toggleZenMode'),
    toggleFullscreen: () => ranCommands.push('toggleFullscreen'),
    toggleSplitMode: () => ranCommands.push('toggleSplitMode'),
    openRecentFileEntry: () => ranCommands.push('openRecentFileEntry'),
    showMessage: noop,
    goErr: (e) => String(e),
    getOutlineSourceContent: () => outlineContent,
    jumpToHeading: (h) => jumpedHeadings.push(h),
    ensureModalHydrated: async (_id, _partial, bindFn) => {
      if (typeof bindFn === 'function') bindFn();
    },
    ensureFeature: (name) => {
      if (name === 'outline') {
        ensureOutlineCalls++;
        if (opts.manualOutlineResolve) {
          return new Promise((resolve) => {
            resolveOutlineLoad = () => {
              windowObj.DocOutline = wrappedDocOutline;
              resolve();
            };
          });
        }
        windowObj.DocOutline = wrappedDocOutline;
      }
      return Promise.resolve();
    }
  };

  const slice = extractQuickPickSlice(APP_SRC);
  vm.runInNewContext(
    slice + '\nthis.__api = { openQuickPick, closeQuickPick, renderQuickPickList, updateQuickPickSelection, getQuickPickFilteredItems, getState: () => ({ quickPickSelectedIndex, quickPickRenderedItems, quickPickItems, quickPickHeadingCache }) };',
    ctx
  );

  return {
    api: ctx.__api,
    modal,
    input,
    list,
    statusEl,
    editorEl,
    windowObj,
    getParseCalls: () => parseCalls,
    getEnsureOutlineCalls: () => ensureOutlineCalls,
    getFragmentCreates: () => fragmentCreates,
    getJumpedHeadings: () => jumpedHeadings,
    getRanCommands: () => ranCommands,
    setOutlineContent: (next) => { outlineContent = next; },
    resolveOutline: () => { if (resolveOutlineLoad) resolveOutlineLoad(); }
  };
}

async function run() {
  // 1. Arrow/Home/End navigation updates selection in place without rebuilding DOM nodes
  {
    const h = createHarness();
    await h.api.openQuickPick('all');

    const initialNodes = h.list.querySelectorAll('.quick-pick-item');
    assert.ok(initialNodes.length > 5, 'command palette renders multiple items');
    assert.strictEqual(h.getFragmentCreates(), 1, 'renderQuickPickList batches appends with DocumentFragment');
    assert.strictEqual(h.list.appendChildCalls, 1, 'quickPickList receives a single batched appendChild call');
    assert.strictEqual(h.input.getAttribute('aria-activedescendant'), 'quick-pick-option-0');
    assert.ok(initialNodes[0].classList.contains('active'));

    // Reset scrollIntoView counters after initial render
    initialNodes.forEach((n) => { n.scrollIntoViewCalls = 0; });

    h.input.dispatch('keydown', { key: 'ArrowDown' });
    const afterDownNodes = h.list.querySelectorAll('.quick-pick-item');
    assert.strictEqual(afterDownNodes.length, initialNodes.length);
    for (let i = 0; i < initialNodes.length; i++) {
      assert.strictEqual(afterDownNodes[i], initialNodes[i], `ArrowDown must preserve DOM node identity at index ${i}`);
    }
    assert.strictEqual(h.list.appendChildCalls, 1, 'ArrowDown must not rebuild list DOM');
    assert.strictEqual(initialNodes[0].classList.contains('active'), false);
    assert.strictEqual(initialNodes[1].classList.contains('active'), true);
    assert.strictEqual(h.input.getAttribute('aria-activedescendant'), 'quick-pick-option-1');
    assert.strictEqual(initialNodes[1].scrollIntoViewCalls, 1, 'newly active item scrolls into view');
    assert.strictEqual(initialNodes[0].scrollIntoViewCalls, 0, 'inactive item does not scroll into view');

    // End, Home, ArrowUp
    h.input.dispatch('keydown', { key: 'End' });
    const lastIdx = initialNodes.length - 1;
    assert.strictEqual(initialNodes[lastIdx].classList.contains('active'), true);
    assert.strictEqual(h.input.getAttribute('aria-activedescendant'), `quick-pick-option-${lastIdx}`);

    h.input.dispatch('keydown', { key: 'Home' });
    assert.strictEqual(initialNodes[0].classList.contains('active'), true);
    assert.strictEqual(h.input.getAttribute('aria-activedescendant'), 'quick-pick-option-0');

    h.input.dispatch('keydown', { key: 'ArrowUp' });
    assert.strictEqual(initialNodes[lastIdx].classList.contains('active'), true);
    assert.strictEqual(h.list.appendChildCalls, 1, 'ArrowUp/Home/End must never rebuild list DOM');

    // IME composing keydown is ignored
    h.input.dispatch('keydown', { key: 'ArrowDown', isComposing: true });
    assert.strictEqual(initialNodes[lastIdx].classList.contains('active'), true, 'IME composing ArrowDown is ignored');
    h.input.dispatch('keydown', { key: 'Enter', isComposing: true });
    assert.strictEqual(h.modal.classList.contains('hidden'), false, 'IME composing Enter does not execute/close');

    // Navigate to index 0 (cmd_new_tab -> createTab) and press Enter
    h.input.dispatch('keydown', { key: 'Home' });
    h.input.dispatch('keydown', { key: 'Enter' });
    assert.strictEqual(h.modal.classList.contains('hidden'), true, 'Enter closes modal');
    assert.deepStrictEqual(h.getRanCommands(), ['createTab'], 'Enter runs selected command action');
    assert.strictEqual(h.editorEl.focusCalls, 1, 'closeQuickPick restores focus to active editor');
    assert.strictEqual(h.api.getState().quickPickRenderedItems.length, 0, 'closeQuickPick clears rendered items');
    console.log('PASS: command mode arrow/Home/End preserves DOM nodes, updates ARIA/active, and Enter executes action.');
  }

  // 2. Precomputed searchText filters correctly and empty results are safe no-ops
  {
    const h = createHarness();
    await h.api.openQuickPick('all');
    const items = h.api.getState().quickPickItems;
    assert.ok(items.every((it) => typeof it.searchText === 'string'), 'every item has precomputed searchText');

    h.input.value = 'beta workspace';
    h.input.dispatch('input');
    assert.strictEqual(h.api.getState().quickPickRenderedItems.length, 0, 'non-matching substring returns empty');

    h.input.value = 'second workspace note';
    h.input.dispatch('input');
    assert.strictEqual(h.api.getState().quickPickRenderedItems.length, 1, 'matches precomputed desc text');
    assert.strictEqual(h.api.getState().quickPickRenderedItems[0].title, 'Beta Note');

    // Empty result handling
    h.input.value = 'zzz_no_match_ever';
    h.input.dispatch('input');
    assert.strictEqual(h.api.getState().quickPickRenderedItems.length, 0);
    assert.strictEqual(h.input.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(h.input.getAttribute('aria-activedescendant'), null);
    h.input.dispatch('keydown', { key: 'ArrowDown' });
    h.input.dispatch('keydown', { key: 'Enter' });
    assert.strictEqual(h.modal.classList.contains('hidden'), false, 'Enter on empty list is a safe no-op');
    console.log('PASS: precomputed searchText filtering and empty-result no-ops work.');
  }

  // 3. Heading mode caches DocOutline.parseHeadings per unchanged snapshot and invalidates on change/close
  {
    const h = createHarness();
    await h.api.openQuickPick('headings');
    assert.strictEqual(h.getParseCalls(), 1, 'opening headings parses once');

    const initialNodes = h.list.querySelectorAll('.quick-pick-item');
    assert.strictEqual(initialNodes.length, 3, 'renders all 3 headings');

    // Arrow navigation in heading mode: 0 extra parses, preserved DOM nodes
    h.input.dispatch('keydown', { key: 'ArrowDown' });
    h.input.dispatch('keydown', { key: 'ArrowDown' });
    h.input.dispatch('keydown', { key: 'ArrowUp' });
    assert.strictEqual(h.getParseCalls(), 1, 'arrow navigation in heading mode does not re-parse');
    const afterArrows = h.list.querySelectorAll('.quick-pick-item');
    assert.strictEqual(afterArrows[1], initialNodes[1], 'heading DOM nodes are preserved on arrow navigation');
    assert.strictEqual(h.input.getAttribute('aria-activedescendant'), 'quick-pick-option-1');

    // Multiple filter inputs against unchanged snapshot: still 1 parse total
    h.input.value = 'Beta';
    h.input.dispatch('input');
    assert.strictEqual(h.getParseCalls(), 1, 'filtering headings reuses cached parse');
    assert.strictEqual(h.list.querySelectorAll('.quick-pick-item').length, 1);

    h.input.value = '';
    h.input.dispatch('input');
    assert.strictEqual(h.getParseCalls(), 1, 'clearing filter reuses cached parse');
    assert.strictEqual(h.list.querySelectorAll('.quick-pick-item').length, 3);

    // Source snapshot changes while modal is open -> cache invalidates and reparses once
    h.setOutlineContent('# One\n## Two\n### Three\n#### Four\n');
    h.input.value = 'Four';
    h.input.dispatch('input');
    assert.strictEqual(h.getParseCalls(), 2, 'changed source snapshot invalidates cache and reparses once');
    assert.strictEqual(h.list.querySelectorAll('.quick-pick-item').length, 1);

    // Subsequent filter on the new snapshot reuses the refreshed cache
    h.input.value = 'Two';
    h.input.dispatch('input');
    assert.strictEqual(h.getParseCalls(), 2, 'unchanged updated snapshot hits cache');

    // Enter executes jumpToHeading from quickPickRenderedItems without reparsing
    h.input.dispatch('keydown', { key: 'Enter' });
    assert.strictEqual(h.getParseCalls(), 2, 'Enter does not re-parse headings');
    assert.strictEqual(h.getJumpedHeadings().length, 1);
    assert.strictEqual(h.getJumpedHeadings()[0].text, 'Two');
    assert.strictEqual(h.api.getState().quickPickHeadingCache.headings, null, 'closeQuickPick invalidates heading cache');

    // Reopening parses fresh
    await h.api.openQuickPick('headings');
    assert.strictEqual(h.getParseCalls(), 3, 'reopening parses fresh headings');
    console.log('PASS: heading cache parses once per unchanged snapshot, invalidates on source change and close.');
  }

  // 4. Mid-session '@' mode switch lazily loads DocOutline and switching back restores command items
  {
    const h = createHarness({ deferOutline: true, manualOutlineResolve: true });
    await h.api.openQuickPick('all');
    assert.strictEqual(h.getEnsureOutlineCalls(), 0, 'opening in command mode does not load outline');

    h.input.value = '@';
    h.input.dispatch('input');
    assert.strictEqual(h.getEnsureOutlineCalls(), 1, 'typing @ lazily triggers ensureFeature(outline)');
    assert.strictEqual(h.api.getState().quickPickRenderedItems.length, 0, 'loading state clears rendered items');
    h.input.dispatch('keydown', { key: 'Enter' });
    assert.strictEqual(h.modal.classList.contains('hidden'), false, 'Enter during loading is a safe no-op');

    h.resolveOutline();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(h.getParseCalls(), 1, 'outline loads and parses once');
    assert.strictEqual(h.api.getState().quickPickRenderedItems.length, 3, 'rendered items updated to headings');

    // Switch back to command mode mid-session
    h.input.value = 'Alpha Note';
    h.input.dispatch('input');
    assert.strictEqual(h.api.getState().quickPickRenderedItems.length, 1);
    assert.strictEqual(h.api.getState().quickPickRenderedItems[0].title, 'Alpha Note');
    console.log('PASS: mid-session @ heading switch lazily loads outline and switches cleanly back to commands.');
  }

  // 5. Arrow, Home, and End keypresses execute zero querySelectorAll calls per keypress
  {
    const h = createHarness();
    await h.api.openQuickPick('all');

    const initialNodes = h.list.querySelectorAll('.quick-pick-item');
    assert.ok(initialNodes.length > 5, 'command palette renders multiple items');

    let qsaCalls = 0;
    const origListQsa = h.list.querySelectorAll;
    h.list.querySelectorAll = (sel) => {
      qsaCalls++;
      return origListQsa(sel);
    };
    for (const node of initialNodes) {
      const origNodeQsa = node.querySelectorAll;
      node.querySelectorAll = (sel) => {
        qsaCalls++;
        return origNodeQsa(sel);
      };
    }

    const lastIdx = initialNodes.length - 1;
    const steps = [
      { key: 'ArrowDown', expected: 1 },
      { key: 'ArrowDown', expected: 2 },
      { key: 'ArrowUp', expected: 1 },
      { key: 'End', expected: lastIdx },
      { key: 'Home', expected: 0 },
      { key: 'Home', expected: 0 },
      { key: 'ArrowUp', expected: lastIdx }
    ];

    for (const step of steps) {
      qsaCalls = 0;
      h.input.dispatch('keydown', { key: step.key });
      assert.strictEqual(qsaCalls, 0, `${step.key} must execute zero querySelectorAll calls`);
      assert.strictEqual(h.input.getAttribute('aria-activedescendant'), `quick-pick-option-${step.expected}`);
      assert.strictEqual(initialNodes[step.expected].classList.contains('active'), true);
      assert.strictEqual(initialNodes[step.expected].getAttribute('aria-selected'), 'true');
    }

    // Verify only the active option has .active and aria-selected="true"
    for (let i = 0; i < initialNodes.length; i++) {
      const isLast = i === lastIdx;
      assert.strictEqual(initialNodes[i].classList.contains('active'), isLast);
      assert.strictEqual(initialNodes[i].getAttribute('aria-selected'), isLast ? 'true' : 'false');
    }
    console.log('PASS: arrow, Home, and End keypresses execute zero querySelectorAll calls per keypress.');
  }

  // 6. IME composition Enter and Escape (isComposing and keyCode 229) are ignored while non-composing keys work
  {
    const h = createHarness();
    await h.api.openQuickPick('all');
    assert.strictEqual(h.modal.classList.contains('hidden'), false, 'quick pick opens');

    for (const imeEvent of [
      { key: 'Enter', isComposing: true },
      { key: 'Enter', keyCode: 229 },
      { key: 'Escape', isComposing: true },
      { key: 'Escape', keyCode: 229 }
    ]) {
      const ev = h.input.dispatch('keydown', imeEvent);
      assert.strictEqual(h.modal.classList.contains('hidden'), false, `IME ${imeEvent.key} must not close quick pick`);
      assert.strictEqual(h.getRanCommands().length, 0, `IME ${imeEvent.key} must not execute command`);
      assert.strictEqual(ev.defaultPrevented, false, `IME ${imeEvent.key} must not preventDefault`);
      assert.strictEqual(ev.propagationStopped, false, `IME ${imeEvent.key} must not stopPropagation`);
    }

    const escEv = h.input.dispatch('keydown', { key: 'Escape' });
    assert.strictEqual(h.modal.classList.contains('hidden'), true, 'non-composing Escape closes quick pick');
    assert.strictEqual(escEv.defaultPrevented, true);
    assert.strictEqual(escEv.propagationStopped, true);

    await h.api.openQuickPick('all');
    const enterEv = h.input.dispatch('keydown', { key: 'Enter' });
    assert.strictEqual(h.modal.classList.contains('hidden'), true, 'non-composing Enter closes quick pick');
    assert.strictEqual(h.getRanCommands().length, 1, 'non-composing Enter executes selected command');
    assert.strictEqual(enterEv.defaultPrevented, true);
    console.log('PASS: IME composition Enter and Escape are ignored in quickPickInput while non-composing keys work.');
  }

  console.log('\nAll quick_pick regression tests PASSED!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
