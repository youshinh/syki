// Regression tests for monotonic epoch/sequence guards across lazy hydration paths in frontend/js/app.js:
// 1. Secondary pane transitions (openSplitEditor, openPreviewToSide, openAgentPane, closeSecondaryPane)
// 2. Split-pane session restore focus coordination & backend restore focus guard
// 3. Voice inline banner show/hide hydration cancellation and expectedKind filtering
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSources } = require('../../tests/helpers/source_extract.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cls) { cls.forEach((c) => set.add(c)); },
    remove(...cls) { cls.forEach((c) => set.delete(c)); },
    contains(c) { return set.has(c); },
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c);
        return true;
      }
      if (force) { set.add(c); return true; }
      set.delete(c);
      return false;
    },
    values() { return Array.from(set); }
  };
}

function makeElement(id, initialClasses = []) {
  const el = {
    id,
    classList: makeClassList(initialClasses),
    style: {},
    innerHTML: '',
    textContent: '',
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    focusCount: 0,
    blurCount: 0,
    _focusListeners: [],
    focus() {
      this.focusCount += 1;
      if (this._doc) this._doc.activeElement = this;
      this._focusListeners.forEach((fn) => fn());
    },
    blur() {
      this.blurCount += 1;
      if (this._doc && this._doc.activeElement === this) {
        this._doc.activeElement = this._doc.body;
      }
    }
  };
  return el;
}

const PANE_FN_SOURCES = extractFunctionSources(APP_SRC, [
  'function updatePaneFocusClasses(',
  'async function openSplitEditor(',
  'async function prepareSecondaryPane(',
  'async function openPreviewToSide(',
  'function closeSecondaryPane(',
  'async function openAgentPane(',
  'function restoreSessionFromData('
]);

