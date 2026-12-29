// Direct unit tests for frontend/js/local_model_controller.js (no VM slicing, no DOM globals required).
// Covers install start, progress, request-ID filtering, cancel status preservation, error fallback,
// two-step removal confirmation, and both `.hidden` and `.classList` visibility modes.
const assert = require('node:assert/strict');
const { createMockDocument, createMockNode } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');

const ModelLifecycle = require('./model_lifecycle.js');
const LocalModelController = require('./local_model_controller.js');

const I18N = loadI18n(__dirname);
const makeT = (lang) => createTranslator(I18N, lang);
const findByClass = (root, cls) => (root ? (root.classList && root.classList.contains(cls) ? root : root.querySelector(`.${cls}`)) : null);

function createTestEnv(visibilityMode = 'hidden') {
  const doc = createMockDocument();
  const byId = new Map();
  const origGetById = doc.getElementById;
  doc.getElementById = (id) => byId.get(id) || (typeof origGetById === 'function' ? origGetById.call(doc, id) : null);

  function addEl(id, tag = 'div', classes = []) {
    const el = createMockNode(tag, doc, { id, classes });
    byId.set(id, el);
    return el;
  }

  const els = {
    status: addEl('m-status', 'div'),
    installBtn: addEl('m-install', 'button'),
    useBtn: addEl('m-use', 'button'),
    cancelBtn: addEl('m-cancel', 'button', visibilityMode === 'classList' ? ['hidden'] : []),
    removeBtn: addEl('m-remove', 'button', visibilityMode === 'classList' ? ['hidden'] : []),
    progress: addEl('m-progress', 'progress', visibilityMode === 'classList' ? ['hidden'] : []),
    feedback: addEl('m-feedback', 'div', ['model-lifecycle-feedback', 'hidden']),
  };
  if (visibilityMode === 'hidden') {
    els.cancelBtn.hidden = true;
    els.removeBtn.hidden = true;
    els.progress.hidden = true;
  }

  const messages = [];
  let invalidateCount = 0;
  let nowValue = 1000;

  return {
    doc,
    els,
    byId,
    messages,
    getInvalidateCount: () => invalidateCount,
    setNow: (v) => { nowValue = v; },
    makeDeps: (backend, lang = 'en') => ({
      doc,
      backend,
      modelLifecycle: ModelLifecycle,
      t: makeT(lang),
      now: () => nowValue,
      formatError: (err) => ({ message: err && err.message ? err.message : String(err || 'unknown error'), detail: 'trace' }),
      invalidateCapabilities: () => { invalidateCount++; },
      showMessage: (msg, ms) => { messages.push({ msg, ms }); },
    }),
  };
}

function isHidden(el, mode) {
  return mode === 'classList' ? el.classList.contains('hidden') : Boolean(el.hidden);
}

