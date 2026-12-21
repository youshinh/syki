// Regression tests for syki-ghost / syki-decision preset activation,
// #ghost-local-box ModelLifecycle error recovery and two-step removal confirmation,
// and localized syki-lite preparing status in frontend/js/app.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractSlice } = require('../../tests/helpers/source_extract.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');
const MODAL_HTML = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
const ModelLifecycle = require('./model_lifecycle.js');
const LocalModelController = require('./local_model_controller.js');

const i18nCtx = {};
vm.createContext(i18nCtx);
vm.runInContext(['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n') + '; this.I18N = I18N;', i18nCtx);
const I18N = i18nCtx.I18N;

function makeT(lang) {
  return (key, params) => {
    let s = I18N[lang] && I18N[lang][key] !== undefined ? I18N[lang][key] : key;
    if (params && typeof params === 'object') {
      for (const k of Object.keys(params)) {
        s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
      }
    }
    return s;
  };
}

const GHOST_AND_DECISION_SRC = extractSlice(
  APP_SRC,
  '  function formatGhostBytes(bytes) {',
  '  async function checkDiagramModelInstalled() {'
);

const LITE_INSTALL_SRC = extractSlice(
  APP_SRC,
  '  let liteController = null;',
  '  let diagramController = null;'
);

const { createMockNode } = require('../../tests/helpers/mock_dom.js');
const makeNode = (tag, id) => createMockNode(tag, null, { id: id || '' });
const findByClass = (root, cls) => (root ? (root.classList && root.classList.contains(cls) ? root : root.querySelector(`.${cls}`)) : null);