function createPaneHarness(opts = {}) {
  const body = makeElement('body');
  const doc = {
    body,
    activeElement: body
  };
  const editorPane = makeElement('editor-pane', ['pane-focused']);
  const previewPane = makeElement('preview-pane', ['hidden']);
  const workspaceEl = makeElement('workspace');
  const paneResizer = makeElement('pane-resizer', ['hidden']);
  const btnToggleSplit = makeElement('btn-toggle-split');
  const btnTogglePreview = makeElement('btn-toggle-preview');
  const btnAgentSide = makeElement('btn-agent-side');
  const btnSecondaryAgent = makeElement('btn-secondary-agent');
  const editorEl = makeElement('editor');
  editorEl._doc = doc;

  const hydratedSecondaryPane = makeElement('secondary-pane', ['hidden']);
  const hydratedSecondaryEditorPane = makeElement('secondary-editor-pane');
  const hydratedSecondaryPreviewPane = makeElement('secondary-preview-pane', ['hidden']);
  const hydratedSecondaryAgentPane = makeElement('secondary-agent-pane', ['hidden']);
  const hydratedEditorSecondary = makeElement('editor-secondary');
  hydratedSecondaryPreviewPane._doc = doc;
  hydratedEditorSecondary._doc = doc;

  const tabs = [
    { id: 'tab-1', title: 'Primary', content: 'Hello primary', cursorPos: 0, encoding: 'UTF-8' },
    { id: 'tab-2', title: 'Secondary', content: 'Hello secondary', cursorPos: 0, encoding: 'UTF-8' }
  ];

  const calls = [];
  const hydrateDeferreds = [];
  const rendererDeferreds = [];
  const terminalDeferreds = [];
  const openPaneDeferreds = [];

  const sandbox = {
    Promise,
    document: doc,
    window: {
      TabStrip: {
        normalizeClosedTabs: (v) => Array.isArray(v) ? v : [],
        normalizeRecentFiles: (v) => Array.isArray(v) ? v : []
      },
      PreviewIncremental: { resetPaneState() {} }
    },
    tabs,
    tabCounter: 3,
    closedTabs: [],
    recentFiles: [],
    activeTabId: 'tab-1',
    secondaryTabId: null,
    secondaryViewMode: 'editor',
    isSplitMode: false,
    isPreviewMode: false,
    syncScrollEnabled: true,
    activePane: 'primary',
    bootInitializing: false,
    secondaryPaneSeq: 0,
    workspaceEl,
    editorPane,
    previewPane,
    paneResizer,
    editorEl,
    btnToggleSplit,
    btnTogglePreview,
    btnAgentSide,
    btnSecondaryAgent,
    secondaryPane: opts.startHydrated ? hydratedSecondaryPane : null,
    secondaryEditorPane: opts.startHydrated ? hydratedSecondaryEditorPane : null,
    secondaryPreviewPane: opts.startHydrated ? hydratedSecondaryPreviewPane : null,
    secondaryAgentPane: opts.startHydrated ? hydratedSecondaryAgentPane : null,
    editorSecondary: opts.startHydrated ? hydratedEditorSecondary : null,
    agentBridge: { updateHeaderUI(v) { calls.push(['agentBridge.updateHeaderUI', v]); } },
    clearGhostText() {},
    getTab(id) { return sandbox.tabs.find((t) => t.id === id) || null; },
    selectTab(id) {
      sandbox.activeTabId = id;
      sandbox.activePane = 'primary';
      sandbox.updatePaneFocusClasses();
    },
    normalizeSessionTabs(list) {
      return Array.isArray(list) ? list.map((t) => Object.assign({}, t, { id: String(t.id) })) : [];
    },
    applyViewMode() { calls.push(['applyViewMode']); },
    updateSecondaryPane() { calls.push(['updateSecondaryPane', sandbox.secondaryViewMode, sandbox.secondaryTabId]); },
    renderTabs() { calls.push(['renderTabs']); },
    updateStatusBar() { calls.push(['updateStatusBar']); },
    saveSessionDebounced() { calls.push(['saveSessionDebounced']); },
    scheduleMemoryTrim() {},
    flushActiveImageDrawings() {},
    closeAgentMermaidOverlay() {},
    exitPrimaryPreviewForSplit() {},
    togglePreview() { sandbox.isPreviewMode = !sandbox.isPreviewMode; },
    ensureAgentBridge() {},
    ensureAgentController() {
      return {
        openPane(paneEl, openOpts) {
          calls.push(['ctrl.openPane', openOpts]);
          if (opts.deferOpenPane) {
            const d = deferred();
            openPaneDeferreds.push(d);
            return d.promise;
          }
          return Promise.resolve();
        }
      };
    },
    ensureSecondaryPaneHydrated() {
      calls.push(['ensureSecondaryPaneHydrated']);
      const attach = () => {
        sandbox.secondaryPane = hydratedSecondaryPane;
        sandbox.secondaryEditorPane = hydratedSecondaryEditorPane;
        sandbox.secondaryPreviewPane = hydratedSecondaryPreviewPane;
        sandbox.secondaryAgentPane = hydratedSecondaryAgentPane;
        sandbox.editorSecondary = hydratedEditorSecondary;
        return hydratedSecondaryPane;
      };
      if (opts.deferHydrate) {
        const d = deferred();
        hydrateDeferreds.push({
          resolve() {
            attach();
            d.resolve(hydratedSecondaryPane);
          },
          reject: d.reject
        });
        return d.promise;
      }
      return Promise.resolve(attach());
    },
    ensureRendererLibraries() {
      calls.push(['ensureRendererLibraries']);
      if (opts.deferRenderer) {
        const d = deferred();
        rendererDeferreds.push(d);
        return d.promise;
      }
      return Promise.resolve();
    },
    ensureFeature(name) {
      calls.push(['ensureFeature', name]);
      if (name === 'terminal' && opts.deferTerminal) {
        const d = deferred();
        terminalDeferreds.push(d);
        return d.promise;
      }
      return Promise.resolve();
    }
  };

  // Mirror app.js primary editor focus listener that switches activePane back to 'primary'.
  editorEl._focusListeners.push(() => {
    sandbox.activePane = 'primary';
    sandbox.updatePaneFocusClasses();
  });

  vm.createContext(sandbox);
  vm.runInContext(
    `${PANE_FN_SOURCES}\nObject.assign(this, { updatePaneFocusClasses, openSplitEditor, openPreviewToSide, closeSecondaryPane, openAgentPane, restoreSessionFromData });`,
    sandbox
  );

  return {
    sandbox,
    calls,
    hydrateDeferreds,
    rendererDeferreds,
    terminalDeferreds,
    openPaneDeferreds,
    editorEl,
    editorPane,
    hydratedSecondaryPane,
    hydratedEditorSecondary
  };
}