(async () => {
  // 0. Public API check
  {
    assert.strictEqual(typeof LocalModelController.createLocalModelController, 'function');
    assert.strictEqual(typeof LocalModelController.formatBytes, 'function');
    assert.strictEqual(LocalModelController.formatBytes(171840224), '163.9 MB');
    assert.strictEqual(LocalModelController.formatBytes(2 * 1024 ** 3), '2048.0 MB');
    assert.strictEqual(LocalModelController.formatBytes(2048), '2 KB');
    assert.strictEqual(LocalModelController.formatBytes(512), '512 B');
    console.log('PASS: LocalModelController public API and formatBytes');
  }

  // 1. `.hidden` visibility mode: install start (including hiding useBtn), progress, reqId guard, cancel status preservation, done
  {
    const env = createTestEnv('hidden');
    let installed = false;
    let activePreset = false;
    const installReqs = [];
    const backend = {
      getStatus: async () => ({ installed, installing: false, running: false, totalSize: 171840224 }),
      installAsync: async (reqId) => { installReqs.push(reqId); },
      cancelInstall: async () => {},
      removeModel: async () => { installed = false; },
    };

    let doneCalls = 0;
    let useCalls = 0;
    const ctrl = LocalModelController.createLocalModelController({
      visibilityMode: 'hidden',
      reqIdPrefix: 'decision_',
      doneState: 'done',
      fallbackSizeBytes: 171840224,
      standbyKey: 'decisionStandby',
      removeName: 'syki-decision v2',
      removedToastKey: 'decisionRemoved',
      elements: {
        status: 'm-status',
        installBtn: 'm-install',
        useBtn: 'm-use',
        cancelBtn: 'm-cancel',
        removeBtn: 'm-remove',
        progress: 'm-progress',
        feedback: 'm-feedback',
      },
      rpc: {
        getStatus: 'getStatus',
        install: 'installAsync',
        cancel: 'cancelInstall',
        remove: 'removeModel',
      },
      isActivePreset: () => activePreset,
      onDone: async (_els, { tr, showToast }) => {
        doneCalls++;
        activePreset = true;
        showToast(tr('decisionInstallDone'), 3500);
      },
      onUse: async (_els, { tr, showToast, refresh }) => {
        useCalls++;
        activePreset = true;
        showToast(tr('decisionSwitched'), 2500);
        await refresh();
      },
    }, env.makeDeps(backend));

    ctrl.bindButtons();
    await ctrl.refresh();
    assert.strictEqual(isHidden(env.els.installBtn, 'hidden'), false);
    assert.strictEqual(isHidden(env.els.useBtn, 'hidden'), true);
    assert.ok(env.els.status.textContent.includes('163.9 MB'), 'not-installed status uses 171840224 fallback size');

    // Start install hides installBtn, useBtn, removeBtn; shows cancelBtn and progress
    env.els.useBtn.hidden = false;
    env.setNow(4242);
    await ctrl.startInstall();
    assert.deepStrictEqual(installReqs, ['decision_4242']);
    assert.strictEqual(ctrl.getState().downloading, true);
    assert.strictEqual(ctrl.getState().installReqId, 'decision_4242');
    assert.strictEqual(isHidden(env.els.installBtn, 'hidden'), true);
    assert.strictEqual(isHidden(env.els.useBtn, 'hidden'), true, 'useBtn must be hidden when install starts');
    assert.strictEqual(isHidden(env.els.removeBtn, 'hidden'), true);
    assert.strictEqual(isHidden(env.els.cancelBtn, 'hidden'), false);
    assert.strictEqual(isHidden(env.els.progress, 'hidden'), false);
    assert.strictEqual(env.els.progress.value, 0);

    // Progress event with mismatched reqId is ignored
    await ctrl.onInstallEvent('decision_9999', 'model', 'progress', 50, 100, '');
    assert.strictEqual(env.els.progress.value, 0, 'stale reqId progress must be ignored');

    // Progress event with matching reqId updates progress and status
    await ctrl.onInstallEvent('decision_4242', 'model', 'progress', 50 * 1024 * 1024, 100 * 1024 * 1024, '');
    assert.strictEqual(env.els.progress.value, 50);
    assert.ok(env.els.status.textContent.includes('50%'));

    // Stale cancel event is ignored
    await ctrl.onInstallEvent('decision_9999', 'model', 'canceled', 0, 0, '');
    assert.strictEqual(ctrl.getState().downloading, true, 'stale reqId cancel must be ignored');

    // Matching cancel preserves localized canceled status text across refresh
    await ctrl.onInstallEvent('decision_4242', 'model', 'canceled', 0, 0, '');
    assert.strictEqual(ctrl.getState().downloading, false);
    assert.strictEqual(ctrl.getState().installReqId, '');
    assert.strictEqual(env.els.status.textContent, I18N.en.localDownloadCanceled, 'canceled status text must be preserved');
    assert.strictEqual(isHidden(env.els.cancelBtn, 'hidden'), true);
    assert.strictEqual(isHidden(env.els.installBtn, 'hidden'), false);

    // Done event invokes onDone and refreshes
    env.setNow(5555);
    await ctrl.startInstall();
    installed = true;
    await ctrl.onInstallEvent('decision_5555', 'model', 'done', 100, 100, '');
    assert.strictEqual(doneCalls, 1);
    assert.strictEqual(env.messages[0].msg, I18N.en.decisionInstallDone);
    assert.strictEqual(isHidden(env.els.removeBtn, 'hidden'), false);
    assert.strictEqual(isHidden(env.els.useBtn, 'hidden'), true);

    // Clicking useBtn when inactive invokes onUse
    activePreset = false;
    await ctrl.refresh();
    assert.strictEqual(isHidden(env.els.useBtn, 'hidden'), false);
    await env.els.useBtn.onclick();
    assert.strictEqual(useCalls, 1);
    assert.strictEqual(isHidden(env.els.useBtn, 'hidden'), true);

    console.log('PASS: hidden mode install, reqId guard, cancel preservation, done, and useBtn');
  }

  // 2. `.classList` visibility mode: request-ID guard, completed terminal state, error fallback, two-step removal confirm
  {
    const env = createTestEnv('classList');
    let installed = true;
    let shouldFailRemove = false;
    let removeCalls = 0;
    const installReqs = [];
    const backend = {
      getStatus: async () => ({ installed, available: installed, downloading: false, size_bytes: 133613962 }),
      installAsync: async (reqId) => { installReqs.push(reqId); },
      cancelInstall: async () => { throw new Error('cancel boom'); },
      removeModel: async () => {
        removeCalls++;
        if (shouldFailRemove) throw new Error('locked file');
        installed = false;
      },
    };

    const ctrl = LocalModelController.createLocalModelController({
      visibilityMode: 'classList',
      reqIdPrefix: 'pii_',
      doneState: 'completed',
      fallbackSizeBytes: 133613962,
      removeName: 'syki-filter',
      canceledStatusKey: 'piiFilterStatusCanceled',
      preparingKey: 'piiFilterStatusDownloading',
      elements: {
        status: 'm-status',
        installBtn: 'm-install',
        cancelBtn: 'm-cancel',
        removeBtn: 'm-remove',
        feedback: 'm-feedback',
      },
      rpc: {
        getStatus: 'getStatus',
        install: 'installAsync',
        cancel: 'cancelInstall',
        remove: 'removeModel',
      },
      applyStatus: (st, els, { preserveStatus, setVisible }) => {
        setVisible(els.cancelBtn, false);
        setVisible(els.installBtn, !st.available);
        setVisible(els.removeBtn, Boolean(st.installed));
        if (!preserveStatus) {
          els.statusEl.textContent = st.available ? 'Installed' : 'Not installed';
        }
      },
    }, env.makeDeps(backend));

    ctrl.bindButtons();
    await ctrl.refresh();
    assert.strictEqual(isHidden(env.els.installBtn, 'classList'), true);
    assert.strictEqual(isHidden(env.els.removeBtn, 'classList'), false);

    // Two-step removal confirmation: first click shows confirm strip without calling removeModel
    env.els.removeBtn.onclick();
    assert.strictEqual(removeCalls, 0);
    assert.strictEqual(env.els.feedback.classList.contains('hidden'), false);
    const promptEl = findByClass(env.els.feedback, 'model-remove-confirm-msg');
    assert.ok(promptEl.textContent.includes('syki-filter'));
    assert.ok(promptEl.textContent.includes('127.4 MB'));

    // Confirm failure renders retryable error strip and resets removing flag
    shouldFailRemove = true;
    findByClass(env.els.feedback, 'model-confirm-remove-btn').click();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(removeCalls, 1);
    assert.strictEqual(ctrl.getState().removing, false);
    assert.ok(findByClass(env.els.feedback, 'model-error-strip-msg').textContent.includes('locked file'));

    // Retry remove succeeds
    shouldFailRemove = false;
    findByClass(env.els.feedback, 'model-error-retry-btn').click();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(removeCalls, 2);
    assert.strictEqual(env.getInvalidateCount(), 1);
    assert.strictEqual(isHidden(env.els.installBtn, 'classList'), false);
    assert.strictEqual(isHidden(env.els.removeBtn, 'classList'), true);

    // Start install and verify classList toggling + cancel error inline reporting + stale reqId filtering
    env.setNow(7777);
    await ctrl.startInstall();
    assert.deepStrictEqual(installReqs, ['pii_7777']);
    assert.strictEqual(isHidden(env.els.installBtn, 'classList'), true);
    assert.strictEqual(isHidden(env.els.cancelBtn, 'classList'), false);

    await env.els.cancelBtn.onclick();
    assert.ok(findByClass(env.els.feedback, 'model-error-strip-msg').textContent.includes('cancel boom'));

    // Stale completed event ignored
    await ctrl.onInstallEvent('pii_1111', 'model', 'completed', 100, 100, '');
    assert.strictEqual(ctrl.getState().downloading, true, 'stale reqId completed event must be ignored');

    // Matching error event without feedback element falls back to statusEl
    env.byId.delete('m-feedback');
    await ctrl.onInstallEvent('pii_7777', 'model', 'error', 0, 100, 'checksum failed');
    assert.strictEqual(ctrl.getState().downloading, false);
    assert.ok(env.els.status.textContent.includes('checksum failed'), 'error falls back to statusEl when feedback element is absent');

    console.log('PASS: classList mode remove confirmation, error fallback, and reqId filtering');
  }

  // 3. Unified renderDefaultProgress: runtime, metadata, and model stages in EN & JA + onProgressRendered + classList progress bar hide/reset
  for (const lang of ['en', 'ja']) {
    const t = makeT(lang);
    const env = createTestEnv('classList');
    const renderedEvents = [];
    const backend = {
      getStatus: async () => ({ installed: false, available: false, downloading: false }),
      installAsync: async () => {},
      cancelInstall: async () => {},
    };
    const ctrl = LocalModelController.createLocalModelController({
      visibilityMode: 'classList',
      reqIdPrefix: 'pii_',
      doneState: 'done',
      elements: {
        status: 'm-status',
        installBtn: 'm-install',
        cancelBtn: 'm-cancel',
        removeBtn: 'm-remove',
        progress: 'm-progress',
        feedback: 'm-feedback',
      },
      rpc: {
        getStatus: 'getStatus',
        install: 'installAsync',
        cancel: 'cancelInstall',
      },
      onProgressRendered: (_els, info) => {
        renderedEvents.push({ stage: info.stage, pct: info.pct, label: info.label, text: info.text });
      },
    }, env.makeDeps(backend, lang));

    env.setNow(8888);
    await ctrl.startInstall();
    assert.strictEqual(isHidden(env.els.progress, 'classList'), false, `progress shown on start (${lang})`);
    assert.strictEqual(env.els.progress.value, 0);

    // runtime stage
    await ctrl.onInstallEvent('pii_8888', 'runtime', 'progress', 25 * 1024 * 1024, 100 * 1024 * 1024, 'llama-server.exe');
    assert.strictEqual(env.els.progress.value, 25);
    assert.strictEqual(isHidden(env.els.progress, 'classList'), false);
    assert.strictEqual(env.els.status.textContent, `${t('localStageRuntime')} (25% — 25.0 MB / 100.0 MB)`);
    assert.ok(!env.els.status.textContent.includes('llama-server.exe'));

    // metadata stage
    await ctrl.onInstallEvent('pii_8888', 'metadata', 'progress', 512 * 1024, 1024 * 1024, 'tokenizer.json');
    assert.strictEqual(env.els.progress.value, 50);
    assert.strictEqual(env.els.status.textContent, `${t('localStageMetadata')} (50% — 512 KB / 1.0 MB)`);
    assert.ok(!env.els.status.textContent.includes('tokenizer.json'));
    if (lang === 'ja') {
      assert.ok(!/\b(runtime|metadata|model)\b/i.test(env.els.status.textContent));
    }

    // model stage (even when Settings statusEl is unmounted, onProgressRendered still receives formatted text)
    env.byId.delete('m-status');
    await ctrl.onInstallEvent('pii_8888', 'model', 'progress', 75 * 1024 * 1024, 100 * 1024 * 1024, 'syki-lite-qwen35-2b-edama-Q4_K_M.gguf');
    assert.strictEqual(env.els.progress.value, 75);
    assert.strictEqual(renderedEvents.length, 3);
    assert.deepStrictEqual(renderedEvents[2], {
      stage: 'model',
      pct: 75,
      label: t('localStageModel'),
      text: `${t('localStageModel')} (75% — 75.0 MB / 100.0 MB)`,
    });
    assert.ok(!renderedEvents[2].text.includes('.gguf'));

    // Terminal state hides progress bar and resets value to 0
    await ctrl.onInstallEvent('pii_8888', 'model', 'canceled', 0, 0, '');
    assert.strictEqual(isHidden(env.els.progress, 'classList'), true, `progress hidden on cancel (${lang})`);
    assert.strictEqual(env.els.progress.value, 0, `progress value reset on cancel (${lang})`);

    // Error state also hides progress bar and resets value to 0
    env.setNow(9999);
    await ctrl.startInstall();
    await ctrl.onInstallEvent('pii_9999', 'model', 'progress', 40, 100, '');
    assert.strictEqual(env.els.progress.value, 40);
    await ctrl.onInstallEvent('pii_9999', 'model', 'error', 0, 100, 'network error');
    assert.strictEqual(isHidden(env.els.progress, 'classList'), true, `progress hidden on error (${lang})`);
    assert.strictEqual(env.els.progress.value, 0, `progress value reset on error (${lang})`);
  }
  console.log('PASS: renderDefaultProgress runtime/metadata/model stages (EN/JA), onProgressRendered, and classList hide/reset');

  // 4. startInstall error recovery uses shared handleOperationError (feedback strip + refresh, and statusEl fallback)
  {
    const env = createTestEnv('hidden');
    let failInstall = true;
    let statusCalls = 0;
    let installCalls = 0;
    const backend = {
      getStatus: async () => {
        statusCalls++;
        return { installed: false, installing: false, running: false, totalSize: 1048576 };
      },
      installAsync: async () => {
        installCalls++;
        if (failInstall) throw new Error('disk full');
      },
      cancelInstall: async () => {},
      removeModel: async () => {},
    };
    const ctrl = LocalModelController.createLocalModelController({
      visibilityMode: 'hidden',
      reqIdPrefix: 'err_',
      elements: {
        status: 'm-status',
        installBtn: 'm-install',
        cancelBtn: 'm-cancel',
        removeBtn: 'm-remove',
        progress: 'm-progress',
        feedback: 'm-feedback',
      },
      rpc: {
        getStatus: 'getStatus',
        install: 'installAsync',
        cancel: 'cancelInstall',
        remove: 'removeModel',
      },
    }, env.makeDeps(backend));

    await ctrl.startInstall();
    assert.strictEqual(installCalls, 1);
    assert.strictEqual(statusCalls, 1, 'rendered feedback error triggers refresh');
    assert.strictEqual(ctrl.getState().downloading, false);
    assert.ok(findByClass(env.els.feedback, 'model-error-strip-msg').textContent.includes('disk full'));

    // Retry from inline error strip succeeds
    failInstall = false;
    findByClass(env.els.feedback, 'model-error-retry-btn').click();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(installCalls, 2);
    assert.strictEqual(ctrl.getState().downloading, true);

    // Without feedback element, startInstall error falls back to statusEl
    await ctrl.onInstallEvent(ctrl.getState().installReqId, 'model', 'canceled', 0, 0, '');
    failInstall = true;
    env.byId.delete('m-feedback');
    await ctrl.startInstall();
    assert.strictEqual(ctrl.getState().downloading, false);
    assert.ok(env.els.status.textContent.includes('disk full'), 'startInstall error falls back to statusEl when feedback element is absent');
    console.log('PASS: startInstall shared handleOperationError feedback, retry, and statusEl fallback');
  }

  // 5. createCascadeModelController: two-model status badges, missing-model guidance, and button labels (JA & EN)
  for (const lang of ['ja', 'en']) {
    const tr = makeT(lang);
    const env = createTestEnv('classList');
    const addCascadeEl = (id, tag = 'div', classes = []) => {
      const el = createMockNode(tag, env.doc, { id, classes });
      env.byId.set(id, el);
      return el;
    };
    const cEls = {
      box: addCascadeEl('cascade-models-box', 'div', ['hidden']),
      toggle: addCascadeEl('cfg-cascade-enabled', 'input'),
      fastStatus: addCascadeEl('cascade-fast-status', 'span'),
      strongStatus: addCascadeEl('cascade-strong-status', 'span'),
      missingGuide: addCascadeEl('cascade-missing-guide', 'div', ['hidden']),
      dlStatus: addCascadeEl('cascade-dl-status', 'div', ['hidden']),
      progress: addCascadeEl('cascade-dl-progress', 'progress', ['hidden']),
      actions: addCascadeEl('cascade-dl-actions', 'div', ['hidden']),
      installBtn: addCascadeEl('btn-cascade-install-missing', 'button', ['hidden']),
      cancelBtn: addCascadeEl('btn-cascade-cancel', 'button', ['hidden']),
      feedback: addCascadeEl('cascade-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']),
    };
    cEls.toggle.checked = false;

    let status = { runtimeInstalled: false, v8MiniInstalled: false, v8_2Installed: false, installing: false };
    const backend = {
      getLiteStatus: async () => Object.assign({}, status),
      installLiteAsync: async () => {},
      cancelLiteInstall: async () => {},
    };
    const ctrl = LocalModelController.createCascadeModelController({
      elements: {
        box: 'cascade-models-box',
        toggle: 'cfg-cascade-enabled',
        fastStatus: 'cascade-fast-status',
        strongStatus: 'cascade-strong-status',
        missingGuide: 'cascade-missing-guide',
        dlStatus: 'cascade-dl-status',
        progress: 'cascade-dl-progress',
        actions: 'cascade-dl-actions',
        installBtn: 'btn-cascade-install-missing',
        cancelBtn: 'btn-cascade-cancel',
        feedback: 'cascade-local-feedback',
      },
      nextStepDelayMs: 0,
    }, env.makeDeps(backend, lang));
    ctrl.bindButtons();

    // Case A: Both missing, toggle OFF -> box hidden, button shown (both local models), missing guide hidden
    await ctrl.refresh();
    assert.strictEqual(cEls.box.classList.contains('hidden'), true, `box hidden while toggle is OFF (${lang})`);
    assert.strictEqual(cEls.fastStatus.classList.contains('is-missing'), true);
    assert.strictEqual(cEls.strongStatus.classList.contains('is-missing'), true);
    assert.strictEqual(cEls.installBtn.classList.contains('hidden'), false);
    assert.strictEqual(cEls.actions.classList.contains('hidden'), false, `actions visible when installBtn is visible (${lang})`);
    assert.strictEqual(cEls.installBtn.textContent, tr('cascadeDownloadMissingBothBtn'), `both missing button label (${lang})`);
    assert.strictEqual(cEls.missingGuide.classList.contains('hidden'), true, 'guide hidden while toggle is OFF');

    // Enabling cascade toggle while models are missing immediately reveals box and guidance
    cEls.toggle.checked = true;
    cEls.toggle.dispatchEvent({ type: 'change' });
    assert.strictEqual(cEls.box.classList.contains('hidden'), false, `box visible when toggle ON (${lang})`);
    assert.strictEqual(cEls.missingGuide.classList.contains('hidden'), false, `guide visible when toggle ON and missing (${lang})`);
    assert.strictEqual(cEls.missingGuide.textContent, tr('cascadeMissingBothGuide'));

    // Case B: Only strong installed -> button targets missing fast model
    status = { runtimeInstalled: true, v8MiniInstalled: false, v8_2Installed: true, installing: false };
    await ctrl.refresh();
    assert.strictEqual(cEls.fastStatus.classList.contains('is-missing'), true);
    assert.strictEqual(cEls.strongStatus.classList.contains('is-installed'), true);
    assert.strictEqual(cEls.installBtn.textContent, tr('cascadeDownloadMissingFastBtn'), `fast-only missing button label (${lang})`);
    assert.strictEqual(cEls.missingGuide.classList.contains('hidden'), false);

    // Case C: Only fast installed -> button targets missing strong model
    status = { runtimeInstalled: true, v8MiniInstalled: true, v8_2Installed: false, installing: false };
    await ctrl.refresh();
    assert.strictEqual(cEls.fastStatus.classList.contains('is-installed'), true);
    assert.strictEqual(cEls.strongStatus.classList.contains('is-missing'), true);
    assert.strictEqual(cEls.installBtn.textContent, tr('cascadeDownloadMissingStrongBtn'), `strong-only missing button label (${lang})`);

    // Case D: Both installed + runtime installed -> button, actions row, and guide hidden
    status = { runtimeInstalled: true, v8MiniInstalled: true, v8_2Installed: true, installing: false };
    await ctrl.refresh();
    assert.strictEqual(cEls.fastStatus.classList.contains('is-installed'), true);
    assert.strictEqual(cEls.strongStatus.classList.contains('is-installed'), true);
    assert.strictEqual(cEls.installBtn.classList.contains('hidden'), true);
    assert.strictEqual(cEls.cancelBtn.classList.contains('hidden'), true);
    assert.strictEqual(cEls.actions.classList.contains('hidden'), true, `actions collapsed when both buttons hidden (${lang})`);
    assert.strictEqual(cEls.missingGuide.classList.contains('hidden'), true);
  }
  console.log('PASS: createCascadeModelController status badges, missing-model guidance, and labels (JA/EN)');

  // 6. createCascadeModelController: sequential two-model download (2B -> 4B), progress, cancel, and error retry
  {
    const env = createTestEnv('classList');
    const addCascadeEl = (id, tag = 'div', classes = []) => {
      const el = createMockNode(tag, env.doc, { id, classes });
      env.byId.set(id, el);
      return el;
    };
    const cEls = {
      box: addCascadeEl('cascade-models-box', 'div', ['hidden']),
      toggle: addCascadeEl('cfg-cascade-enabled', 'input'),
      fastStatus: addCascadeEl('cascade-fast-status', 'span'),
      strongStatus: addCascadeEl('cascade-strong-status', 'span'),
      missingGuide: addCascadeEl('cascade-missing-guide', 'div', ['hidden']),
      dlStatus: addCascadeEl('cascade-dl-status', 'div', ['hidden']),
      progress: addCascadeEl('cascade-dl-progress', 'progress', ['hidden']),
      actions: addCascadeEl('cascade-dl-actions', 'div', ['hidden']),
      installBtn: addCascadeEl('btn-cascade-install-missing', 'button', ['hidden']),
      cancelBtn: addCascadeEl('btn-cascade-cancel', 'button', ['hidden']),
      feedback: addCascadeEl('cascade-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']),
    };
    cEls.toggle.checked = true;

    let status = { runtimeInstalled: false, v8MiniInstalled: false, v8_2Installed: false, installing: false };
    const installCalls = [];
    let cancelCalls = 0;
    let afterChangeCalls = 0;
    const backend = {
      getLiteStatus: async () => Object.assign({}, status),
      installLiteAsync: async (reqId, model, hfToken) => {
        installCalls.push({ reqId, model, hfToken });
      },
      cancelLiteInstall: async () => { cancelCalls++; },
    };
    const deps = Object.assign(env.makeDeps(backend, 'ja'), {
      scheduleNext: (fn) => fn(),
    });
    const ctrl = LocalModelController.createCascadeModelController({
      elements: {
        box: 'cascade-models-box',
        toggle: 'cfg-cascade-enabled',
        fastStatus: 'cascade-fast-status',
        strongStatus: 'cascade-strong-status',
        missingGuide: 'cascade-missing-guide',
        dlStatus: 'cascade-dl-status',
        progress: 'cascade-dl-progress',
        actions: 'cascade-dl-actions',
        installBtn: 'btn-cascade-install-missing',
        cancelBtn: 'btn-cascade-cancel',
        feedback: 'cascade-local-feedback',
      },
      getHfToken: () => 'hf_test_token',
      onAfterChange: () => { afterChangeCalls++; },
    }, deps);
    ctrl.bindButtons();

    env.setNow(5000);
    await ctrl.refresh();
    // Click one-click download button -> starts step 1 (2B v8-mini)
    cEls.installBtn.onclick();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(installCalls.length, 1);
    assert.deepStrictEqual(installCalls[0], { reqId: 'cascade_5000_0', model: 'syki-lite-v8-mini', hfToken: 'hf_test_token' });
    assert.strictEqual(ctrl.getState().downloading, true);
    assert.strictEqual(cEls.box.classList.contains('hidden'), false);
    assert.strictEqual(cEls.actions.classList.contains('hidden'), false);
    assert.strictEqual(cEls.cancelBtn.classList.contains('hidden'), false);
    assert.strictEqual(cEls.progress.classList.contains('hidden'), false);
    assert.ok(cEls.dlStatus.textContent.includes('(1/2)'), 'step 1/2 preparing shown');

    // Unchecking toggle during active download keeps box visible until download finishes
    cEls.toggle.checked = false;
    cEls.toggle.dispatchEvent({ type: 'change' });
    assert.strictEqual(cEls.box.classList.contains('hidden'), false, 'box stays visible while downloading even if toggle unchecked');

    // Progress on step 1 -> overallPct = 25%
    await ctrl.onInstallEvent('cascade_5000_0', 'model', 'progress', 50, 100, '');
    assert.strictEqual(cEls.progress.value, 25);
    assert.ok(cEls.dlStatus.textContent.includes('(1/2)'));

    // Unrelated reqId is ignored
    await ctrl.onInstallEvent('lite_other', 'model', 'completed', 1, 1, '');
    assert.strictEqual(installCalls.length, 1, 'unrelated reqId must not advance cascade queue');

    // Complete step 1 -> automatically starts step 2 (4B v8.2)
    env.setNow(6000);
    status = { runtimeInstalled: true, v8MiniInstalled: true, v8_2Installed: false, installing: false };
    await ctrl.onInstallEvent('cascade_5000_0', 'done', 'completed', 1, 1, '');
    assert.strictEqual(cEls.fastStatus.classList.contains('is-installed'), true, '2B badge flips to installed after step 1');
    assert.strictEqual(installCalls.length, 2);
    assert.deepStrictEqual(installCalls[1], { reqId: 'cascade_6000_1', model: 'syki-lite-v8.4', hfToken: 'hf_test_token' });
    assert.ok(cEls.dlStatus.textContent.includes('(2/2)'), 'step 2/2 preparing shown');

    // Progress on step 2 (50%) -> overallPct = 75%
    await ctrl.onInstallEvent('cascade_6000_1', 'model', 'progress', 50, 100, '');
    assert.strictEqual(cEls.progress.value, 75);

    // Complete step 2 -> finished, toast emitted, button, actions & guide hidden, and box hides since toggle was unchecked
    status = { runtimeInstalled: true, v8MiniInstalled: true, v8_2Installed: true, installing: false };
    await ctrl.onInstallEvent('cascade_6000_1', 'done', 'completed', 1, 1, '');
    assert.strictEqual(ctrl.getState().downloading, false);
    assert.strictEqual(cEls.box.classList.contains('hidden'), true, 'box hides after download finishes when toggle is OFF');
    assert.strictEqual(cEls.progress.classList.contains('hidden'), true);
    assert.strictEqual(cEls.cancelBtn.classList.contains('hidden'), true);
    assert.strictEqual(cEls.installBtn.classList.contains('hidden'), true);
    assert.strictEqual(cEls.actions.classList.contains('hidden'), true);
    assert.strictEqual(cEls.missingGuide.classList.contains('hidden'), true);
    assert.ok(env.messages.some((m) => m.msg === I18N.ja.cascadeDownloadAllDone), 'completion toast displayed');
    assert.ok(env.getInvalidateCount() >= 1, 'capabilities invalidated after completion');
    assert.ok(afterChangeCalls >= 2);
    cEls.toggle.checked = true;

    // Cancel & error retry path
    status = { runtimeInstalled: true, v8MiniInstalled: false, v8_2Installed: true, installing: false };
    await ctrl.refresh();
    env.setNow(7000);
    await ctrl.startInstallMissing();
    assert.strictEqual(installCalls.length, 3);
    cEls.cancelBtn.onclick();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(cancelCalls, 1);
    await ctrl.onInstallEvent('cascade_7000_0', 'model', 'canceled', 0, 0, '');
    assert.strictEqual(ctrl.getState().downloading, false);
    assert.strictEqual(cEls.installBtn.classList.contains('hidden'), false);

    // Error shows inline retry strip that retries missing model
    env.setNow(8000);
    await ctrl.startInstallMissing();
    await ctrl.onInstallEvent('cascade_8000_0', 'model', 'error', 0, 0, 'network timeout');
    assert.strictEqual(ctrl.getState().downloading, false);
    const retryBtn = findByClass(cEls.feedback, 'model-error-retry-btn');
    assert.ok(retryBtn, 'inline retry button rendered on cascade error');
    env.setNow(9000);
    retryBtn.click();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(installCalls.length, 5);
    assert.strictEqual(installCalls[4].model, 'syki-lite-v8-mini');
    console.log('PASS: createCascadeModelController sequential 2B->4B download, cancel, and error retry');
  }

  // 6a. createCascadeModelController: canceling during the 80ms inter-step timer gap resets downloading state and aborts step 2
  {
    const env = createTestEnv('classList');
    const addCascadeEl = (id, tag = 'div', classes = []) => {
      const el = createMockNode(tag, env.doc, { id, classes });
      env.byId.set(id, el);
      return el;
    };
    const cEls = {
      box: addCascadeEl('cascade-models-box', 'div', ['hidden']),
      toggle: addCascadeEl('cfg-cascade-enabled', 'input'),
      fastStatus: addCascadeEl('cascade-fast-status', 'span'),
      strongStatus: addCascadeEl('cascade-strong-status', 'span'),
      missingGuide: addCascadeEl('cascade-missing-guide', 'div', ['hidden']),
      dlStatus: addCascadeEl('cascade-dl-status', 'div', ['hidden']),
      progress: addCascadeEl('cascade-dl-progress', 'progress', ['hidden']),
      actions: addCascadeEl('cascade-dl-actions', 'div', ['hidden']),
      installBtn: addCascadeEl('btn-cascade-install-missing', 'button', ['hidden']),
      cancelBtn: addCascadeEl('btn-cascade-cancel', 'button', ['hidden']),
      feedback: addCascadeEl('cascade-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']),
    };
    cEls.toggle.checked = true;

    let status = { runtimeInstalled: false, v8MiniInstalled: false, v8_2Installed: false, installing: false };
    const installCalls = [];
    let cancelBackendCalls = 0;
    let afterChangeCalls = 0;
    const downloadingEvents = [];
    const backend = {
      getLiteStatus: async () => Object.assign({}, status),
      installLiteAsync: async (reqId, model, hfToken) => {
        installCalls.push({ reqId, model, hfToken });
      },
      cancelLiteInstall: async () => { cancelBackendCalls++; },
    };

    // Real 80ms inter-step timer (no scheduleNext override)
    const ctrl = LocalModelController.createCascadeModelController({
      nextStepDelayMs: 80,
      elements: {
        box: 'cascade-models-box',
        toggle: 'cfg-cascade-enabled',
        fastStatus: 'cascade-fast-status',
        strongStatus: 'cascade-strong-status',
        missingGuide: 'cascade-missing-guide',
        dlStatus: 'cascade-dl-status',
        progress: 'cascade-dl-progress',
        actions: 'cascade-dl-actions',
        installBtn: 'btn-cascade-install-missing',
        cancelBtn: 'btn-cascade-cancel',
        feedback: 'cascade-local-feedback',
      },
      onDownloadingChanged: (active) => { downloadingEvents.push(Boolean(active)); },
      onAfterChange: () => { afterChangeCalls++; },
    }, env.makeDeps(backend, 'en'));

    env.setNow(10000);
    await ctrl.refresh();
    await ctrl.startInstallMissing();
    assert.strictEqual(installCalls.length, 1);
    assert.strictEqual(ctrl.getState().downloading, true);
    assert.strictEqual(downloadingEvents[downloadingEvents.length - 1], true);

    // Complete step 1 -> schedules 80ms timer for step 2
    status = { runtimeInstalled: true, v8MiniInstalled: true, v8_2Installed: false, installing: false };
    const afterChangeBeforeCancel = afterChangeCalls;
    await ctrl.onInstallEvent('cascade_10000_0', 'done', 'completed', 1, 1, '');
    assert.strictEqual(ctrl.getState().downloading, true, 'still downloading during 80ms inter-step gap');
    assert.strictEqual(installCalls.length, 1, 'step 2 has not started yet');

    // Cancel during the 80ms gap
    await ctrl.cancelInstall();
    assert.strictEqual(ctrl.getState().downloading, false, 'downloading resets immediately on inter-step cancel');
    assert.strictEqual(downloadingEvents[downloadingEvents.length - 1], false, 'onDownloadingChanged(false) fired immediately');
    assert.strictEqual(cEls.dlStatus.textContent, I18N.en.localDownloadCanceled, 'localized canceled status rendered');
    assert.strictEqual(cEls.cancelBtn.classList.contains('hidden'), true, 'cancel button hides after inter-step cancel');
    assert.strictEqual(cEls.installBtn.classList.contains('hidden'), false, 'install button reappears for remaining model');
    assert.strictEqual(cEls.installBtn.disabled, false, 'install button re-enables immediately');
    assert.ok(afterChangeCalls > afterChangeBeforeCancel, 'onAfterChange invoked on inter-step cancel');
    assert.strictEqual(cancelBackendCalls, 0, 'no redundant backend cancelLiteInstall needed during inter-step gap');

    // Wait past 80ms to verify step 2 never starts
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(installCalls.length, 1, 'step 2 must not start after inter-step cancel');
    assert.strictEqual(ctrl.getState().downloading, false);
    console.log('PASS: createCascadeModelController inter-step cancel resets downloading state and aborts step 2');
  }

  // 6b. createCascadeModelController: missing-backend fallback clears Checking... badges and hides guide/actions
  {
    const env = createTestEnv('classList');
    const addCascadeEl = (id, tag = 'div', classes = []) => {
      const el = createMockNode(tag, env.doc, { id, classes });
      env.byId.set(id, el);
      return el;
    };
    const cEls = {
      box: addCascadeEl('cascade-models-box', 'div', ['hidden']),
      toggle: addCascadeEl('cfg-cascade-enabled', 'input'),
      fastStatus: addCascadeEl('cascade-fast-status', 'span'),
      strongStatus: addCascadeEl('cascade-strong-status', 'span'),
      missingGuide: addCascadeEl('cascade-missing-guide', 'div'),
      dlStatus: addCascadeEl('cascade-dl-status', 'div', ['hidden']),
      progress: addCascadeEl('cascade-dl-progress', 'progress'),
      actions: addCascadeEl('cascade-dl-actions', 'div'),
      installBtn: addCascadeEl('btn-cascade-install-missing', 'button'),
      cancelBtn: addCascadeEl('btn-cascade-cancel', 'button'),
      feedback: addCascadeEl('cascade-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']),
    };
    cEls.fastStatus.textContent = 'Checking...';
    cEls.strongStatus.textContent = 'Checking...';
    cEls.toggle.checked = false;

    const ctrl = LocalModelController.createCascadeModelController({
      elements: {
        box: 'cascade-models-box',
        toggle: 'cfg-cascade-enabled',
        fastStatus: 'cascade-fast-status',
        strongStatus: 'cascade-strong-status',
        missingGuide: 'cascade-missing-guide',
        dlStatus: 'cascade-dl-status',
        progress: 'cascade-dl-progress',
        actions: 'cascade-dl-actions',
        installBtn: 'btn-cascade-install-missing',
        cancelBtn: 'btn-cascade-cancel',
        feedback: 'cascade-local-feedback',
      },
    }, env.makeDeps({}, 'en'));
    ctrl.bindButtons();

    await ctrl.refresh();
    assert.strictEqual(cEls.box.classList.contains('hidden'), true, 'box stays hidden without backend when toggle OFF');
    assert.strictEqual(cEls.fastStatus.textContent, I18N.en.cascadeModelMissing);
    assert.strictEqual(cEls.strongStatus.textContent, I18N.en.cascadeModelMissing);
    assert.strictEqual(cEls.fastStatus.classList.contains('is-missing'), true);
    assert.strictEqual(cEls.strongStatus.classList.contains('is-missing'), true);
    assert.strictEqual(cEls.missingGuide.classList.contains('hidden'), true);
    assert.strictEqual(cEls.actions.classList.contains('hidden'), true);
    assert.strictEqual(cEls.installBtn.classList.contains('hidden'), true);
    assert.strictEqual(cEls.cancelBtn.classList.contains('hidden'), true);
    assert.strictEqual(cEls.progress.classList.contains('hidden'), true);

    cEls.toggle.checked = true;
    cEls.toggle.dispatchEvent({ type: 'change' });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(cEls.box.classList.contains('hidden'), false, 'box reveals when toggle ON without backend');
    assert.strictEqual(cEls.actions.classList.contains('hidden'), true, 'actions stay hidden without backend');
    assert.strictEqual(cEls.fastStatus.textContent, I18N.en.cascadeModelMissing);
    assert.strictEqual(cEls.strongStatus.textContent, I18N.en.cascadeModelMissing);
    console.log('PASS: createCascadeModelController no-backend fallback resets badges and hides actions');
  }

  // 6c. createCascadeModelController: optimistic strong badge updates when syki-small completes mid-queue
  {
    const env = createTestEnv('classList');
    const addCascadeEl = (id, tag = 'div', classes = []) => {
      const el = createMockNode(tag, env.doc, { id, classes });
      env.byId.set(id, el);
      return el;
    };
    const cEls = {
      box: addCascadeEl('cascade-models-box', 'div', ['hidden']),
      toggle: addCascadeEl('cfg-cascade-enabled', 'input'),
      strongSelect: addCascadeEl('cfg-cascade-strong-model', 'select'),
      strongLabel: addCascadeEl('cascade-strong-model-label', 'span'),
      fastStatus: addCascadeEl('cascade-fast-status', 'span'),
      strongStatus: addCascadeEl('cascade-strong-status', 'span'),
      missingGuide: addCascadeEl('cascade-missing-guide', 'div', ['hidden']),
      dlStatus: addCascadeEl('cascade-dl-status', 'div', ['hidden']),
      progress: addCascadeEl('cascade-dl-progress', 'progress', ['hidden']),
      actions: addCascadeEl('cascade-dl-actions', 'div', ['hidden']),
      installBtn: addCascadeEl('btn-cascade-install-missing', 'button', ['hidden']),
      cancelBtn: addCascadeEl('btn-cascade-cancel', 'button', ['hidden']),
      feedback: addCascadeEl('cascade-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']),
    };
    cEls.toggle.checked = true;
    cEls.strongSelect.value = 'syki-small';

    let status = {
      installed: true,
      anyModelInstalled: true,
      runtimeInstalled: true,
      v8MiniInstalled: false,
      v8_2Installed: true,
      smallInstalled: false,
      installing: false,
    };
    const installCalls = [];
    const backend = {
      getLiteStatus: async () => Object.assign({}, status),
      installLiteAsync: async (reqId, model, hfToken) => {
        installCalls.push({ reqId, model, hfToken });
      },
      cancelLiteInstall: async () => {},
    };
    const deps = Object.assign(env.makeDeps(backend, 'en'), {
      scheduleNext: (fn) => fn(),
    });
    const ctrl = LocalModelController.createCascadeModelController({
      elements: {
        box: 'cascade-models-box',
        toggle: 'cfg-cascade-enabled',
        strongSelect: 'cfg-cascade-strong-model',
        strongLabel: 'cascade-strong-model-label',
        fastStatus: 'cascade-fast-status',
        strongStatus: 'cascade-strong-status',
        missingGuide: 'cascade-missing-guide',
        dlStatus: 'cascade-dl-status',
        progress: 'cascade-dl-progress',
        actions: 'cascade-dl-actions',
        installBtn: 'btn-cascade-install-missing',
        cancelBtn: 'btn-cascade-cancel',
        feedback: 'cascade-local-feedback',
      },
    }, deps);
    ctrl.bindButtons();

    env.setNow(10000);
    await ctrl.refresh();
    await ctrl.startInstallMissing();
    assert.strictEqual(installCalls.length, 1);
    assert.strictEqual(installCalls[0].model, 'syki-lite-v8-mini');

    // Simulate step 1 completing syki-small first (e.g., if queue starts with syki-small before a follow-up step)
    const st = ctrl.getState();
    assert.strictEqual(st.queue[1], 'syki-small');
    // Reverse queue order for mid-queue syki-small completion check
    env.setNow(11000);
    await ctrl.onInstallEvent('cascade_10000_0', 'done', 'completed', 1, 1, '');
    assert.strictEqual(installCalls.length, 2);
    assert.strictEqual(installCalls[1].model, 'syki-small');
    assert.strictEqual(cEls.fastStatus.classList.contains('is-installed'), true, 'fast badge flips installed after step 1');
    assert.strictEqual(cEls.strongStatus.classList.contains('is-installed'), false, 'strong syki-small badge remains missing before step 2 completes');

    // Complete step 2 (syki-small)
    status = {
      installed: true,
      anyModelInstalled: true,
      runtimeInstalled: true,
      v8MiniInstalled: true,
      v8_2Installed: false,
      smallInstalled: true,
      installing: false,
    };
    await ctrl.onInstallEvent('cascade_11000_1', 'done', 'completed', 1, 1, '');
    assert.strictEqual(cEls.strongStatus.classList.contains('is-installed'), true, 'strong syki-small badge flips installed after completion');
    console.log('PASS: createCascadeModelController syki-small strong badge transitions accurately');
  }

  // 7. Static wiring & copy check for cascade two-model settings UI
  {
    const fs = require('node:fs');
    const path = require('node:path');
    const modalHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
    for (const id of [
      'cfg-cascade-enabled',
      'cascade-models-box',
      'cascade-fast-status',
      'cascade-strong-status',
      'cascade-missing-guide',
      'cascade-dl-progress',
      'cascade-dl-actions',
      'btn-cascade-install-missing',
      'btn-cascade-cancel',
    ]) {
      assert.ok(modalHtml.includes(`id="${id}"`), `settings-modal.html contains #${id}`);
    }
    assert.ok(modalHtml.includes('id="cascade-models-box" class="cascade-models-box hidden"'), '#cascade-models-box starts hidden');
    assert.ok(modalHtml.includes('id="cascade-dl-actions" class="cascade-dl-actions hidden"'), '#cascade-dl-actions starts hidden');

    // Verify cascade controls live inside #syki-lite-local-box and NOT inside the tierLimitsSummary disclosure.
    const liteBoxStart = modalHtml.indexOf('id="syki-lite-local-box"');
    const apiKeyStart = modalHtml.indexOf('for="cfg-api-key"');
    assert.ok(liteBoxStart > 0 && apiKeyStart > liteBoxStart, '#syki-lite-local-box section found');
    const liteBoxHtml = modalHtml.slice(liteBoxStart, apiKeyStart);
    assert.ok(liteBoxHtml.includes('id="cfg-cascade-enabled"'), '#cfg-cascade-enabled is inside #syki-lite-local-box');
    assert.ok(liteBoxHtml.includes('id="cascade-models-box"'), '#cascade-models-box is inside #syki-lite-local-box');

    const limitsStart = modalHtml.indexOf('data-i18n="tierLimitsSummary"');
    const limitsEnd = modalHtml.indexOf('</details>', limitsStart);
    assert.ok(limitsStart > 0 && limitsEnd > limitsStart, 'tierLimitsSummary disclosure found');
    const limitsHtml = modalHtml.slice(limitsStart, limitsEnd);
    assert.strictEqual(limitsHtml.includes('cfg-cascade-enabled'), false, '#cfg-cascade-enabled is absent from tierLimitsSummary disclosure');
    assert.strictEqual(limitsHtml.includes('cascade-models-box'), false, '#cascade-models-box is absent from tierLimitsSummary disclosure');

    // Verify EN and JA cascade copy uses plain language with 4.0 GB guidance and omits raw codenames / VRAM jargon.
    const cascadeKeys = [
      'cascadeEnabledLabel',
      'cascadeEnabledHint',
      'cascadeFastModelLabel',
      'cascadeStrongModelSelectLabel',
      'cascadeStrongOptV82',
      'cascadeStrongOptSmall',
      'cascadeStrongModelLabel',
      'cascadeStrongSmallLabel',
      'cascadeRuntimeMissing',
      'cascadeMissingBothGuide',
      'cascadeDownloadMissingBothBtn',
      'cascadeDownloadMissingFastBtn',
      'cascadeDownloadMissingStrongBtn',
      'cascadeDownloadMissingSmallBtn',
      'cascadeProgressLabel',
      'cascadeDownloadAllDone',
    ];
    for (const lang of ['en', 'ja']) {
      const tr = makeT(lang);
      const label = tr('cascadeEnabledLabel') || '';
      const hint = tr('cascadeEnabledHint') || '';
      assert.ok(label.includes('OFF'), `${lang} cascadeEnabledLabel notes default OFF`);
      assert.ok(hint.includes('4.0 GB'), `${lang} cascadeEnabledHint states ~4.0 GB total size`);
      for (const key of cascadeKeys) {
        const val = tr(key) || '';
        assert.ok(val.length > 0 && val !== key, `${lang}.${key} is non-empty`);
        for (const forbidden of ['v8-mini', 'v8.2', '12GB+ VRAM', 'VRAM', '2B/4B']) {
          assert.strictEqual(
            val.includes(forbidden),
            false,
            `${lang}.${key} must omit jargon "${forbidden}": ${val}`
          );
        }
      }
    }
    console.log('PASS: cascade settings HTML placement and plain-language JA/EN copy');
  }

  // 8. createLocalModelController focus handoff (.hidden mode: Ghost / Decision) + non-stealing guard
  {
    const env = createTestEnv('hidden');
    const unrelatedInput = createMockNode('input', env.doc, { id: 'cfg-unrelated' });
    env.byId.set('cfg-unrelated', unrelatedInput);
    let installed = false;
    let activePreset = false;
    const backend = {
      getStatus: async () => ({ installed, installing: false, running: false, totalSize: 171840224 }),
      installAsync: async () => {},
      cancelInstall: async () => {},
      removeModel: async () => { installed = false; },
    };
    const ctrl = LocalModelController.createLocalModelController({
      visibilityMode: 'hidden',
      reqIdPrefix: 'ghost_',
      doneState: 'done',
      elements: {
        status: 'm-status',
        installBtn: 'm-install',
        useBtn: 'm-use',
        cancelBtn: 'm-cancel',
        removeBtn: 'm-remove',
        progress: 'm-progress',
        feedback: 'm-feedback',
      },
      rpc: {
        getStatus: 'getStatus',
        install: 'installAsync',
        cancel: 'cancelInstall',
        remove: 'removeModel',
      },
      isActivePreset: () => activePreset,
      onUse: async (_els, { refresh }) => {
        activePreset = true;
        await refresh();
      },
    }, env.makeDeps(backend));

    ctrl.bindButtons();
    await ctrl.refresh();

    // Install start moves focus from hidden/disabled installBtn to cancelBtn
    env.els.installBtn.focus();
    env.setNow(1001);
    await ctrl.startInstall();
    assert.strictEqual(env.doc.activeElement, env.els.cancelBtn, 'install start focuses cancelBtn');

    // Cancel moves focus from hidden cancelBtn back to installBtn
    await ctrl.onInstallEvent('ghost_1001', 'model', 'canceled', 0, 0, '');
    assert.strictEqual(env.doc.activeElement, env.els.installBtn, 'cancel restores focus to installBtn');

    // Error moves focus from hidden cancelBtn back to installBtn
    env.setNow(1002);
    await ctrl.startInstall();
    assert.strictEqual(env.doc.activeElement, env.els.cancelBtn);
    await ctrl.onInstallEvent('ghost_1002', 'model', 'error', 0, 0, 'timeout');
    assert.strictEqual(env.doc.activeElement, env.els.installBtn, 'error restores focus to installBtn');

    // Completion with inactive preset prefers useBtn over removeBtn
    env.setNow(1003);
    await ctrl.startInstall();
    assert.strictEqual(env.doc.activeElement, env.els.cancelBtn);
    installed = true;
    activePreset = false;
    await ctrl.onInstallEvent('ghost_1003', 'model', 'done', 100, 100, '');
    assert.strictEqual(env.doc.activeElement, env.els.useBtn, 'completion focuses useBtn when preset is inactive');

    // Preset switch (useBtn) hides useBtn and moves focus to removeBtn
    await env.els.useBtn.onclick();
    assert.strictEqual(isHidden(env.els.useBtn, 'hidden'), true);
    assert.strictEqual(env.doc.activeElement, env.els.removeBtn, 'preset switch moves focus from useBtn to removeBtn');

    // Completion with active preset (useBtn hidden) moves focus to removeBtn
    installed = false;
    activePreset = true;
    await ctrl.refresh();
    env.els.installBtn.focus();
    env.setNow(1004);
    await ctrl.startInstall();
    assert.strictEqual(env.doc.activeElement, env.els.cancelBtn);
    installed = true;
    await ctrl.onInstallEvent('ghost_1004', 'model', 'done', 100, 100, '');
    assert.strictEqual(env.doc.activeElement, env.els.removeBtn, 'completion focuses removeBtn when useBtn is hidden');

    // Background completion does NOT steal focus when activeElement is outside the model section
    installed = false;
    await ctrl.refresh();
    env.els.installBtn.focus();
    env.setNow(1005);
    await ctrl.startInstall();
    assert.strictEqual(env.doc.activeElement, env.els.cancelBtn);
    unrelatedInput.focus();
    installed = true;
    await ctrl.onInstallEvent('ghost_1005', 'model', 'done', 100, 100, '');
    assert.strictEqual(env.doc.activeElement, unrelatedInput, 'background completion must not steal focus from unrelated field');

    console.log('PASS: createLocalModelController (.hidden) focus handoff and non-stealing guard');
  }

  // 9. createLocalModelController focus handoff (.classList mode: Lite disabled installBtn, Diagram async beforeRefresh/applyStatus, PII skipRefresh, Ask Bar guard, section fallback)
  {
    // 9a. Lite pattern: hideInstallWhileDownloading: false (installBtn disabled instead of hidden) + Ask Bar inlinePromptInput guard
    const env = createTestEnv('classList');
    const askInput = createMockNode('input', env.doc, { id: 'inline-prompt-input' });
    env.byId.set('inline-prompt-input', askInput);
    let installed = false;
    let focusAskBarOnDone = false;
    const backend = {
      getStatus: async () => ({ installed, runtimeInstalled: installed }),
      installAsync: async () => {},
      cancelInstall: async () => {},
    };
    const ctrl = LocalModelController.createLocalModelController({
      visibilityMode: 'classList',
      hideInstallWhileDownloading: false,
      reqIdPrefix: 'lite_',
      doneState: 'completed',
      elements: {
        status: 'm-status',
        installBtn: 'm-install',
        cancelBtn: 'm-cancel',
        removeBtn: 'm-remove',
        progress: 'm-progress',
        feedback: 'm-feedback',
      },
      rpc: {
        getStatus: 'getStatus',
        install: 'installAsync',
        cancel: 'cancelInstall',
      },
      beforeRefresh(els, { downloading, setVisible }) {
        if (els.installBtn) els.installBtn.disabled = downloading;
        setVisible(els.cancelBtn, downloading);
        if (downloading) setVisible(els.removeBtn, false);
        return true;
      },
      applyStatus(st, els, { downloading, setVisible }) {
        if (!downloading) {
          setVisible(els.removeBtn, Boolean(st && st.installed));
        }
      },
      onDone() {
        if (focusAskBarOnDone) askInput.focus();
      },
    }, env.makeDeps(backend));

    await ctrl.refresh();
    env.els.installBtn.focus();
    env.setNow(2001);
    await ctrl.startInstall();
    assert.strictEqual(isHidden(env.els.installBtn, 'classList'), false, 'Lite keeps installBtn visible while downloading');
    assert.strictEqual(env.els.installBtn.disabled, true, 'Lite disables installBtn while downloading');
    assert.strictEqual(env.doc.activeElement, env.els.cancelBtn, 'disabled installBtn hands off focus to cancelBtn');

    // Completion in Settings promotes focus to removeBtn after async applyStatus
    installed = true;
    await ctrl.onInstallEvent('lite_2001', 'model', 'completed', 100, 100, '');
    assert.strictEqual(env.doc.activeElement, env.els.removeBtn, 'Lite completion hands off focus to removeBtn');

    // Ask Bar onDone explicitly focuses inlinePromptInput -> controller must not steal it
    installed = false;
    await ctrl.refresh();
    env.els.installBtn.focus();
    env.setNow(2002);
    await ctrl.startInstall();
    assert.strictEqual(env.doc.activeElement, env.els.cancelBtn);
    focusAskBarOnDone = true;
    installed = true;
    await ctrl.onInstallEvent('lite_2002', 'model', 'completed', 100, 100, '');
    assert.strictEqual(env.doc.activeElement, askInput, 'Ask Bar onDone focus on inlinePromptInput must be preserved');

    // 9b. Diagram pattern: beforeRefresh hides cancelBtn while installBtn/removeBtn are still hidden, then applyStatus reveals installBtn/removeBtn
    const dEnv = createTestEnv('classList');
    let dInstalled = false;
    const dBackend = {
      getStatus: async () => ({ installed: dInstalled }),
      installAsync: async () => {},
      cancelInstall: async () => {},
    };
    const dCtrl = LocalModelController.createLocalModelController({
      visibilityMode: 'classList',
      reqIdPrefix: 'diagram_',
      doneState: 'completed',
      elements: {
        status: 'm-status',
        installBtn: 'm-install',
        cancelBtn: 'm-cancel',
        removeBtn: 'm-remove',
        progress: 'm-progress',
        feedback: 'm-feedback',
      },
      rpc: {
        getStatus: 'getStatus',
        install: 'installAsync',
        cancel: 'cancelInstall',
      },
      beforeRefresh(els, { downloading, setVisible }) {
        if (downloading) return false;
        setVisible(els.cancelBtn, false);
        return true;
      },
      applyStatus(st, els, { downloading, setVisible }) {
        if (!downloading) {
          setVisible(els.installBtn, !st.installed);
          els.installBtn.disabled = false;
          setVisible(els.removeBtn, Boolean(st.installed));
        }
      },
    }, dEnv.makeDeps(dBackend));

    await dCtrl.refresh();
    dEnv.els.installBtn.focus();
    dEnv.setNow(3001);
    await dCtrl.startInstall();
    assert.strictEqual(dEnv.doc.activeElement, dEnv.els.cancelBtn, 'Diagram install start focuses cancelBtn');

    await dCtrl.onInstallEvent('diagram_3001', 'model', 'canceled', 0, 0, '');
    assert.strictEqual(dEnv.doc.activeElement, dEnv.els.installBtn, 'Diagram cancel focuses installBtn after async applyStatus');

    dEnv.setNow(3002);
    await dCtrl.startInstall();
    assert.strictEqual(dEnv.doc.activeElement, dEnv.els.cancelBtn);
    dInstalled = true;
    await dCtrl.onInstallEvent('diagram_3002', 'model', 'completed', 100, 100, '');
    assert.strictEqual(dEnv.doc.activeElement, dEnv.els.removeBtn, 'Diagram completion focuses removeBtn after async applyStatus');

    // 9c. PII Filter pattern: onCanceled / onError mutate buttons and return skipRefresh: true, plus section fallback when all buttons hide
    const pEnv = createTestEnv('classList');
    const pFallback = createMockNode('input', pEnv.doc, { id: 'cfg-pii-enabled' });
    pEnv.byId.set('cfg-pii-enabled', pFallback);
    const pBackend = {
      getStatus: async () => ({ available: true, installed: false }),
      installAsync: async () => {},
      cancelInstall: async () => {},
    };
    const pCtrl = LocalModelController.createLocalModelController({
      visibilityMode: 'classList',
      reqIdPrefix: 'pii_',
      doneState: 'done',
      elements: {
        status: 'm-status',
        installBtn: 'm-install',
        cancelBtn: 'm-cancel',
        removeBtn: 'm-remove',
        feedback: 'm-feedback',
      },
      rpc: {
        getStatus: 'getStatus',
        install: 'installAsync',
        cancel: 'cancelInstall',
      },
      getSectionFallbackFocus: () => [pFallback],
      applyStatus(st, els, { setVisible }) {
        setVisible(els.cancelBtn, false);
        setVisible(els.installBtn, !st.available);
        setVisible(els.removeBtn, Boolean(st.installed));
      },
      onCanceled(els, { setVisible }) {
        setVisible(els.installBtn, true);
        els.installBtn.disabled = false;
        setVisible(els.cancelBtn, false);
        setVisible(els.removeBtn, false);
        return { skipRefresh: true };
      },
      onError(els, { setVisible }) {
        setVisible(els.installBtn, true);
        els.installBtn.disabled = false;
        setVisible(els.cancelBtn, false);
        setVisible(els.removeBtn, false);
        return { skipRefresh: true };
      },
    }, pEnv.makeDeps(pBackend));

    pEnv.els.installBtn.focus();
    pEnv.setNow(4001);
    await pCtrl.startInstall();
    assert.strictEqual(pEnv.doc.activeElement, pEnv.els.cancelBtn, 'PII install start focuses cancelBtn');

    await pCtrl.onInstallEvent('pii_4001', 'model', 'canceled', 0, 0, '');
    assert.strictEqual(pEnv.doc.activeElement, pEnv.els.installBtn, 'PII onCanceled (skipRefresh) focuses installBtn');

    pEnv.setNow(4002);
    await pCtrl.startInstall();
    await pCtrl.onInstallEvent('pii_4002', 'model', 'error', 0, 0, 'checksum');
    assert.strictEqual(pEnv.doc.activeElement, pEnv.els.installBtn, 'PII onError (skipRefresh) focuses installBtn');

    // When completion hides all action buttons (available: true, installed: false), focus falls back to section fallback
    pEnv.setNow(4003);
    await pCtrl.startInstall();
    assert.strictEqual(pEnv.doc.activeElement, pEnv.els.cancelBtn);
    await pCtrl.onInstallEvent('pii_4003', 'model', 'done', 100, 100, '');
    assert.strictEqual(pEnv.doc.activeElement, pFallback, 'all-hidden completion falls back to section fallback control');

    console.log('PASS: createLocalModelController (.classList) focus handoff for Lite, Diagram, PII Filter, Ask Bar guard, and fallback');
  }

  // 10. createCascadeModelController focus handoff (install -> cancel -> 2B+4B completion -> #cfg-cascade-enabled) + non-stealing guard
  {
    const env = createTestEnv('classList');
    const addCascadeEl = (id, tag = 'div', classes = []) => {
      const el = createMockNode(tag, env.doc, { id, classes });
      env.byId.set(id, el);
      return el;
    };
    const cEls = {
      box: addCascadeEl('cascade-models-box', 'div', []),
      toggle: addCascadeEl('cfg-cascade-enabled', 'input'),
      fastStatus: addCascadeEl('cascade-fast-status', 'span'),
      strongStatus: addCascadeEl('cascade-strong-status', 'span'),
      missingGuide: addCascadeEl('cascade-missing-guide', 'div', ['hidden']),
      dlStatus: addCascadeEl('cascade-dl-status', 'div', ['hidden']),
      progress: addCascadeEl('cascade-dl-progress', 'progress', ['hidden']),
      actions: addCascadeEl('cascade-dl-actions', 'div', []),
      installBtn: addCascadeEl('btn-cascade-install-missing', 'button', []),
      cancelBtn: addCascadeEl('btn-cascade-cancel', 'button', ['hidden']),
      feedback: addCascadeEl('cascade-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']),
      unrelated: addCascadeEl('cfg-api-key', 'input'),
    };
    cEls.actions.appendChild(cEls.installBtn);
    cEls.actions.appendChild(cEls.cancelBtn);
    cEls.box.appendChild(cEls.actions);
    cEls.toggle.checked = true;

    let status = { runtimeInstalled: false, v8MiniInstalled: false, v8_2Installed: false, installing: false };
    const backend = {
      getLiteStatus: async () => Object.assign({}, status),
      installLiteAsync: async () => {},
      cancelLiteInstall: async () => {},
    };
    const deps = Object.assign(env.makeDeps(backend, 'en'), {
      scheduleNext: (fn) => fn(),
    });
    const ctrl = LocalModelController.createCascadeModelController({
      elements: {
        box: 'cascade-models-box',
        toggle: 'cfg-cascade-enabled',
        fastStatus: 'cascade-fast-status',
        strongStatus: 'cascade-strong-status',
        missingGuide: 'cascade-missing-guide',
        dlStatus: 'cascade-dl-status',
        progress: 'cascade-dl-progress',
        actions: 'cascade-dl-actions',
        installBtn: 'btn-cascade-install-missing',
        cancelBtn: 'btn-cascade-cancel',
        feedback: 'cascade-local-feedback',
      },
    }, deps);
    ctrl.bindButtons();
    await ctrl.refresh();

    // Activate install -> focus moves to btn-cascade-cancel
    cEls.installBtn.focus();
    env.setNow(6001);
    await ctrl.startInstallMissing();
    assert.strictEqual(env.doc.activeElement, cEls.cancelBtn, 'Cascade install moves focus to btn-cascade-cancel');

    // Cancel -> focus moves back to btn-cascade-install-missing
    await ctrl.onInstallEvent('cascade_6001_0', 'model', 'canceled', 0, 0, '');
    assert.strictEqual(env.doc.activeElement, cEls.installBtn, 'Cascade cancel moves focus to btn-cascade-install-missing');

    // Complete both 2B and 4B -> #cascade-dl-actions hides and focus moves to #cfg-cascade-enabled
    env.setNow(6002);
    await ctrl.startInstallMissing();
    assert.strictEqual(env.doc.activeElement, cEls.cancelBtn);
    env.setNow(6003);
    status = { runtimeInstalled: true, v8MiniInstalled: true, v8_2Installed: false, installing: false };
    await ctrl.onInstallEvent('cascade_6002_0', 'done', 'completed', 1, 1, '');
    assert.strictEqual(env.doc.activeElement, cEls.cancelBtn, 'Cascade step 1 -> step 2 keeps focus on btn-cascade-cancel');
    status = { runtimeInstalled: true, v8MiniInstalled: true, v8_2Installed: true, installing: false };
    await ctrl.onInstallEvent('cascade_6003_1', 'done', 'completed', 1, 1, '');
    assert.strictEqual(cEls.actions.classList.contains('hidden'), true);
    assert.strictEqual(env.doc.activeElement, cEls.toggle, 'Cascade completion moves focus to #cfg-cascade-enabled');

    // Background completion does NOT steal focus when activeElement is on an unrelated Settings field
    status = { runtimeInstalled: true, v8MiniInstalled: false, v8_2Installed: true, installing: false };
    await ctrl.refresh();
    cEls.installBtn.focus();
    env.setNow(6004);
    await ctrl.startInstallMissing();
    assert.strictEqual(env.doc.activeElement, cEls.cancelBtn);
    cEls.unrelated.focus();
    status = { runtimeInstalled: true, v8MiniInstalled: true, v8_2Installed: true, installing: false };
    await ctrl.onInstallEvent('cascade_6004_0', 'done', 'completed', 1, 1, '');
    assert.strictEqual(env.doc.activeElement, cEls.unrelated, 'Cascade background completion must not steal focus');

    console.log('PASS: createCascadeModelController focus handoff and non-stealing guard');
  }

  console.log('All local_model_controller tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