function createHarness(opts = {}) {
  const lang = opts.lang || 'en';
  const elements = new Map();
  const doc = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => {
      const el = makeNode(tag);
      el.ownerDocument = doc;
      return el;
    },
  };

  const addEl = (id, tag = 'div', initialClasses = []) => {
    const el = makeNode(tag, id);
    el.ownerDocument = doc;
    initialClasses.forEach((c) => el.classList.add(c));
    elements.set(id, el);
    return el;
  };

  // Ghost elements
  addEl('cfg-auto-enabled', 'input');
  addEl('cfg-auto-base-url', 'input');
  addEl('cfg-auto-model', 'input');
  addEl('cfg-auto-api-key', 'input');
  addEl('ghost-local-status', 'div');
  addEl('btn-ghost-install', 'button');
  addEl('btn-ghost-use', 'button');
  addEl('btn-ghost-cancel', 'button');
  addEl('btn-ghost-remove', 'button');
  addEl('ghost-local-progress', 'progress');
  addEl('ghost-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']);

  // Decision elements
  addEl('cfg-action-intent-router', 'input');
  addEl('cfg-action-base-url', 'input');
  addEl('cfg-action-model', 'input');
  addEl('cfg-action-api-key', 'input');
  addEl('decision-local-status', 'div');
  addEl('btn-decision-install', 'button');
  addEl('btn-decision-use', 'button');
  addEl('btn-decision-cancel', 'button');
  addEl('btn-decision-remove', 'button');
  addEl('decision-local-progress', 'progress');
  addEl('decision-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']);

  // Lite elements
  const cfgModel = addEl('cfg-model', 'input');
  cfgModel.value = opts.liteModel !== undefined ? opts.liteModel : 'syki-lite-v5';
  addEl('cfg-api-key', 'input');
  addEl('lite-local-status', 'div');
  addEl('btn-lite-install', 'button');
  addEl('btn-lite-cancel', 'button', ['hidden']);
  addEl('lite-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']);

  const messages = [];
  let savePersistentConfigCalls = 0;
  let savePersistentConfigResult = opts.saveResult !== undefined ? opts.saveResult : true;
  let refreshStatusAICalls = 0;
  let invalidateCacheCalls = 0;

  const backend = {
    getGhostStatus: opts.getGhostStatus || (async () => ({ installed: false, installing: false, running: false, totalSize: 212239997 })),
    installGhostAsync: opts.installGhostAsync || (async () => {}),
    cancelGhostInstall: opts.cancelGhostInstall || (async () => {}),
    removeGhost: opts.removeGhost || (async () => {}),
    getDecisionStatus: opts.getDecisionStatus || (async () => ({ installed: true, installing: false, running: false, totalSize: 171861606 })),
    installDecisionAsync: opts.installDecisionAsync || (async () => {}),
    cancelDecisionInstall: opts.cancelDecisionInstall || (async () => {}),
    removeDecision: opts.removeDecision || (async () => {}),
    installLiteAsync: opts.installLiteAsync || (async () => {}),
  };

  const win = {
    backend,
    ModelLifecycle,
    LocalModelController,
    confirm: () => { throw new Error('window.confirm must not be called'); },
  };

  const sandbox = {
    window: win,
    document: doc,
    config: { autocomplete: {}, action: {} },
    Date,
    t: makeT(lang),
    btnAiChoiceLite: makeNode('button', 'btn-ai-choice-lite'),
    liteDownloading: false,
    liteDownloadPct: 0,
    liteInstallReqId: '',
    async savePersistentConfig() {
      savePersistentConfigCalls++;
      return savePersistentConfigResult;
    },
    refreshStatusAI() {
      refreshStatusAICalls++;
    },
    invalidateLocalAiCapabilitiesCache() {
      invalidateCacheCalls++;
    },
    showMessage(text, duration) {
      messages.push({ text, duration });
    },
    formatStructuredBackendError(err) {
      const raw = err && err.message ? err.message : String(err || 'unknown error');
      return { message: raw, detail: `stack: ${raw}` };
    },
  };
  if (typeof opts.ensureSettingsModal === 'function') {
    sandbox.ensureSettingsModal = opts.ensureSettingsModal;
  }

  sandbox.S = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${GHOST_AND_DECISION_SRC}\n${LITE_INSTALL_SRC}\n` +
    `this.__exports = { applySykiGhostPreset, applySykiDecisionPreset, refreshGhostLocalUi, refreshDecisionLocalUi, startGhostInstall, startDecisionInstall, executeRemoveGhost, bindGhostLocalButtons, bindDecisionLocalButtons, startLiteInstallFromSettings };`,
    sandbox
  );

  return {
    exports: sandbox.__exports,
    window: win,
    elements,
    config: sandbox.config,
    messages,
    backend,
    setSaveResult(v) { savePersistentConfigResult = v; },
    getCounts() {
      return {
        savePersistentConfigCalls,
        refreshStatusAICalls,
        invalidateCacheCalls,
      };
    },
  };
}

(async () => {
  // 1. HTML contract: #ghost-local-feedback exists directly below #ghost-local-progress inside #ghost-local-box
  {
    const ghostBoxStart = MODAL_HTML.indexOf('id="ghost-local-box"');
    const nextGroupStart = MODAL_HTML.indexOf('id="cfg-auto-tokens"', ghostBoxStart);
    assert.ok(ghostBoxStart !== -1, '#ghost-local-box must exist in settings-modal.html');
    assert.ok(nextGroupStart > ghostBoxStart, 'could not find end of #ghost-local-box');
    const ghostBoxSlice = MODAL_HTML.slice(ghostBoxStart, nextGroupStart);
    const progIdx = ghostBoxSlice.indexOf('id="ghost-local-progress"');
    const fbIdx = ghostBoxSlice.indexOf('<div id="ghost-local-feedback" class="model-lifecycle-feedback hidden" role="status" aria-live="polite"></div>');
    assert.ok(progIdx !== -1, '#ghost-local-progress must exist inside #ghost-local-box');
    assert.ok(fbIdx !== -1, '#ghost-local-feedback must exist inside #ghost-local-box');
    assert.ok(fbIdx > progIdx, '#ghost-local-feedback must appear directly below #ghost-local-progress');
    assert.ok(!/\bsaveConfig\s*\(/.test(GHOST_AND_DECISION_SRC), 'no bare saveConfig() calls in ghost/decision preset helpers');
    assert.ok(!/\brefreshStatusAi\b/.test(GHOST_AND_DECISION_SRC), 'no misspelled refreshStatusAi in ghost/decision preset helpers');
    console.log('PASS: HTML #ghost-local-feedback placement and preset helper call hygiene');
  }

  // 2. Preset activation: Switch buttons stage form edits and trigger dirty tracking without persisting immediately;
  //    install completion ('done') still persists config, refreshes #stat-ai, and gates toast on save result.
  {
    let dirtyUpdates = 0;
    const syncedCalls = [];
    const h = createHarness({
      getGhostStatus: async () => ({ installed: true, installing: false, running: false, totalSize: 212239997 }),
      getDecisionStatus: async () => ({ installed: true, installing: false, running: false, totalSize: 171861606 }),
      ensureSettingsModal: () => ({
        updateDirtyUi() {
          dirtyUpdates++;
        },
        syncBaselineControls(ids) {
          syncedCalls.push(Array.from(ids));
        },
      }),
    });
    h.exports.bindGhostLocalButtons();
    h.exports.bindDecisionLocalButtons();

    // Ghost switch button stages form fields and triggers dirty UI without persisting or mutating config
    await h.elements.get('btn-ghost-use').click();
    assert.strictEqual(h.elements.get('cfg-auto-enabled').checked, true);
    assert.strictEqual(h.elements.get('cfg-auto-base-url').value, 'syki-ghost://local');
    assert.strictEqual(h.elements.get('cfg-auto-model').value, 'syki-ghost');
    assert.strictEqual(h.config.autocomplete.baseUrl, undefined, 'staged ghost switch must not mutate config before Save');
    assert.strictEqual(h.getCounts().savePersistentConfigCalls, 0);
    assert.strictEqual(syncedCalls.length, 0);
    assert.strictEqual(dirtyUpdates, 1);
    assert.strictEqual(h.messages.length, 1);
    assert.strictEqual(h.messages[0].text, I18N.en.ghostSwitched);

    // Decision switch button stages form fields and triggers dirty UI without persisting or mutating config
    await h.elements.get('btn-decision-use').click();
    assert.strictEqual(h.elements.get('cfg-action-intent-router').checked, true);
    assert.strictEqual(h.elements.get('cfg-action-base-url').value, 'syki-decision://local');
    assert.strictEqual(h.elements.get('cfg-action-model').value, 'syki-decision-v2');
    assert.strictEqual(h.config.action.baseUrl, undefined, 'staged decision switch must not mutate config before Save');
    assert.strictEqual(h.getCounts().savePersistentConfigCalls, 0);
    assert.strictEqual(syncedCalls.length, 0);
    assert.strictEqual(dirtyUpdates, 2);
    assert.strictEqual(h.messages.length, 2);
    assert.strictEqual(h.messages[1].text, I18N.en.decisionSwitched);

    // Download completion ('done') still persists config; when savePersistentConfig() returns false, success toasts must be skipped
    h.setSaveResult(false);
    await h.window.__onGhostInstall('ghost_1', 'model', 'done', 100, 100, '');
    await h.window.__onDecisionInstall('decision_1', 'model', 'done', 100, 100, '');
    assert.strictEqual(h.getCounts().savePersistentConfigCalls, 2);
    assert.strictEqual(h.getCounts().refreshStatusAICalls, 2);
    assert.strictEqual(h.messages.length, 2, 'no success toast emitted when savePersistentConfig returns false');
    console.log('PASS: ghost & decision switch buttons stage form edits for Save/Cancel while install completion persists');
  }

  // 3. startGhostInstall() error handling, inline feedback strip with Details & Retry install
  {
    let installAttempts = 0;
    const h = createHarness({
      installGhostAsync: async () => {
        installAttempts++;
        if (installAttempts === 1) throw new Error('Network connection timed out');
      },
    });
    h.exports.bindGhostLocalButtons();

    await h.exports.startGhostInstall();
    assert.strictEqual(installAttempts, 1);
    assert.strictEqual(h.elements.get('ghost-local-progress').hidden, true);
    assert.strictEqual(h.elements.get('btn-ghost-cancel').hidden, true);
    assert.strictEqual(h.elements.get('btn-ghost-install').hidden, false);
    assert.strictEqual(h.elements.get('btn-ghost-install').disabled, false);

    const fb = h.elements.get('ghost-local-feedback');
    assert.ok(!fb.classList.contains('hidden'), '#ghost-local-feedback visible after install rejection');
    const msgEl = findByClass(fb, 'model-error-strip-msg');
    assert.ok(msgEl && msgEl.textContent.includes('Network connection timed out'));
    const detailsBtn = findByClass(fb, 'model-error-details-btn');
    const detailsPre = findByClass(fb, 'model-error-details');
    assert.ok(detailsBtn && detailsPre && detailsPre.classList.contains('hidden'));
    detailsBtn.click();
    assert.ok(!detailsPre.classList.contains('hidden'), 'Details toggle expands technical detail');

    const retryBtn = findByClass(fb, 'model-error-retry-btn');
    assert.strictEqual(retryBtn.textContent, I18N.en.modelRetryInstallBtn);
    await retryBtn.click();
    assert.strictEqual(installAttempts, 2, 'Retry install button re-invokes startGhostInstall');
    assert.ok(fb.classList.contains('hidden'), 'feedback cleared when retry starts');
    console.log('PASS: startGhostInstall catches rejection and renders Details + Retry install');
  }

  // 4. window.__onGhostInstall error & canceled preserve status text; done clears feedback and shows toast
  {
    let installed = false;
    const h = createHarness({
      getGhostStatus: async () => ({ installed, installing: false, running: false, totalSize: 212239997 }),
    });

    // Error event from backend: error strip renders in #ghost-local-feedback while #ghost-local-status refreshes to readiness state
    await h.window.__onGhostInstall('ghost_err', 'model', 'error', 0, 100, 'SHA-256 mismatch');
    const fb = h.elements.get('ghost-local-feedback');
    const statusEl = h.elements.get('ghost-local-status');
    assert.ok(!fb.classList.contains('hidden'), 'error strip stays visible after refreshGhostLocalUi');
    assert.ok(findByClass(fb, 'model-error-strip-msg').textContent.includes('SHA-256 mismatch'), 'error message renders in #ghost-local-feedback');
    assert.ok(!statusEl.textContent.includes('SHA-256 mismatch'), 'error message must not be duplicated in #ghost-local-status');
    assert.ok(statusEl.textContent.includes('Not installed'), '#ghost-local-status refreshes to non-error readiness state');

    // Canceled event clears feedback and preserves canceled status text
    await h.window.__onGhostInstall('ghost_cancel', 'model', 'canceled', 10, 100, '');
    assert.ok(fb.classList.contains('hidden'), 'feedback cleared on cancel');
    assert.strictEqual(statusEl.textContent, I18N.en.localDownloadCanceled, 'cancel status text is not overwritten');

    // Done event clears feedback, persists preset, shows toast, and refreshes status
    installed = true;
    await h.window.__onGhostInstall('ghost_ok', 'model', 'done', 100, 100, '');
    assert.ok(fb.classList.contains('hidden'), 'feedback cleared on done');
    assert.strictEqual(h.getCounts().savePersistentConfigCalls, 1);
    assert.strictEqual(h.getCounts().refreshStatusAICalls, 1);
    assert.strictEqual(h.messages.length, 1);
    assert.strictEqual(h.messages[0].text, I18N.en.ghostInstallDone);
    console.log('PASS: __onGhostInstall preserves error/cancel status and persists on done');
  }

  // 5. Ghost removal: two-step inline confirmation (no window.confirm), cancel vs confirm, and remove error recovery
  {
    let removeCalls = 0;
    let shouldFailRemove = false;
    const h = createHarness({
      getGhostStatus: async () => ({ installed: removeCalls === 0 || shouldFailRemove, installing: false, running: false, totalSize: 212239997 }),
      removeGhost: async () => {
        removeCalls++;
        if (shouldFailRemove) throw new Error('File in use');
      },
    });
    h.exports.bindGhostLocalButtons();
    await h.exports.refreshGhostLocalUi();

    // Clicking Remove renders confirmation strip without calling removeGhost
    h.elements.get('btn-ghost-remove').click();
    assert.strictEqual(removeCalls, 0, 'removeGhost must not be called before confirmation');
    const fb = h.elements.get('ghost-local-feedback');
    assert.ok(!fb.classList.contains('hidden'));
    const promptEl = findByClass(fb, 'model-remove-confirm-msg');
    assert.ok(promptEl.textContent.includes('syki-ghost v4.7'), 'confirm prompt includes model name');
    assert.ok(promptEl.textContent.includes('202.4 MB'), 'confirm prompt includes formatted size');

    // Cancel dismisses without removing
    findByClass(fb, 'model-confirm-cancel-btn').click();
    assert.strictEqual(removeCalls, 0);
    assert.ok(fb.classList.contains('hidden'));

    // Confirm failure renders retryable error strip
    shouldFailRemove = true;
    h.elements.get('btn-ghost-remove').click();
    findByClass(fb, 'model-confirm-remove-btn').click();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(removeCalls, 1);
    assert.strictEqual(h.elements.get('btn-ghost-remove').disabled, false, 'removeBtn re-enabled in finally');
    assert.ok(!fb.classList.contains('hidden'), 'error strip shown on remove failure');
    assert.ok(findByClass(fb, 'model-error-retry-btn'), 'retry button available on remove failure');

    // Retry succeeds, invalidates capability cache, clears feedback, and shows toast
    shouldFailRemove = false;
    findByClass(fb, 'model-error-retry-btn').click();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(removeCalls, 2);
    assert.strictEqual(h.getCounts().invalidateCacheCalls, 1);
    assert.ok(fb.classList.contains('hidden'));
    assert.strictEqual(h.messages[0].text, I18N.en.ghostRemoved);
    console.log('PASS: ghost removal uses inline two-step confirm and handles failure/retry');
  }

  // 6. cancelBtn.onclick catches cancelGhostInstall errors and reports them in #ghost-local-feedback
  {
    const h = createHarness({
      cancelGhostInstall: async () => { throw new Error('Cancel RPC failed'); },
    });
    h.exports.bindGhostLocalButtons();
    await h.elements.get('btn-ghost-cancel').click();
    const fb = h.elements.get('ghost-local-feedback');
    assert.ok(!fb.classList.contains('hidden'));
    assert.ok(findByClass(fb, 'model-error-strip-msg').textContent.includes('Cancel RPC failed'));
    console.log('PASS: ghost cancel button catches and reports errors inline');
  }

  // 7. startLiteInstallFromSettings uses localized aiChoiceLitePreparing in both EN and JA
  {
    const enH = createHarness({ lang: 'en', liteModel: 'syki-lite-v5' });
    await enH.exports.startLiteInstallFromSettings();
    assert.strictEqual(
      enH.elements.get('lite-local-status').textContent,
      'Preparing syki-lite download (syki-lite-v5)...'
    );

    const jaH = createHarness({ lang: 'ja', liteModel: 'syki-lite-v5' });
    await jaH.exports.startLiteInstallFromSettings();
    assert.strictEqual(
      jaH.elements.get('lite-local-status').textContent,
      'syki-lite のダウンロードを準備中 (syki-lite-v5)...'
    );
    console.log('PASS: startLiteInstallFromSettings uses localized aiChoiceLitePreparing in EN and JA');
  }

  // 8. Preset saves sync Settings modal baseline on success and skip on failed or non-persisted calls
  {
    const syncedCalls = [];
    let dirtyCalls = 0;
    const h = createHarness({
      ensureSettingsModal: () => ({
        syncBaselineControls(ids) {
          syncedCalls.push(Array.from(ids));
        },
        updateDirtyUi() {
          dirtyCalls++;
        },
      }),
    });

    // Successful ghost preset save syncs the 4 mutated autocomplete controls
    const ghostSaved = await h.exports.applySykiGhostPreset(true);
    assert.strictEqual(ghostSaved, true);
    assert.deepStrictEqual(syncedCalls, [
      ['cfg-auto-enabled', 'cfg-auto-base-url', 'cfg-auto-model', 'cfg-auto-api-key'],
    ]);

    // Successful decision preset save syncs the 4 mutated action controls
    const decisionSaved = await h.exports.applySykiDecisionPreset(true);
    assert.strictEqual(decisionSaved, true);
    assert.deepStrictEqual(syncedCalls, [
      ['cfg-auto-enabled', 'cfg-auto-base-url', 'cfg-auto-model', 'cfg-auto-api-key'],
      ['cfg-action-intent-router', 'cfg-action-base-url', 'cfg-action-model', 'cfg-action-api-key'],
    ]);

    // Non-persisted calls skip baseline sync and trigger updateDirtyUi()
    await h.exports.applySykiGhostPreset(false);
    await h.exports.applySykiDecisionPreset(false);
    assert.strictEqual(syncedCalls.length, 2, 'non-persisted preset updates do not sync baseline');
    assert.strictEqual(dirtyCalls, 2, 'non-persisted preset updates trigger dirty tracking');

    // Failed saves (savePersistentConfig() === false) skip baseline sync
    h.setSaveResult(false);
    assert.strictEqual(await h.exports.applySykiGhostPreset(true), false);
    assert.strictEqual(await h.exports.applySykiDecisionPreset(true), false);
    assert.strictEqual(syncedCalls.length, 2, 'failed preset saves must not sync baseline');
    console.log('PASS: ghost & decision preset saves sync baseline only when savePersistentConfig succeeds');
  }

  // 9. Single-region error routing and missing-feedback fallback across status, install, and remove errors
  {
    // 9a. Status-fetch error clears stale checking text in *-status and renders only in *-feedback
    const hStatus = createHarness({
      getGhostStatus: async () => { throw new Error('IPC status timeout'); },
      getDecisionStatus: async () => { throw new Error('Decision status unreachable'); },
    });
    hStatus.elements.get('ghost-local-status').textContent = I18N.en.localCheckingStatus;
    hStatus.elements.get('decision-local-status').textContent = I18N.en.localCheckingStatus;
    await hStatus.exports.refreshGhostLocalUi();
    await hStatus.exports.refreshDecisionLocalUi();
    assert.strictEqual(hStatus.elements.get('ghost-local-status').textContent, '', 'ghost status clears checking text when feedback renders error');
    assert.ok(findByClass(hStatus.elements.get('ghost-local-feedback'), 'model-error-strip-msg').textContent.includes('IPC status timeout'));
    assert.strictEqual(hStatus.elements.get('decision-local-status').textContent, '', 'decision status clears checking text when feedback renders error');
    assert.ok(findByClass(hStatus.elements.get('decision-local-feedback'), 'model-error-strip-msg').textContent.includes('Decision status unreachable'));

    // 9b. Install & remove errors restore non-error readiness state in *-status (no stale preparing/removing or duplicate error text)
    const hOps = createHarness({
      getGhostStatus: async () => ({ installed: true, installing: false, running: false, totalSize: 212239997 }),
      installGhostAsync: async () => { throw new Error('Mirror 503'); },
      removeGhost: async () => { throw new Error('Busy handle'); },
    });
    await hOps.exports.startGhostInstall();
    const ghostStatus = hOps.elements.get('ghost-local-status');
    const ghostFb = hOps.elements.get('ghost-local-feedback');
    assert.ok(findByClass(ghostFb, 'model-error-strip-msg').textContent.includes('Mirror 503'));
    assert.ok(!ghostStatus.textContent.includes('Mirror 503'), 'install rejection not duplicated in ghost-local-status');
    assert.ok(!ghostStatus.textContent.includes(I18N.en.localDownloadPreparing), 'stale preparing text replaced after install rejection');

    await hOps.exports.executeRemoveGhost();
    assert.ok(findByClass(ghostFb, 'model-error-strip-msg').textContent.includes('Busy handle'));
    assert.ok(!ghostStatus.textContent.includes('Busy handle'), 'remove error not duplicated in ghost-local-status');
    assert.ok(!ghostStatus.textContent.includes(I18N.en.modelRemovingStatus), 'stale removing text replaced after remove failure');

    // 9c. Missing-feedback fallback writes error message to statusEl and preserves it across refresh
    const hFallback = createHarness({
      getGhostStatus: async () => ({ installed: false, installing: false, running: false, totalSize: 212239997 }),
      installGhostAsync: async () => { throw new Error('Fallback install error'); },
      removeGhost: async () => { throw new Error('Fallback remove error'); },
    });
    hFallback.elements.delete('ghost-local-feedback');
    await hFallback.exports.startGhostInstall();
    assert.ok(hFallback.elements.get('ghost-local-status').textContent.includes('Fallback install error'), 'install rejection falls back to statusEl when feedback is absent');
    await hFallback.window.__onGhostInstall('ghost_fb_err', 'model', 'error', 0, 100, 'Fallback stream error');
    assert.ok(hFallback.elements.get('ghost-local-status').textContent.includes('Fallback stream error'), '__onGhostInstall error falls back to statusEl and is preserved when feedback is absent');
    await hFallback.exports.executeRemoveGhost();
    assert.ok(hFallback.elements.get('ghost-local-status').textContent.includes('Fallback remove error'), 'remove error falls back to statusEl when feedback is absent');

    hFallback.backend.getGhostStatus = async () => { throw new Error('Fallback status error'); };
    await hFallback.exports.refreshGhostLocalUi();
    assert.ok(hFallback.elements.get('ghost-local-status').textContent.includes('Fallback status error'), 'status-fetch error falls back to statusEl when feedback is absent');

    console.log('PASS: single-region local model error routing and missing-feedback fallback');
  }

  // 10. Decision drift fixes: hide useBtn on install start, preserve canceled status, and consistent 171840224 fallback size
  {
    const h = createHarness({
      getDecisionStatus: async () => ({ installed: false, installing: false, running: false }),
    });
    h.exports.bindDecisionLocalButtons();
    await h.exports.refreshDecisionLocalUi();
    assert.ok(h.elements.get('decision-local-status').textContent.includes('163.9 MB'), 'Decision not-installed fallback size uses 171840224 (163.9 MB)');

    h.elements.get('btn-decision-use').hidden = false;
    await h.exports.startDecisionInstall();
    assert.strictEqual(h.elements.get('btn-decision-use').hidden, true, 'startDecisionInstall hides btn-decision-use');

    await h.window.__onDecisionInstall('', 'model', 'canceled', 0, 0, '');
    assert.strictEqual(
      h.elements.get('decision-local-status').textContent,
      I18N.en.localDownloadCanceled,
      '__onDecisionInstall canceled preserves localized canceled status'
    );

    h.elements.get('btn-decision-remove').click();
    const promptEl = findByClass(h.elements.get('decision-local-feedback'), 'model-remove-confirm-msg');
    assert.ok(promptEl && promptEl.textContent.includes('163.9 MB'), 'Decision remove confirm fallback size uses 171840224 (163.9 MB)');
    console.log('PASS: Decision drift fixes (useBtn hide, cancel preserveStatus, 171840224 fallback size)');
  }

  console.log('All ghost_decision_lifecycle tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