const voiceStart = APP_SRC.indexOf('  // Non-modal Inline Voice Setup / Warning Banner');
const voiceEnd = APP_SRC.indexOf('\n  function isNewerVersion(', voiceStart);
assert.ok(voiceStart > 0 && voiceEnd > voiceStart, 'Expected voice banner block in app.js');
const VOICE_BANNER_SRC = APP_SRC.slice(voiceStart, voiceEnd);

function createVoiceBannerHarness() {
  const elements = new Map();
  const doc = {
    getElementById(id) { return elements.get(id) || null; }
  };
  const announcements = [];
  let handoffCount = 0;
  let rememberOpenerCount = 0;
  let restoreFocusCount = 0;
  const hydrationDeferreds = [];

  function mountVoiceBannerDom() {
    const banner = makeElement('voice-inline-banner', ['voice-inline-banner', 'hidden']);
    const textEl = makeElement('voice-inline-banner-text');
    const metaEl = makeElement('voice-inline-banner-meta', ['hidden']);
    const btnCheckAudio = makeElement('btn-voice-banner-check-audio', ['hidden']);
    const btnInstallLocal = makeElement('btn-voice-banner-install-local', ['hidden']);
    const btnSettings = makeElement('btn-voice-banner-settings');
    const btnClose = makeElement('btn-voice-banner-close');
    [banner, textEl, metaEl, btnCheckAudio, btnInstallLocal, btnSettings, btnClose].forEach((el) => {
      elements.set(el.id, el);
    });
    return { banner, textEl, metaEl };
  }

  let sharedHydration = null;
  const sandbox = {
    Promise,
    document: doc,
    window: {
      A11y: {
        bindRecoverySurface() {
          return {
            rememberOpener() { rememberOpenerCount += 1; },
            handoffFocus() { handoffCount += 1; },
            restoreFocus() { restoreFocusCount += 1; }
          };
        },
        announce(msg, politeness) {
          announcements.push({ msg, politeness });
        }
      },
      backend: {}
    },
    config: {},
    t: (k) => k,
    setTimeout,
    showMessage() {},
    customConfirm: async () => true,
    createTab: () => ({}),
    armAutoSave() {},
    renderTabs() {},
    openSettings: async () => {},
    ensureModalHydrated(modalId) {
      if (modalId === 'voice-inline-banner') {
        if (elements.has(modalId)) return Promise.resolve(elements.get(modalId));
        if (!sharedHydration) {
          const d = deferred();
          sharedHydration = d;
          hydrationDeferreds.push({
            resolve() {
              const mounted = mountVoiceBannerDom();
              d.resolve(mounted.banner);
            },
            reject: d.reject
          });
        }
        return sharedHydration.promise;
      }
      return Promise.resolve(null);
    },
    console
  };

  vm.runInNewContext(
    `${VOICE_BANNER_SRC}\nthis.showVoiceBanner = showVoiceBanner;\nthis.hideVoiceBanner = hideVoiceBanner;`,
    sandbox
  );

  return {
    sandbox,
    elements,
    announcements,
    hydrationDeferreds,
    stats: () => ({ handoffCount, rememberOpenerCount, restoreFocusCount })
  };
}

(async () => {
  // 1. Delayed ensureSecondaryPaneHydrated resolving after closeSecondaryPane leaves split closed
  {
    const h = createPaneHarness({ deferHydrate: true });
    const p = h.sandbox.openSplitEditor('tab-2');
    assert.equal(h.hydrateDeferreds.length, 1);
    h.sandbox.closeSecondaryPane();
    h.hydrateDeferreds[0].resolve();
    await p;
    assert.equal(h.sandbox.isSplitMode, false);
    assert.equal(h.hydratedSecondaryPane.classList.contains('hidden'), true);
    assert.equal(h.sandbox.activePane, 'primary');
  }

  // 2. Delayed ensureRendererLibraries resolving after closeSecondaryPane leaves split closed
  {
    const h = createPaneHarness({ startHydrated: true, deferRenderer: true });
    const p = h.sandbox.openPreviewToSide('tab-2');
    await flushMicrotasks();
    assert.equal(h.rendererDeferreds.length, 1);
    h.sandbox.closeSecondaryPane();
    h.rendererDeferreds[0].resolve();
    await p;
    assert.equal(h.sandbox.isSplitMode, false);
    assert.equal(h.hydratedSecondaryPane.classList.contains('hidden'), true);
    assert.equal(h.sandbox.activePane, 'primary');
  }

  // 3. Delayed ensureFeature('terminal') resolving after closeSecondaryPane leaves split closed and skips ctrl.openPane
  {
    const h = createPaneHarness({ startHydrated: true, deferTerminal: true });
    const p = h.sandbox.openAgentPane();
    await flushMicrotasks();
    assert.equal(h.terminalDeferreds.length, 1);
    h.sandbox.closeSecondaryPane();
    h.terminalDeferreds[0].resolve();
    await p;
    assert.equal(h.sandbox.isSplitMode, false);
    assert.equal(h.hydratedSecondaryPane.classList.contains('hidden'), true);
    assert.equal(h.sandbox.activePane, 'primary');
    assert.equal(h.calls.some((c) => c[0] === 'ctrl.openPane'), false, 'Stale openAgentPane must not call ctrl.openPane after close');
  }

  // 4. openPreviewToSide followed immediately by openSplitEditor during hydration ends in editor mode & secondary activePane
  {
    const h = createPaneHarness({ deferHydrate: true, deferRenderer: true });
    const pPreview = h.sandbox.openPreviewToSide('tab-1');
    const pEditor = h.sandbox.openSplitEditor('tab-2');
    assert.equal(h.hydrateDeferreds.length, 2);
    // Resolve the newer openSplitEditor first, then the older openPreviewToSide
    h.hydrateDeferreds[1].resolve();
    await pEditor;
    h.hydrateDeferreds[0].resolve();
    await pPreview;
    assert.equal(h.sandbox.isSplitMode, true);
    assert.equal(h.sandbox.secondaryViewMode, 'editor');
    assert.equal(h.sandbox.secondaryTabId, 'tab-2');
    assert.equal(h.sandbox.activePane, 'secondary');
    assert.equal(h.rendererDeferreds.length, 0, 'Stale openPreviewToSide must abort before ensureRendererLibraries');
  }

  // 5. openPreviewToSide followed immediately by openAgentPane during hydration ends in agent mode & secondary activePane
  {
    const h = createPaneHarness({ deferHydrate: true, deferRenderer: true, deferTerminal: true });
    const pPreview = h.sandbox.openPreviewToSide('tab-1');
    const pAgent = h.sandbox.openAgentPane();
    assert.equal(h.hydrateDeferreds.length, 2);
    h.hydrateDeferreds[0].resolve();
    await pPreview;
    h.hydrateDeferreds[1].resolve();
    await flushMicrotasks();
    assert.equal(h.terminalDeferreds.length, 1);
    h.terminalDeferreds[0].resolve();
    await pAgent;
    assert.equal(h.sandbox.isSplitMode, true);
    assert.equal(h.sandbox.secondaryViewMode, 'agent');
    assert.equal(h.sandbox.activePane, 'secondary');
  }

  // 6. restoreSessionFromData with isSplitMode: true, activePane: 'secondary' applies .pane-focused for openSplitEditor
  {
    const h = createPaneHarness({ deferHydrate: true });
    const ok = h.sandbox.restoreSessionFromData({
      tabs: [
        { id: 'tab-1', title: 'Primary', content: 'A' },
        { id: 'tab-2', title: 'Secondary', content: 'B' }
      ],
      activeTabId: 'tab-1',
      isSplitMode: true,
      secondaryTabId: 'tab-2',
      secondaryViewMode: 'editor',
      activePane: 'secondary'
    });
    assert.equal(ok, true);
    assert.equal(h.hydrateDeferreds.length, 1);
    h.hydrateDeferreds[0].resolve();
    await flushMicrotasks();
    assert.equal(h.sandbox.isSplitMode, true);
    assert.equal(h.sandbox.activePane, 'secondary');
    assert.equal(h.hydratedSecondaryPane.classList.contains('pane-focused'), true);
    assert.equal(h.editorPane.classList.contains('pane-focused'), false);
  }

  // 7. restoreSessionFromData with isSplitMode: true, activePane: 'secondary' applies .pane-focused for openPreviewToSide
  {
    const h = createPaneHarness({ deferHydrate: true, deferRenderer: true });
    const ok = h.sandbox.restoreSessionFromData({
      tabs: [
        { id: 'tab-1', title: 'Primary', content: 'A' },
        { id: 'tab-2', title: 'Secondary', content: 'B' }
      ],
      activeTabId: 'tab-1',
      isSplitMode: true,
      secondaryTabId: 'tab-2',
      secondaryViewMode: 'preview',
      activePane: 'secondary'
    });
    assert.equal(ok, true);
    h.hydrateDeferreds[0].resolve();
    await flushMicrotasks();
    assert.equal(h.rendererDeferreds.length, 1);
    h.rendererDeferreds[0].resolve();
    await flushMicrotasks();
    assert.equal(h.sandbox.isSplitMode, true);
    assert.equal(h.sandbox.secondaryViewMode, 'preview');
    assert.equal(h.sandbox.activePane, 'secondary');
    assert.equal(h.hydratedSecondaryPane.classList.contains('pane-focused'), true);
    assert.equal(h.editorPane.classList.contains('pane-focused'), false);
  }

  // 8. Later user closeSecondaryPane during session restore hydration wins over restored activePane: 'secondary'
  {
    const h = createPaneHarness({ deferHydrate: true });
    h.sandbox.restoreSessionFromData({
      tabs: [
        { id: 'tab-1', title: 'Primary', content: 'A' },
        { id: 'tab-2', title: 'Secondary', content: 'B' }
      ],
      activeTabId: 'tab-1',
      isSplitMode: true,
      secondaryTabId: 'tab-2',
      secondaryViewMode: 'editor',
      activePane: 'secondary'
    });
    h.sandbox.closeSecondaryPane();
    h.hydrateDeferreds[0].resolve();
    await flushMicrotasks();
    assert.equal(h.sandbox.isSplitMode, false);
    assert.equal(h.sandbox.activePane, 'primary');
    assert.equal(h.hydratedSecondaryPane.classList.contains('hidden'), true);
    assert.equal(h.hydratedSecondaryPane.classList.contains('pane-focused'), false);
  }

  // 9. Backend session restore guards focusEditorAtEnd(true) when restoring activePane: 'secondary'
  {
    assert.match(
      APP_SRC,
      /const focusEditorAtEnd = \(onlyIfIdle\) => \{[\s\S]*?if \(onlyIfIdle && isSplitMode && activePane === 'secondary'\) return;/,
      'focusEditorAtEnd(true) must bail out when secondary pane is active in split mode'
    );
    assert.match(
      APP_SRC,
      /restoreSessionFromData\(sessionData\);[\s\S]*?if \(!\(sessionData\.isSplitMode && sessionData\.activePane === 'secondary'\)\) \{\s*focusEditorAtEnd\(true\);\s*\}/,
      'Backend session restore must not call focusEditorAtEnd(true) when restoring secondary pane focus'
    );
  }

  // 10. showVoiceBanner followed by hideVoiceBanner() before hydration resolves leaves banner hidden
  {
    const h = createVoiceBannerHarness();
    h.sandbox.showVoiceBanner({ kind: 'meeting-no-mic', text: 'No mic detected' });
    h.sandbox.hideVoiceBanner();
    assert.equal(h.hydrationDeferreds.length, 1);
    h.hydrationDeferreds[0].resolve();
    await flushMicrotasks();
    const banner = h.elements.get('voice-inline-banner');
    assert.ok(banner, 'Banner partial hydrated into DOM');
    assert.equal(banner.classList.contains('hidden'), true, 'Dismissed banner must remain hidden');
    assert.equal(h.announcements.length, 0, 'Dismissed banner must not announce');
    assert.equal(h.stats().handoffCount, 0, 'Dismissed banner must not move focus');
  }

  // 11. showVoiceBanner followed by matching hideVoiceBanner(expectedKind) before hydration resolves leaves banner hidden
  {
    const h = createVoiceBannerHarness();
    h.sandbox.showVoiceBanner({ kind: 'meeting-no-mic', text: 'No mic detected' });
    h.sandbox.hideVoiceBanner('meeting-no-mic');
    h.hydrationDeferreds[0].resolve();
    await flushMicrotasks();
    const banner = h.elements.get('voice-inline-banner');
    assert.equal(banner.classList.contains('hidden'), true, 'Matching expectedKind hide must cancel pending banner');
    assert.equal(h.announcements.length, 0);
    assert.equal(h.stats().handoffCount, 0);
  }

  // 12. showVoiceBanner followed by non-matching hideVoiceBanner(otherKind) during hydration keeps pending banner
  {
    const h = createVoiceBannerHarness();
    h.sandbox.showVoiceBanner({ kind: 'setup', text: 'Configure voice engine' });
    h.sandbox.hideVoiceBanner('meeting-no-mic');
    h.hydrationDeferreds[0].resolve();
    await flushMicrotasks();
    const banner = h.elements.get('voice-inline-banner');
    const textEl = h.elements.get('voice-inline-banner-text');
    assert.equal(banner.classList.contains('hidden'), false, 'Non-matching expectedKind must not cancel pending banner');
    assert.equal(textEl.textContent, 'Configure voice engine');
    assert.equal(h.announcements.length, 1);
  }

  // 13. showVoiceBanner called twice with different payloads during hydration displays only the second payload
  {
    const h = createVoiceBannerHarness();
    h.sandbox.showVoiceBanner({ kind: 'setup', text: 'First payload' });
    h.sandbox.showVoiceBanner({ kind: 'meeting-error', text: 'Second payload', meta: 'Details' });
    assert.equal(h.hydrationDeferreds.length, 1);
    h.hydrationDeferreds[0].resolve();
    await flushMicrotasks();
    const banner = h.elements.get('voice-inline-banner');
    const textEl = h.elements.get('voice-inline-banner-text');
    const metaEl = h.elements.get('voice-inline-banner-meta');
    assert.equal(banner.classList.contains('hidden'), false);
    assert.equal(banner.classList.contains('is-error'), true);
    assert.equal(textEl.textContent, 'Second payload');
    assert.equal(metaEl.textContent, 'Details');
    assert.equal(h.announcements.length, 1, 'Stale first payload must not announce');
    assert.equal(h.announcements[0].msg, 'Second payload Details');
    assert.equal(h.announcements[0].politeness, 'assertive');
  }

  console.log('hydration_epoch_guards_test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
