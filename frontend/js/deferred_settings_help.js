// Deferred Settings modal wiring, Update check, About dialog, and Help menu (bundled into /__boot_deferred.js).
(function (global) {
  'use strict';

  function initDeferredSettingsHelp(H) {
    const S = H.state;
    const {
      DEFAULT_SHORTCUTS, btnHeaderOverflow, getSettingsModal, getTabBtnGeneral, getTabBtnModel, getTabBtnMedia, getTabBtnTools, getTabBtnShortcuts, btnHelp, helpUpdateBadge, getPaneShortcuts, getBtnResetShortcuts, getBtnForgetCloudConsent, getLayoutToolbarHostEl, getLayoutContextHostEl, getBtnLayoutReset, hasSendToBackend, t, textToList, clampNumber, applyAppearance, applyTabBarTop, applyTabDock, applyTheme, appearanceSignature, applyLanguage, loadScript, ensureFeature, ensureModalHydrated, redrawAllMermaidPreviews, getActiveEditor, invalidateLocalAiCapabilitiesCache, withNativeDialog, refreshStatusAI, setPredictStatus, renderAutosaveStatus, renderImeStatus, updateActionStatus, showMessage, showStartupNotice, renderCloudConsentRow, setInlinePromptChoiceState, syncCloudQuickPickChips, setAiSetupIntentUi, borrowedApiKey, hideCursorAura, triggerCursorAuraDebounced, copyTextToClipboard, renderLayoutEditors, syncHeaderOverflowUpdateBadge, ensureSettingsModal, switchSettingsTab, clearShortcutParseCache, updateShortcutLabels, getShortcutsListBody, formatShortcutForDisplay, normalizeComboForCompare, isReservedSystemShortcut, getEffectiveShortcut, getAllShortcutActionKeys, customConfirm, isMac, quickCaptureShortcutOf, syncGlobalShortcutsOnSave, savePersistentConfig, applyImeGuardianCapabilityDefault, saveSessionDebounced, openWelcomeNoteTab, isNewerVersion, bindPluginsHubToolbarOnce, isLlmConfigured, formatStructuredBackendError, isAskBarOpen, openInlinePromptBar, updateAskDestination, setInlinePromptSetupState, aiChoiceNeeded, setInlineLiteInstallUi, commitSykiLiteConfig
    } = H;

  async function refreshSendToStatus() {
    if (!hasSendToBackend) return;
    const badge = document.getElementById('sendto-status-badge');
    const btnInstall = document.getElementById('btn-install-sendto');
    const btnUninstall = document.getElementById('btn-uninstall-sendto');
    try {
      const installed = await window.backend.isSendToShortcutInstalled();
      if (badge) {
        badge.textContent = installed ? t('sendToStatusInstalled') : t('sendToStatusNotInstalled');
      }
      if (btnInstall) btnInstall.classList.toggle('hidden', !!installed);
      if (btnUninstall) btnUninstall.classList.toggle('hidden', !installed);
    } catch (e) {
      if (badge) badge.textContent = t('sendToStatusNotInstalled');
    }
  }




  function updateApiKeyPlaceholders() {
    const mainKeyEl = document.getElementById('cfg-api-key');
    const mainKey = mainKeyEl ? mainKeyEl.value.trim() : '';
    const mainBaseUrlEl = document.getElementById('cfg-base-url');
    const mainBaseUrl = mainBaseUrlEl ? mainBaseUrlEl.value.trim() : '';
    const isLocal = !mainKey && (!mainBaseUrl || mainBaseUrl.includes('11434') || mainBaseUrl.includes('1234'));

    const fields = [
      'cfg-vision-api-key',
      'cfg-image-api-key',
      'cfg-auto-api-key',
      'cfg-action-api-key',
      'cfg-semantic-api-key'
    ];

    fields.forEach(id => {
      const el = document.getElementById(id);
      if (!el) return;
      if (mainKey) {
        el.placeholder = t('apiKeyInheritedPlaceholder') || '(Inherited from Text / Common API Key)';
      } else if (isLocal) {
        el.placeholder = t('apiKeyLocalPlaceholder') || '(Leave empty for local models)';
      } else {
        const key = el.getAttribute('data-i18n-placeholder');
        if (key) {
          const val = t(key);
          if (val !== key) el.placeholder = val;
        }
      }
    });
  }

  function localModelDeps() {
    return {
      getDocument: () => document,
      getBackend: () => window.backend,
      getModelLifecycle: () => window.ModelLifecycle,
      t,
      formatError: formatStructuredBackendError,
      renderFeedbackError: renderLocalModelFeedbackError,
      clearFeedback: clearLocalModelFeedback,
      invalidateCapabilities: invalidateLocalAiCapabilitiesCache,
      showMessage,
    };
  }

  async function applySykiGhostPreset(persistNow) {
    const enEl = document.getElementById('cfg-auto-enabled');
    const urlEl = document.getElementById('cfg-auto-base-url');
    const modEl = document.getElementById('cfg-auto-model');
    const keyEl = document.getElementById('cfg-auto-api-key');
    if (enEl) enEl.checked = true;
    if (urlEl) urlEl.value = 'syki-ghost://local';
    if (modEl) modEl.value = 'syki-ghost';
    if (keyEl) keyEl.value = '';
    if (persistNow) {
      if (!S.config.autocomplete) S.config.autocomplete = {};
      S.config.autocomplete.enabled = true;
      S.config.autocomplete.baseUrl = 'syki-ghost://local';
      S.config.autocomplete.model = 'syki-ghost';
      S.config.autocomplete.apiKey = '';
      S.config.autocomplete.delayMs = 350;
      S.config.autocomplete.maxTokens = 24;
    }
    return finalizeLocalPresetPersistence(persistNow, [
      'cfg-auto-enabled',
      'cfg-auto-base-url',
      'cfg-auto-model',
      'cfg-auto-api-key',
    ]);
  }

  async function applySykiDecisionPreset(persistNow) {
    const routerEl = document.getElementById('cfg-action-intent-router');
    const urlEl = document.getElementById('cfg-action-base-url');
    const modEl = document.getElementById('cfg-action-model');
    const keyEl = document.getElementById('cfg-action-api-key');
    if (routerEl) routerEl.checked = true;
    if (urlEl) urlEl.value = 'syki-decision://local';
    if (modEl) modEl.value = 'syki-decision-v2';
    if (keyEl) keyEl.value = '';
    if (persistNow) {
      if (!S.config.action) S.config.action = {};
      S.config.action.intentRouter = true;
      S.config.action.baseUrl = 'syki-decision://local';
      S.config.action.model = 'syki-decision-v2';
      S.config.action.apiKey = '';
    }
    return finalizeLocalPresetPersistence(persistNow, [
      'cfg-action-intent-router',
      'cfg-action-base-url',
      'cfg-action-model',
      'cfg-action-api-key',
    ]);
  }

  async function finalizeLocalPresetPersistence(persistNow, controlIds) {
    if (persistNow) {
      const saved = await savePersistentConfig();
      if (saved && typeof ensureSettingsModal === 'function') {
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.syncBaselineControls === 'function') {
          ctrl.syncBaselineControls(controlIds);
        }
      }
      if (typeof refreshStatusAI === 'function') refreshStatusAI();
      return saved;
    }
    if (typeof ensureSettingsModal === 'function') {
      const ctrl = ensureSettingsModal();
      if (ctrl && typeof ctrl.updateDirtyUi === 'function') ctrl.updateDirtyUi();
    }
    if (window.SettingsCompact && typeof window.SettingsCompact.refreshBadges === 'function') {
      window.SettingsCompact.refreshBadges(document);
    }
    return true;
  }

  const LOCAL_MODEL_FEEDBACK_CONTROLS = {
    'ghost-local-feedback': ['btn-ghost-cancel', 'btn-ghost-install', 'btn-ghost-use', 'btn-ghost-remove'],
    'decision-local-feedback': ['btn-decision-cancel', 'btn-decision-install', 'btn-decision-use', 'btn-decision-remove'],
    'lite-local-feedback': ['btn-lite-cancel', 'btn-lite-install', 'btn-lite-remove'],
    'diagram-local-feedback': ['btn-diagram-cancel', 'btn-diagram-install', 'btn-diagram-remove'],
    'pii-filter-feedback': ['btn-pii-filter-cancel', 'btn-pii-filter-install', 'btn-pii-filter-remove']
  };

  function resolveLocalModelFallbackFocus(feedbackId) {
    const ids = LOCAL_MODEL_FEEDBACK_CONTROLS[feedbackId] || [];
    return ids.map((id) => document.getElementById(id)).filter(Boolean);
  }

  function renderLocalModelFeedbackError(feedbackId, err, onRetry, retryLabel) {
    const el = document.getElementById(feedbackId);
    const formatted = formatStructuredBackendError(err);
    let rendered = false;
    if (el && window.ModelLifecycle && typeof window.ModelLifecycle.renderInlineError === 'function') {
      rendered = Boolean(window.ModelLifecycle.renderInlineError(el, {
        message: formatted.message,
        detail: formatted.detail,
        onRetry: onRetry,
        retryLabel: retryLabel,
        fallbackFocusEl: () => resolveLocalModelFallbackFocus(feedbackId),
        t: t
      }));
    }
    return Object.assign({}, formatted, { rendered });
  }

  function clearLocalModelFeedback(feedbackId) {
    const el = document.getElementById(feedbackId);
    if (!el) return;
    if (window.ModelLifecycle && typeof window.ModelLifecycle.clearContainer === 'function') {
      window.ModelLifecycle.clearContainer(el);
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  let ghostController = null;
  function ensureGhostController() {
    if (!ghostController && window.LocalModelController) {
      ghostController = window.LocalModelController.createLocalModelController({
        visibilityMode: 'hidden',
        reqIdPrefix: 'ghost_',
        doneState: 'done',
        fallbackSizeBytes: 212239997,
        standbyKey: 'ghostStandby',
        removeName: 'syki-ghost v4.7',
        removedToastKey: 'ghostRemoved',
        elements: {
          status: 'ghost-local-status',
          installBtn: 'btn-ghost-install',
          useBtn: 'btn-ghost-use',
          cancelBtn: 'btn-ghost-cancel',
          removeBtn: 'btn-ghost-remove',
          progress: 'ghost-local-progress',
          feedback: 'ghost-local-feedback',
        },
        rpc: {
          getStatus: 'getGhostStatus',
          install: 'installGhostAsync',
          cancel: 'cancelGhostInstall',
          remove: 'removeGhost',
        },
        isActivePreset() {
          const enEl = document.getElementById('cfg-auto-enabled');
          const urlEl = document.getElementById('cfg-auto-base-url');
          const modalEl = document.getElementById('settings-modal');
          const modalOpen = !!(modalEl && modalEl.classList && !modalEl.classList.contains('hidden'));
          const useForm = !!(enEl && urlEl && (modalOpen || String(urlEl.value || '').trim()));
          const autoEnabled = useForm ? !!enEl.checked : !!(S.config.autocomplete && S.config.autocomplete.enabled);
          const autoBaseUrl = useForm ? String(urlEl.value || '') : String((S.config.autocomplete && S.config.autocomplete.baseUrl) || '');
          return !!(autoEnabled && autoBaseUrl.toLowerCase().startsWith('syki-ghost://'));
        },
        async onDone(_els, { tr, showToast }) {
          const saved = await applySykiGhostPreset(true);
          if (saved) showToast(tr('ghostInstallDone'), 3500);
        },
        async onUse(_els, { tr, showToast, refresh }) {
          const applied = await applySykiGhostPreset(false);
          if (applied) showToast(tr('ghostSwitched'), 2500);
          await refresh();
        },
      }, localModelDeps());
    }
    return ghostController;
  }

  function refreshGhostLocalUi(opts) {
    const c = ensureGhostController();
    return c ? c.refresh(opts) : Promise.resolve();
  }
  function startGhostInstall() {
    const c = ensureGhostController();
    return c ? c.startInstall() : Promise.resolve();
  }
  function executeRemoveGhost() {
    const c = ensureGhostController();
    return c ? c.remove() : Promise.resolve();
  }
  function bindGhostLocalButtons() {
    const c = ensureGhostController();
    if (c) c.bindButtons();
  }
  window.__onGhostInstall = async function (reqId, stage, state, done, total, message) {
    const c = ensureGhostController();
    if (c) await c.onInstallEvent(reqId, stage, state, done, total, message);
  };

  let decisionController = null;
  function ensureDecisionController() {
    if (!decisionController && window.LocalModelController) {
      decisionController = window.LocalModelController.createLocalModelController({
        visibilityMode: 'hidden',
        reqIdPrefix: 'decision_',
        doneState: 'done',
        fallbackSizeBytes: 171840224,
        standbyKey: 'decisionStandby',
        removeName: 'syki-decision v2',
        removedToastKey: 'decisionRemoved',
        elements: {
          status: 'decision-local-status',
          installBtn: 'btn-decision-install',
          useBtn: 'btn-decision-use',
          cancelBtn: 'btn-decision-cancel',
          removeBtn: 'btn-decision-remove',
          progress: 'decision-local-progress',
          feedback: 'decision-local-feedback',
        },
        rpc: {
          getStatus: 'getDecisionStatus',
          install: 'installDecisionAsync',
          cancel: 'cancelDecisionInstall',
          remove: 'removeDecision',
        },
        isActivePreset() {
          const urlEl = document.getElementById('cfg-action-base-url');
          const modEl = document.getElementById('cfg-action-model');
          const modalEl = document.getElementById('settings-modal');
          const modalOpen = !!(modalEl && modalEl.classList && !modalEl.classList.contains('hidden'));
          const useForm = !!(urlEl && modEl && (modalOpen || String(urlEl.value || '').trim() || String(modEl.value || '').trim()));
          const actionBaseUrl = useForm ? String(urlEl.value || '') : String((S.config.action && S.config.action.baseUrl) || '');
          const actionModel = useForm ? String(modEl.value || '') : String((S.config.action && S.config.action.model) || '');
          return !!(actionBaseUrl.toLowerCase().startsWith('syki-decision://') ||
            actionModel.toLowerCase().startsWith('syki-decision'));
        },
        async onDone(_els, { tr, showToast }) {
          const saved = await applySykiDecisionPreset(true);
          if (saved) showToast(tr('decisionInstallDone'), 3500);
        },
        async onUse(_els, { tr, showToast, refresh }) {
          const applied = await applySykiDecisionPreset(false);
          if (applied) showToast(tr('decisionSwitched'), 2500);
          await refresh();
        },
      }, localModelDeps());
    }
    return decisionController;
  }

  function refreshDecisionLocalUi(opts) {
    const c = ensureDecisionController();
    return c ? c.refresh(opts) : Promise.resolve();
  }
  function startDecisionInstall() {
    const c = ensureDecisionController();
    return c ? c.startInstall() : Promise.resolve();
  }
  function executeRemoveDecision() {
    const c = ensureDecisionController();
    return c ? c.remove() : Promise.resolve();
  }
  function bindDecisionLocalButtons() {
    const c = ensureDecisionController();
    if (c) c.bindButtons();
  }
  window.__onDecisionInstall = async function (reqId, stage, state, done, total, message) {
    const c = ensureDecisionController();
    if (c) await c.onInstallEvent(reqId, stage, state, done, total, message);
  };

  async function checkDiagramModelInstalled() {
    if (!window.backend || !window.backend.getLiteStatus) {
      if (S.diagramModelInstalled === null) S.diagramModelInstalled = false;
      return S.diagramModelInstalled === true;
    }
    try {
      const st = await window.backend.getLiteStatus();
      S.diagramModelInstalled = Boolean(st && st.diagramInstalled && st.runtimeInstalled);
      return S.diagramModelInstalled;
    } catch (_) {
      return S.diagramModelInstalled === true;
    }
  }

  let liteController = null;
  function ensureLiteController() {
    if (!liteController && window.LocalModelController) {
      liteController = window.LocalModelController.createLocalModelController({
        visibilityMode: 'classList',
        hideInstallWhileDownloading: false,
        reqIdPrefix: 'lite_',
        doneState: 'completed',
        removeName: 'syki-lite',
        removeSizeLabel: '~1.3 GB',
        removedToastKey: 'liteRemoved',
        statusErrorKey: 'modelStatusFailed',
        installErrorKey: 'modelInstallFailed',
        fallbackExecuteRemove: true,
        elements: {
          box: 'syki-lite-local-box',
          status: 'lite-local-status',
          installBtn: 'btn-lite-install',
          cancelBtn: 'btn-lite-cancel',
          removeBtn: 'btn-lite-remove',
          progress: 'lite-local-progress',
          feedback: 'lite-local-feedback',
        },
        rpc: {
          getStatus: 'getLiteStatus',
          install: 'installLiteAsync',
          cancel: 'cancelLiteInstall',
          remove: 'removeLite',
        },
        stateAdapter: {
          getDownloading: () => S.liteDownloading,
          setDownloading: (v) => { S.liteDownloading = v; },
          getInstallReqId: () => S.liteInstallReqId,
          setInstallReqId: (v) => { S.liteInstallReqId = v; },
          getDownloadPct: () => S.liteDownloadPct,
          setDownloadPct: (v) => { S.liteDownloadPct = v; },
        },
        beforeRefresh(els, { downloading, setVisible }) {
          if (!els.box) return false;
          const urlEl = document.getElementById('cfg-base-url');
          const selEl = document.getElementById('cfg-text-provider');
          const isLite = (selEl && selEl.value === 'syki-lite') || (urlEl && urlEl.value.trim().toLowerCase().startsWith('syki-lite://'));
          els.box.classList.toggle('hidden', !isLite);
          if (!isLite) return false;
          if (els.installBtn) els.installBtn.disabled = downloading;
          if (S.btnAiChoiceLite) S.btnAiChoiceLite.disabled = downloading;
          setVisible(els.cancelBtn, downloading);
          if (els.progEl) {
            setVisible(els.progEl, downloading);
            els.progEl.value = downloading ? (S.liteDownloadPct || 0) : 0;
          }
          if (downloading) setVisible(els.removeBtn, false);
          return true;
        },
        onNoBackend(els, { setVisible }) {
          setVisible(els.removeBtn, false);
          if (els.progEl) {
            setVisible(els.progEl, false);
            els.progEl.value = 0;
          }
        },
        applyStatus(st, els, { preserveStatus, downloading, setVisible, tr }) {
          if (!downloading && els.statusEl && st) {
            const anyLiteModelInstalled = Boolean(st.v7Installed || st.v7MiniInstalled || st.v6Installed || st.v5Installed || st.v4Installed || st.v3Installed);
            const readyOffline = Boolean(st.runtimeInstalled && anyLiteModelInstalled);
            S.liteModelInstalled = anyLiteModelInstalled;
            els.statusEl.classList.toggle('is-installed', readyOffline);
            if (!preserveStatus) {
              els.statusEl.textContent = tr(readyOffline ? 'liteStatusInstalled' : 'liteStatusMissing');
            }
            setVisible(els.removeBtn, anyLiteModelInstalled && !downloading);
            if (els.progEl) {
              setVisible(els.progEl, false);
              els.progEl.value = 0;
            }
          }
        },
        onRefreshError(_err, els, { setVisible }) {
          if (els.installBtn) els.installBtn.disabled = false;
          if (S.btnAiChoiceLite) S.btnAiChoiceLite.disabled = false;
          setVisible(els.cancelBtn, false);
          setVisible(els.removeBtn, false);
          if (els.progEl) {
            setVisible(els.progEl, false);
            els.progEl.value = 0;
          }
          if (els.statusEl) els.statusEl.classList.remove('is-installed');
          refreshStatusAI();
        },
        prepareInstall() {
          const modelEl = document.getElementById('cfg-model');
          const keyEl = document.getElementById('cfg-api-key');
          return {
            model: (modelEl && modelEl.value.trim()) || 'syki-lite-v7',
            hfToken: (keyEl && keyEl.value.trim()) || '',
          };
        },
        getPreparingText(ctx, tr) {
          return tr('aiChoiceLitePreparing', { model: ctx.model });
        },
        getInstallArgs(reqId, ctx) {
          return [reqId, ctx.model, ctx.hfToken];
        },
        onInstallStarted() {
          if (S.btnAiChoiceLite) S.btnAiChoiceLite.disabled = true;
          refreshStatusAI();
          if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
        },
        onInstallStartError(_err, els, _ctx, _opts, { setVisible }) {
          if (S.btnAiChoiceLite) S.btnAiChoiceLite.disabled = false;
          setVisible(els.removeBtn, Boolean(S.liteModelInstalled));
          refreshStatusAI();
          if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
        },
        canRefreshAfterError(els, backend) {
          return Boolean(typeof refreshLiteLocalUi === 'function' && els.box && backend && backend.getLiteStatus);
        },
        onProgressRendered(_els, { pct, text }) {
          if (S.liteInstallFromAskBar || isAskBarOpen()) {
            setInlinePromptChoiceState(true);
            setInlineLiteInstallUi({ active: true, pct, statusText: text });
          }
          refreshStatusAI();
        },
        beforeTerminal() {
          const fromAskBar = S.liteInstallFromAskBar;
          const updateInline = fromAskBar || isAskBarOpen();
          S.liteInstallFromAskBar = false;
          if (S.btnAiChoiceLite) S.btnAiChoiceLite.disabled = false;
          return { fromAskBar, updateInline };
        },
        onDone(els, { terminalCtx, tr, showToast, invalidateCapabilities }) {
          if (els.statusEl) els.statusEl.textContent = tr('liteStatusInstalled');
          if (terminalCtx.fromAskBar) {
            commitSykiLiteConfig();
          }
          invalidateCapabilities();
          refreshStatusAI();
          updateAskDestination(true);
          setInlineLiteInstallUi({ active: false, statusText: '' });
          setInlinePromptChoiceState(false);
          if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = !isLlmConfigured(false);
          syncInlinePromptDiagramState();
          showToast(tr('aiChoiceLiteDone'), 3000);
          if (terminalCtx.fromAskBar && isAskBarOpen() && S.inlinePromptInput) S.inlinePromptInput.focus();
        },
        onCanceled(_els, { terminalCtx, tr }) {
          refreshStatusAI();
          if (terminalCtx.updateInline) {
            setInlinePromptChoiceState(true);
            setInlineLiteInstallUi({ active: false, statusText: tr('aiChoiceLiteCanceled') });
            if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = !isLlmConfigured(false);
          }
        },
        onError(_els, { formatted, terminalCtx, tr }) {
          refreshStatusAI();
          if (terminalCtx.updateInline) {
            setInlinePromptChoiceState(true);
            setInlineLiteInstallUi({ active: false, statusText: tr('aiChoiceLiteFailed', { err: formatted.message }) });
            if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = !isLlmConfigured(false);
          }
        },
        afterTerminal() {
          if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
        },
        onRemoved() {
          S.liteModelInstalled = false;
        },
        afterRemoveSuccess() {
          refreshStatusAI();
        },
        onBindExtra(_els, { refresh }) {
          const provSel = document.getElementById('cfg-text-provider');
          if (provSel) provSel.addEventListener('change', () => refresh());
        },
      }, localModelDeps());
    }
    return liteController;
  }

  function refreshLiteLocalUi(opts) {
    const c = ensureLiteController();
    return c ? c.refresh(opts) : Promise.resolve();
  }
  function startLiteInstallFromSettings() {
    const c = ensureLiteController();
    return c ? c.startInstall() : Promise.resolve();
  }
  function executeRemoveLite() {
    const c = ensureLiteController();
    return c ? c.remove() : Promise.resolve();
  }

  let diagramController = null;
  function ensureDiagramController() {
    if (!diagramController && window.LocalModelController) {
      diagramController = window.LocalModelController.createLocalModelController({
        visibilityMode: 'classList',
        reqIdPrefix: 'diagram_',
        doneState: 'completed',
        getRemoveName: (tr) => tr('sykiDiagramCardTitle'),
        removeSizeLabel: '~510 MB',
        removedToastKey: 'sykiDiagramRemoved',
        canceledStatusKey: 'sykiDiagramInstallCanceled',
        preparingKey: 'sykiDiagramInstallPreparing',
        statusErrorKey: 'modelStatusFailed',
        installErrorKey: 'modelInstallFailed',
        fallbackExecuteRemove: true,
        elements: {
          status: 'diagram-local-status',
          installBtn: 'btn-diagram-install',
          cancelBtn: 'btn-diagram-cancel',
          removeBtn: 'btn-diagram-remove',
          progress: 'diagram-local-progress',
          feedback: 'diagram-local-feedback',
          busyNote: 'diagram-local-busy-note',
        },
        rpc: {
          getStatus: 'getLiteStatus',
          install: 'installLiteAsync',
          cancel: 'cancelLiteInstall',
          remove: 'removeDiagram',
        },
        stateAdapter: {
          getDownloading: () => S.diagramDownloading,
          setDownloading: (v) => { S.diagramDownloading = v; },
          getInstallReqId: () => S.diagramInstallReqId,
          setInstallReqId: (v) => { S.diagramInstallReqId = v; },
          getDownloadPct: () => S.diagramDownloadPct,
          setDownloadPct: (v) => { S.diagramDownloadPct = v; },
        },
        beforeRefresh(els, { downloading, setVisible }) {
          if (!els.statusEl) return false;
          if (downloading) {
            els.statusEl.classList.remove('is-installed');
            if (els.installBtn) {
              els.installBtn.disabled = true;
              setVisible(els.installBtn, false);
              syncDiagramDescribedBy(els.installBtn, 'diagram-local-busy-note', false);
            }
            setVisible(els.cancelBtn, true);
            setVisible(els.removeBtn, false);
            setVisible(els.busyNote, false);
            if (els.progEl) {
              setVisible(els.progEl, true);
              els.progEl.value = S.diagramDownloadPct || 0;
            }
            syncDiagramEnabledToggleUi(false);
            return false;
          }
          setVisible(els.cancelBtn, false);
          if (els.progEl) {
            setVisible(els.progEl, false);
            els.progEl.value = 0;
          }
          return true;
        },
        onNoBackend(els, { preserveStatus, setVisible, tr }) {
          const installed = S.diagramModelInstalled === true;
          const busyWithLite = Boolean(S.liteDownloading);
          els.statusEl.classList.toggle('is-installed', installed);
          if (!preserveStatus) {
            els.statusEl.textContent = tr(installed ? 'sykiDiagramStatusInstalled' : 'sykiDiagramStatusMissing');
          }
          if (els.installBtn) {
            els.installBtn.disabled = busyWithLite;
            setVisible(els.installBtn, !installed);
            syncDiagramDescribedBy(els.installBtn, 'diagram-local-busy-note', busyWithLite && !installed);
          }
          setVisible(els.removeBtn, installed);
          setVisible(els.busyNote, busyWithLite && !installed);
          if (els.progEl) {
            setVisible(els.progEl, false);
            els.progEl.value = 0;
          }
          syncDiagramEnabledToggleUi(installed);
        },
        applyStatus(st, els, { preserveStatus, downloading, setVisible, tr }) {
          if (!downloading && st) {
            const installed = Boolean(st.diagramInstalled && st.runtimeInstalled);
            const busyNow = Boolean(S.liteDownloading);
            S.diagramModelInstalled = installed;
            els.statusEl.classList.toggle('is-installed', installed);
            if (!preserveStatus) {
              els.statusEl.textContent = tr(installed ? 'sykiDiagramStatusInstalled' : 'sykiDiagramStatusMissing');
            }
            if (els.installBtn) {
              els.installBtn.disabled = busyNow;
              setVisible(els.installBtn, !installed);
              syncDiagramDescribedBy(els.installBtn, 'diagram-local-busy-note', busyNow && !installed);
            }
            setVisible(els.removeBtn, installed);
            setVisible(els.busyNote, busyNow && !installed);
            syncDiagramEnabledToggleUi(installed);
          }
        },
        onRefreshError(_err, els, { setVisible }) {
          const busyNow = Boolean(S.liteDownloading);
          if (els.statusEl) els.statusEl.classList.remove('is-installed');
          if (els.installBtn) {
            els.installBtn.disabled = busyNow;
            setVisible(els.installBtn, true);
            syncDiagramDescribedBy(els.installBtn, 'diagram-local-busy-note', busyNow);
          }
          setVisible(els.removeBtn, false);
          setVisible(els.busyNote, busyNow);
          if (els.progEl) {
            setVisible(els.progEl, false);
            els.progEl.value = 0;
          }
          syncDiagramEnabledToggleUi(S.diagramModelInstalled === true);
        },
        canStartInstall(_els, startOpts) {
          if (S.liteDownloading) {
            if (startOpts && startOpts.fromAskBar) {
              setInlineDiagramInstallUi({ active: false, statusText: t('sykiDiagramBusyWaitLite') });
            } else {
              refreshDiagramLocalUi();
            }
            return false;
          }
          return true;
        },
        getInstallArgs(reqId) {
          return [reqId, 'syki-diagram', ''];
        },
        onInstallStarted(els, _ctx, startOpts) {
          const fromAskBar = Boolean(startOpts && startOpts.fromAskBar);
          S.diagramInstallFromAskBar = fromAskBar;
          if (els.installBtn) syncDiagramDescribedBy(els.installBtn, 'diagram-local-busy-note', false);
          if (fromAskBar) {
            if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = true;
            setInlineDiagramInstallUi({ active: true, pct: 0, statusText: t('sykiDiagramInstallPreparing') });
            refreshDiagramLocalUi();
          }
          refreshStatusAI();
        },
        onInstallStartError(err, els, _ctx, startOpts, { formatError, tr }) {
          const fromAskBar = Boolean(startOpts && startOpts.fromAskBar);
          S.diagramInstallFromAskBar = false;
          if (els.installBtn) syncDiagramDescribedBy(els.installBtn, 'diagram-local-busy-note', false);
          if (fromAskBar) {
            const formatted = formatError(err);
            setInlineDiagramInstallUi({ active: false, statusText: tr('modelInstallFailed', { err: formatted.message }) });
            syncInlinePromptDiagramState();
            refreshDiagramLocalUi();
            refreshStatusAI();
            return true;
          }
          refreshStatusAI();
          return false;
        },
        onProgressRendered(_els, { pct, text }) {
          const updateInline = S.diagramInstallFromAskBar || (isAskBarOpen() && Boolean(S.currentInlinePromptContext && S.currentInlinePromptContext.diagramMode));
          if (updateInline) {
            if (S.inlinePromptDiagramSetup) S.inlinePromptDiagramSetup.classList.remove('hidden');
            setInlineDiagramInstallUi({ active: true, pct, statusText: text });
          }
          refreshStatusAI();
        },
        beforeTerminal() {
          const fromAskBar = S.diagramInstallFromAskBar;
          const updateInline = fromAskBar || (isAskBarOpen() && Boolean(S.currentInlinePromptContext && S.currentInlinePromptContext.diagramMode));
          S.diagramInstallFromAskBar = false;
          refreshStatusAI();
          return { fromAskBar, updateInline };
        },
        onDone(els, { terminalCtx, tr, showToast, invalidateCapabilities }) {
          S.diagramModelInstalled = true;
          if (els.statusEl) els.statusEl.textContent = tr('sykiDiagramStatusInstalled');
          invalidateCapabilities();
          setInlineDiagramInstallUi({ active: false, statusText: '' });
          syncInlinePromptDiagramState();
          showToast(tr('sykiDiagramInstallDone'), 3000);
          if (terminalCtx.fromAskBar && isAskBarOpen() && S.inlinePromptInput) S.inlinePromptInput.focus();
        },
        onCanceled(_els, { terminalCtx, tr }) {
          if (terminalCtx.updateInline) {
            setInlineDiagramInstallUi({ active: false, statusText: tr('sykiDiagramInstallCanceled') });
          }
          syncInlinePromptDiagramState();
        },
        onError(_els, { formatted, terminalCtx, tr }) {
          if (terminalCtx.updateInline) {
            setInlineDiagramInstallUi({ active: false, statusText: tr('modelInstallFailed', { err: formatted.message }) });
          }
          syncInlinePromptDiagramState();
        },
        async onRemoved() {
          S.diagramModelInstalled = false;
          if (S.config && S.config.general) {
            S.config.general.sykiDiagramEnabled = false;
          }
          if (typeof savePersistentConfig === 'function') {
            await savePersistentConfig();
          }
        },
        afterRemoveSuccess() {
          syncInlineDiagramToggleUi();
          syncInlinePromptDiagramState();
        },
      }, localModelDeps());
    }
    return diagramController;
  }

  window.__onLiteInstall = function (reqId, stage, state, done, total, message) {
    const reqStr = String(reqId || '');
    const isDiagramReq = reqStr.startsWith('diagram_') || (!reqStr && S.diagramDownloading && !S.liteDownloading);
    const c = isDiagramReq ? ensureDiagramController() : ensureLiteController();
    if (c) c.onInstallEvent(reqId, stage, state, done, total, message);
  };

  function syncInlineDiagramToggleUi() {
    if (!S.btnInlineDiagramMode) return;
    const ctx = S.currentInlinePromptContext;
    const hideChip = !ctx || ctx.mode === 'rewrite' || Boolean(ctx.onSubmit);
    const enabled = !hideChip && Boolean(ctx && ctx.diagramMode);
    S.btnInlineDiagramMode.classList.toggle('hidden', hideChip);
    S.btnInlineDiagramMode.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    S.btnInlineDiagramMode.classList.toggle('active', enabled);
  }

  function syncInlinePromptDiagramState() {
    syncInlineDiagramToggleUi();
    const ctx = S.currentInlinePromptContext;
    if (!ctx) {
      if (S.inlinePromptDiagramScope) S.inlinePromptDiagramScope.classList.add('hidden');
      if (S.inlinePromptDiagramSetup) S.inlinePromptDiagramSetup.classList.add('hidden');
      return;
    }
    const isRewrite = ctx.mode === 'rewrite';
    const isCollectOnly = Boolean(ctx.onSubmit);
    const diagramActive = !isRewrite && !isCollectOnly && Boolean(ctx.diagramMode);
    const llmReady = isLlmConfigured(false);

    if (S.inlinePromptDiagramScope) {
      S.inlinePromptDiagramScope.classList.toggle('hidden', !diagramActive);
    }

    if (diagramActive) {
      if (S.inlinePromptInput) {
        S.inlinePromptInput.placeholder = t('sykiDiagramPromptPlaceholder');
      }
      setInlinePromptSetupState(false);
      setInlinePromptChoiceState(false);
      const diagramReady = S.diagramModelInstalled === true && !S.diagramDownloading;
      if (S.inlinePromptDiagramSetup) {
        S.inlinePromptDiagramSetup.classList.toggle('hidden', diagramReady);
      }
      if (!diagramReady) {
        if (S.diagramDownloading) {
          setInlineDiagramInstallUi({ active: true });
        } else {
          setInlineDiagramInstallUi({ active: false });
        }
      }
      if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = !diagramReady;
      updateAskDestination(diagramReady);
      return;
    }

    if (S.inlinePromptDiagramSetup) S.inlinePromptDiagramSetup.classList.add('hidden');
    if (S.inlinePromptInput) {
      S.inlinePromptInput.placeholder = t(isRewrite ? 'rewritePlaceholder' : (ctx.recordInstruction ? 'askPlaceholderRecord' : 'inlinePromptPlaceholder'));
    }
    const showChoice = (!llmReady && aiChoiceNeeded()) || S.liteDownloading;
    setInlinePromptSetupState(!llmReady && !showChoice);
    setInlinePromptChoiceState(showChoice);
    if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = !llmReady || S.liteDownloading;
    updateAskDestination(llmReady && !isCollectOnly);
  }

  function bindInlineDiagramListeners() {
  if (S.btnInlineDiagramMode) {
    S.btnInlineDiagramMode.addEventListener('click', async () => {
      const ctx = S.currentInlinePromptContext;
      if (!ctx || ctx.mode === 'rewrite' || ctx.onSubmit) return;
      ctx.diagramMode = !ctx.diagramMode;
      if (!ctx.diagramMode) {
        setInlineDiagramInstallUi({ active: false, statusText: '' });
      }
      syncInlinePromptDiagramState();
      showMessage(t(ctx.diagramMode ? 'sykiDiagramModeOnToast' : 'sykiDiagramModeOffToast'), 2500);
      if (ctx.diagramMode) {
        await checkDiagramModelInstalled();
        if (S.currentInlinePromptContext === ctx && ctx.diagramMode) {
          syncInlinePromptDiagramState();
          if (S.diagramModelInstalled === false && !S.diagramDownloading &&
              typeof window !== 'undefined' && window.A11y && typeof window.A11y.announce === 'function') {
            window.A11y.announce(t('sykiDiagramInlineSetupText'), 'polite');
          }
        }
      }
    });
  }
  if (S.btnInlineDiagramInstall) {
    S.btnInlineDiagramInstall.onclick = () => { startDiagramInstallFromAskBar(); };
  }
  if (S.btnInlineDiagramDismiss) {
    S.btnInlineDiagramDismiss.onclick = () => {
      if (S.currentInlinePromptContext) S.currentInlinePromptContext.diagramMode = false;
      setInlineDiagramInstallUi({ active: false, statusText: '' });
      syncInlinePromptDiagramState();
      if (S.inlinePromptInput) S.inlinePromptInput.focus();
    };
  }
  if (S.btnInlineDiagramCancel) {
    S.btnInlineDiagramCancel.onclick = async () => {
      if (window.backend && window.backend.cancelLiteInstall) {
        try {
          await window.backend.cancelLiteInstall();
        } catch (err) {
          const formatted = formatStructuredBackendError(err);
          setInlineDiagramInstallUi({ active: false, statusText: t('modelInstallFailed', { err: formatted.message }) });
        }
      }
    };
  }
  }
  bindInlineDiagramListeners();

  function setInlineDiagramInstallUi(opts) {
    const o = opts || {};
    const active = !!o.active;
    if (S.inlinePromptDiagramActions) S.inlinePromptDiagramActions.classList.toggle('hidden', active);
    if (S.inlinePromptDiagramProgress) S.inlinePromptDiagramProgress.classList.toggle('hidden', !active && !o.statusText);
    if (S.inlinePromptDiagramStatus && typeof o.statusText === 'string') {
      S.inlinePromptDiagramStatus.textContent = o.statusText;
    }
    if (S.inlinePromptDiagramBar) {
      S.inlinePromptDiagramBar.classList.toggle('hidden', !active);
      if (typeof o.pct === 'number') S.inlinePromptDiagramBar.value = o.pct;
    }
    if (S.btnInlineDiagramCancel) S.btnInlineDiagramCancel.classList.toggle('hidden', !active);
  }

  function reopenAskBarForDownload(kind) {
    const isDiagram = kind === 'diagram' || (!S.liteDownloading && S.diagramDownloading);
    if (!isAskBarOpen()) {
      openInlinePromptBar();
    }
    if (isDiagram) {
      if (S.currentInlinePromptContext) S.currentInlinePromptContext.diagramMode = true;
      syncInlinePromptDiagramState();
      const pct = (typeof S.diagramDownloadPct === 'number' && Number.isFinite(S.diagramDownloadPct)) ? S.diagramDownloadPct : 0;
      const statusText = (S.inlinePromptDiagramStatus && S.inlinePromptDiagramStatus.textContent)
        ? undefined
        : t('sykiDiagramInstallPreparing');
      setInlineDiagramInstallUi({ active: true, pct, statusText });
      if (S.btnInlineDiagramCancel && !S.btnInlineDiagramCancel.classList.contains('hidden')) {
        S.btnInlineDiagramCancel.focus();
      }
      return;
    }
    if (S.currentInlinePromptContext) S.currentInlinePromptContext.diagramMode = false;
    syncInlinePromptDiagramState();
    setInlinePromptSetupState(false);
    setInlinePromptChoiceState(true);
    if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = true;
    const pct = (typeof S.liteDownloadPct === 'number' && Number.isFinite(S.liteDownloadPct)) ? S.liteDownloadPct : 0;
    const preset = TEXT_PROVIDER_PRESETS['syki-lite'];
    const model = (preset && preset.defaultModel) || 'syki-lite-v7';
    const statusText = (S.inlinePromptLiteStatus && S.inlinePromptLiteStatus.textContent)
      ? undefined
      : t('aiChoiceLitePreparing', { model });
    setInlineLiteInstallUi({ active: true, pct, statusText });
    if (S.btnAiChoiceLiteCancel && !S.btnAiChoiceLiteCancel.classList.contains('hidden')) {
      S.btnAiChoiceLiteCancel.focus();
    }
  }

  async function startDiagramInstallFromAskBar() {
    if (!window.LocalModelController && typeof ensureFeature === 'function') {
      await ensureFeature('settings');
    }
    const c = ensureDiagramController();
    return c ? c.startInstall({ fromAskBar: true }) : Promise.resolve();
  }

  function syncDiagramDescribedBy(el, tokenId, active) {
    if (window.A11y && typeof window.A11y.syncDescribedByToken === 'function') {
      window.A11y.syncDescribedByToken(el, tokenId, active);
      return;
    }
    if (!el || !tokenId || typeof el.getAttribute !== 'function' || typeof el.setAttribute !== 'function') return;
    const next = String(el.getAttribute('aria-describedby') || '').trim().split(/\s+/).filter((t) => t && t !== tokenId);
    if (active) next.push(tokenId);
    if (next.length) el.setAttribute('aria-describedby', next.join(' '));
    else if (typeof el.removeAttribute === 'function') el.removeAttribute('aria-describedby');
  }

  function refreshDiagramLocalUi(opts) {
    const c = ensureDiagramController();
    return c ? c.refresh(opts) : Promise.resolve();
  }

  function syncDiagramEnabledToggleUi(installed) {
    const cb = document.getElementById('cfg-syki-diagram-enabled');
    const label = document.getElementById('cfg-syki-diagram-enabled-label');
    const cue = document.getElementById('diagram-enable-install-cue');
    const ready = Boolean(installed);
    if (cb) {
      const wasDisabled = Boolean(cb.disabled);
      cb.disabled = !ready;
      syncDiagramDescribedBy(cb, 'diagram-enable-install-cue', !ready);
      if (!ready) {
        cb.checked = false;
      } else if (wasDisabled) {
        cb.checked = Boolean(S.config && S.config.general && S.config.general.sykiDiagramEnabled);
      }
    }
    if (label && label.classList) {
      label.classList.toggle('is-disabled', !ready);
    }
    if (cue && cue.classList) {
      cue.classList.toggle('hidden', ready);
    }
  }

  function startDiagramInstallFromSettings() {
    const c = ensureDiagramController();
    return c ? c.startInstall({ fromAskBar: false }) : Promise.resolve();
  }

  function executeRemoveDiagram() {
    const c = ensureDiagramController();
    return c ? c.remove() : Promise.resolve();
  }

  function bindLiteLocalButtons() {
    const lite = ensureLiteController();
    if (lite) lite.bindButtons();
    const diag = ensureDiagramController();
    if (diag) diag.bindButtons();
  }


  async function openSettings(initialTab, options) {
    await Promise.all([
      ensureModalHydrated('settings-modal', 'partials/settings-modal.html'),
      ensureFeature('settings')
    ]);
    bindSettingsModalControlsOnce();
    bindSettingsSearchHooksOnce();
    const ctrl = ensureSettingsModal();
    const scrapDirEl = document.getElementById('cfg-scrap-dir');
    if (scrapDirEl) {
      scrapDirEl.value = (S.config.scraps && S.config.scraps.scrapDir) || '~/Documents/syki-sok/scraps';
    }
    if (ctrl) ctrl.open();
    setAiSetupIntentUi(null);
    if (initialTab) {
      switchSettingsTab(initialTab);
      if (ctrl && typeof ctrl.focusActiveTab === 'function') ctrl.focusActiveTab();
    }
    refreshGhostLocalUi();
    refreshDecisionLocalUi();
    if (typeof refreshLiteLocalUi === 'function') refreshLiteLocalUi();
    if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
    if (window.SettingsCompact && window.SettingsCompact.refreshBadges) {
      window.SettingsCompact.refreshBadges(document);
    }
    const scrollTargetId = typeof options === 'string'
      ? options
      : (options && typeof options.scrollTo === 'string' ? options.scrollTo : '');
    if (scrollTargetId) {
      const focusTarget = () => {
        const el = document.getElementById(scrollTargetId);
        if (!el) return;
        let parent = el.parentElement;
        while (parent) {
          if (parent.tagName && String(parent.tagName).toUpperCase() === 'DETAILS') {
            parent.open = true;
          }
          parent = parent.parentElement;
        }
        if (typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        el.classList.remove('settings-focus-highlight');
        void el.offsetWidth;
        el.classList.add('settings-focus-highlight');
        setTimeout(() => {
          el.classList.remove('settings-focus-highlight');
        }, 1800);
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focusTarget);
      } else {
        focusTarget();
      }
    }
  }

  let piiMaskUiBound = false;
  let pendingPiiDictionary = [];

  function isPiiDictionaryDirty() {
    if (!window.PiiMasker || typeof window.PiiMasker.loadDictionary !== 'function') return false;
    if (!document.getElementById('cfg-pii-dict-list')) return false;
    const storage = typeof window.localStorage !== 'undefined' ? window.localStorage : null;
    const saved = window.PiiMasker.loadDictionary(storage);
    const current = typeof window.PiiMasker.normalizeDictionary === 'function'
      ? window.PiiMasker.normalizeDictionary(pendingPiiDictionary)
      : (Array.isArray(pendingPiiDictionary) ? pendingPiiDictionary : []);
    return JSON.stringify(current) !== JSON.stringify(saved);
  }

  function renderPiiDictionaryList() {
    const listEl = document.getElementById('cfg-pii-dict-list');
    if (!listEl) return;
    listEl.innerHTML = '';
    if (!Array.isArray(pendingPiiDictionary) || pendingPiiDictionary.length === 0) {
      if (typeof listEl.removeAttribute === 'function') listEl.removeAttribute('role');
      const empty = document.createElement('div');
      empty.className = 'pii-dict-empty';
      empty.textContent = t('piiDictEmpty');
      listEl.appendChild(empty);
      return;
    }
    if (typeof listEl.setAttribute === 'function') listEl.setAttribute('role', 'list');
    const enabledEl = document.getElementById('cfg-pii-enabled');
    const piiDisabled = Boolean(enabledEl && enabledEl.checked === false);
    pendingPiiDictionary.forEach((entry, idx) => {
      const item = document.createElement('div');
      item.className = 'pii-dict-item';
      item.setAttribute('role', 'listitem');
      const termSpan = document.createElement('span');
      termSpan.className = 'pii-dict-item-term';
      termSpan.textContent = entry.term;
      const catSpan = document.createElement('span');
      catSpan.className = 'pii-dict-item-cat';
      catSpan.textContent = window.PiiMasker && typeof window.PiiMasker.getCategoryLabel === 'function'
        ? window.PiiMasker.getCategoryLabel(entry.category, t)
        : entry.category;
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'pii-dict-item-remove';
      removeBtn.textContent = '×';
      removeBtn.disabled = piiDisabled;
      removeBtn.setAttribute('aria-label', t('piiDictRemoveAria', { term: entry.term }));
      removeBtn.addEventListener('click', () => {
        pendingPiiDictionary = pendingPiiDictionary.filter((_, i) => i !== idx);
        renderPiiDictionaryList();
        const remaining = typeof listEl.querySelectorAll === 'function'
          ? listEl.querySelectorAll('.pii-dict-item-remove')
          : [];
        if (remaining.length > 0) {
          const target = remaining[Math.min(idx, remaining.length - 1)];
          if (target && typeof target.focus === 'function') target.focus();
        } else {
          const termEl = document.getElementById('cfg-pii-dict-term');
          if (termEl && typeof termEl.focus === 'function') termEl.focus();
        }
        if (typeof S.settingsModalController !== 'undefined' && S.settingsModalController && typeof S.settingsModalController.updateDirtyUi === 'function') {
          S.settingsModalController.updateDirtyUi();
        }
      });
      item.appendChild(termSpan);
      item.appendChild(catSpan);
      item.appendChild(removeBtn);
      listEl.appendChild(item);
    });
  }

  function addPendingPiiDictionaryEntry() {
    const termEl = document.getElementById('cfg-pii-dict-term');
    const catEl = document.getElementById('cfg-pii-dict-category');
    if (!termEl) return;
    const term = String(termEl.value || '').trim();
    if (!term) {
      if (typeof termEl.focus === 'function') termEl.focus();
      return;
    }
    const category = catEl ? String(catEl.value || 'custom') : 'custom';
    const filtered = pendingPiiDictionary.filter((item) => item && item.term !== term);
    const next = filtered.concat([{ term, category }]);
    pendingPiiDictionary = (window.PiiMasker && typeof window.PiiMasker.normalizeDictionary === 'function')
      ? window.PiiMasker.normalizeDictionary(next)
      : next;
    termEl.value = '';
    renderPiiDictionaryList();
    if (typeof S.settingsModalController !== 'undefined' && S.settingsModalController && typeof S.settingsModalController.updateDirtyUi === 'function') {
      S.settingsModalController.updateDirtyUi();
    }
  }

  function applyPiiMaskDetailsState(enabled) {
    const detailsEl = document.getElementById('cfg-pii-details');
    const presetEl = document.getElementById('cfg-pii-preset');
    const confirmModeEl = document.getElementById('cfg-pii-confirm-mode');
    const dictTermEl = document.getElementById('cfg-pii-dict-term');
    const dictCatEl = document.getElementById('cfg-pii-dict-category');
    const dictAddBtn = document.getElementById('btn-cfg-pii-dict-add');
    if (detailsEl) {
      detailsEl.style.opacity = enabled ? '1' : '0.45';
      detailsEl.style.pointerEvents = enabled ? '' : 'none';
      detailsEl.inert = !enabled;
      if (!enabled) {
        if (typeof detailsEl.setAttribute === 'function') detailsEl.setAttribute('inert', '');
      } else if (typeof detailsEl.removeAttribute === 'function') {
        detailsEl.removeAttribute('inert');
      }
    }
    if (presetEl) presetEl.disabled = !enabled;
    if (confirmModeEl) confirmModeEl.disabled = !enabled;
    if (dictTermEl) dictTermEl.disabled = !enabled;
    if (dictCatEl) dictCatEl.disabled = !enabled;
    if (dictAddBtn) dictAddBtn.disabled = !enabled;
    ['cfg-pii-key', 'cfg-pii-entities', 'cfg-pii-contact', 'cfg-pii-id', 'cfg-pii-fin', 'cfg-pii-tech'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = !enabled;
    });
    const dictListEl = document.getElementById('cfg-pii-dict-list');
    if (dictListEl && typeof dictListEl.querySelectorAll === 'function') {
      dictListEl.querySelectorAll('.pii-dict-item-remove').forEach((btn) => {
        btn.disabled = !enabled;
      });
    }
    const piiState = typeof ensurePiiFilterController === 'function' && ensurePiiFilterController()
      ? ensurePiiFilterController().getState()
      : null;
    const isFilterDownloading = piiState
      ? Boolean(piiState.downloading)
      : (typeof piiFilterDownloading !== 'undefined' && Boolean(piiFilterDownloading));
    const isFilterRemoving = piiState
      ? Boolean(piiState.removing)
      : (typeof piiFilterRemoving !== 'undefined' && Boolean(piiFilterRemoving));
    const filterInstallBtn = document.getElementById('btn-pii-filter-install');
    const filterCancelBtn = document.getElementById('btn-pii-filter-cancel');
    const filterRemoveBtn = document.getElementById('btn-pii-filter-remove');
    const filterBoxEl = document.getElementById('pii-filter-local-box');
    if (filterBoxEl && typeof filterBoxEl.querySelectorAll === 'function') {
      filterBoxEl.querySelectorAll('button').forEach((btn) => {
        if (enabled && btn === filterInstallBtn && isFilterDownloading) return;
        if (enabled && btn === filterRemoveBtn && isFilterRemoving) return;
        btn.disabled = !enabled;
      });
    }
    if (filterInstallBtn) filterInstallBtn.disabled = !enabled || isFilterDownloading;
    if (filterCancelBtn) filterCancelBtn.disabled = !enabled;
    if (filterRemoveBtn) filterRemoveBtn.disabled = !enabled || isFilterRemoving;
  }

  function getPiiSettingsElements() {
    return {
      enabledEl: document.getElementById('cfg-pii-enabled'),
      presetEl: document.getElementById('cfg-pii-preset'),
      confirmModeEl: document.getElementById('cfg-pii-confirm-mode'),
      keyEl: document.getElementById('cfg-pii-key'),
      entitiesEl: document.getElementById('cfg-pii-entities'),
      contactEl: document.getElementById('cfg-pii-contact'),
      idEl: document.getElementById('cfg-pii-id'),
      finEl: document.getElementById('cfg-pii-fin'),
      techEl: document.getElementById('cfg-pii-tech')
    };
  }

  function syncPiiMaskSettingsUi() {
    if (!window.PiiMasker) return;
    const { enabledEl, presetEl, confirmModeEl, keyEl, entitiesEl, contactEl, idEl, finEl, techEl } = getPiiSettingsElements();
    if (!presetEl || !keyEl || !entitiesEl || !contactEl || !idEl || !finEl || !techEl) return;

    const loaded = window.PiiMasker.loadMaskSettings(typeof window.localStorage !== 'undefined' ? window.localStorage : null);
    const isEnabled = loaded.enabled !== false;
    if (enabledEl) enabledEl.checked = isEnabled;
    presetEl.value = loaded.preset;
    if (confirmModeEl) confirmModeEl.value = loaded.confirmMode || 'ask';
    keyEl.checked = loaded.groups.key;
    entitiesEl.checked = loaded.groups.entities;
    contactEl.checked = loaded.groups.contact;
    idEl.checked = loaded.groups.id;
    finEl.checked = loaded.groups.fin;
    techEl.checked = loaded.groups.tech;
    pendingPiiDictionary = typeof window.PiiMasker.loadDictionary === 'function'
      ? window.PiiMasker.loadDictionary(typeof window.localStorage !== 'undefined' ? window.localStorage : null)
      : [];
    renderPiiDictionaryList();
    applyPiiMaskDetailsState(isEnabled);

    if (!piiMaskUiBound) {
      piiMaskUiBound = true;
      if (enabledEl) {
        enabledEl.addEventListener('change', () => {
          applyPiiMaskDetailsState(enabledEl.checked);
        });
      }
      presetEl.addEventListener('change', () => {
        const p = window.PiiMasker.MASK_PRESETS[presetEl.value];
        if (!p) return;
        keyEl.checked = p.key;
        entitiesEl.checked = p.entities;
        contactEl.checked = p.contact;
        idEl.checked = p.id;
        finEl.checked = p.fin;
        techEl.checked = p.tech;
      });
      [keyEl, entitiesEl, contactEl, idEl, finEl, techEl].forEach((el) => {
        el.addEventListener('change', () => {
          const norm = window.PiiMasker.normalizeMaskSettings({
            groups: {
              key: keyEl.checked,
              entities: entitiesEl.checked,
              contact: contactEl.checked,
              id: idEl.checked,
              fin: finEl.checked,
              tech: techEl.checked
            }
          });
          presetEl.value = norm.preset;
        });
      });
      const dictAddBtn = document.getElementById('btn-cfg-pii-dict-add');
      const dictTermEl = document.getElementById('cfg-pii-dict-term');
      if (dictAddBtn) {
        dictAddBtn.addEventListener('click', addPendingPiiDictionaryEntry);
      }
      if (dictTermEl) {
        dictTermEl.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            addPendingPiiDictionaryEntry();
          }
        });
      }
    }
  }

  let piiFilterController = null;
  function ensurePiiFilterController() {
    if (!piiFilterController && window.LocalModelController) {
      piiFilterController = window.LocalModelController.createLocalModelController({
        visibilityMode: 'classList',
        reqIdPrefix: 'pii_',
        doneState: 'done',
        fallbackSizeBytes: 133613962,
        removeName: 'syki-filter',
        preparingKey: 'piiFilterStatusDownloading',
        canceledStatusKey: 'piiFilterStatusCanceled',
        retryInstallBtnKey: 'piiFilterInstallRetryBtn',
        defaultErrorMessage: 'failed',
        elements: {
          status: 'pii-filter-status',
          installBtn: 'btn-pii-filter-install',
          cancelBtn: 'btn-pii-filter-cancel',
          removeBtn: 'btn-pii-filter-remove',
          progress: 'pii-filter-progress',
          feedback: 'pii-filter-feedback',
        },
        rpc: {
          getStatus: 'getPiiModelStatus',
          install: 'installPiiFilterAsync',
          cancel: 'cancelPiiFilterInstall',
          remove: 'removePiiFilter',
        },
        formatErrorStatus(kind, formatted, tr) {
          if (kind === 'remove') return tr('modelRemoveFailed', { err: formatted.message });
          return `${tr('piiFilterStatusError')} (${formatted.message})`;
        },
        beforeRefresh(els) {
          return Boolean(els.statusEl && els.installBtn);
        },
        onNoBackend(els, { setVisible, tr }) {
          els.statusEl.textContent = tr('piiFilterStatusNoBackend');
          if (els.progEl) {
            setVisible(els.progEl, false);
            els.progEl.value = 0;
          }
        },
        applyStatus(st, els, { preserveStatus, setDownloading, setVisible, tr }) {
          const downloading = Boolean(st && st.downloading);
          setDownloading(downloading);
          if (downloading) {
            setVisible(els.installBtn, false);
            setVisible(els.cancelBtn, true);
            setVisible(els.removeBtn, false);
            setVisible(els.progEl, true);
            return;
          }
          setVisible(els.cancelBtn, false);
          if (els.progEl) {
            setVisible(els.progEl, false);
            els.progEl.value = 0;
          }
          if (st && st.available) {
            if (!preserveStatus) {
              const mb = st.size_bytes ? (st.size_bytes / (1024 * 1024)).toFixed(1) : '127.4';
              els.statusEl.textContent = `${tr('piiFilterStatusInstalled')} (${mb} MiB${st.installed ? '' : ' / Dev'})`;
            }
            setVisible(els.installBtn, false);
            els.installBtn.disabled = false;
            if (els.removeBtn) {
              setVisible(els.removeBtn, Boolean(st.installed));
              els.removeBtn.disabled = false;
            }
          } else {
            if (!preserveStatus) {
              els.statusEl.textContent = tr('piiFilterStatusNotInstalled');
            }
            setVisible(els.installBtn, true);
            els.installBtn.disabled = false;
            setVisible(els.removeBtn, false);
          }
        },
        onCanceled(els, { setVisible }) {
          setVisible(els.installBtn, true);
          if (els.installBtn) els.installBtn.disabled = false;
          setVisible(els.cancelBtn, false);
          setVisible(els.removeBtn, false);
          return { skipRefresh: true };
        },
        onError(els, { formatted, setVisible }) {
          setVisible(els.installBtn, true);
          if (els.installBtn) els.installBtn.disabled = false;
          setVisible(els.cancelBtn, false);
          setVisible(els.removeBtn, false);
          return { skipRefresh: !formatted.rendered };
        },
        isRemoveBtnDisabled() {
          const piiEnabledEl = document.getElementById('cfg-pii-enabled');
          return Boolean(piiEnabledEl && piiEnabledEl.checked === false);
        },
      }, localModelDeps());
    }
    return piiFilterController;
  }

  function startPiiFilterInstall() {
    const c = ensurePiiFilterController();
    return c ? c.startInstall() : Promise.resolve();
  }
  function executeRemovePiiFilter() {
    const c = ensurePiiFilterController();
    return c ? c.remove() : Promise.resolve();
  }
  function refreshPiiFilterLocalUi(opts) {
    const c = ensurePiiFilterController();
    return c ? c.refresh(opts) : Promise.resolve();
  }
  function bindPiiFilterLocalButtons() {
    const c = ensurePiiFilterController();
    if (c) c.bindButtons();
  }
  window.__onPiiInstall = function (reqId, stage, state, done, total, message) {
    const c = ensurePiiFilterController();
    if (c) c.onInstallEvent(reqId, stage, state, done, total, message);
  };

  function closeSettings() {
    const ctrl = ensureSettingsModal();
    if (ctrl) ctrl.close();
  }

  function restoreLiveConfigFromSnapshot() {
    const ctrl = ensureSettingsModal();
    if (ctrl) ctrl.restoreLiveConfigFromSnapshot();
  }

  function cancelSettings() {
    const ctrl = ensureSettingsModal();
    if (ctrl && typeof ctrl.requestCancel === 'function') {
      ctrl.requestCancel();
      return;
    }
    restoreLiveConfigFromSnapshot();
    closeSettings();
  }

  var lastDetectedProvider = null;

  function renderProviderDetectLine() {
    const lineEl = lastDetectedProvider == null ? null : document.getElementById('text-provider-detect-line');
    if (!lineEl) return;
    const providerLabelKeys = {
      ollama: 'providerOllama',
      gemini: 'providerGemini',
      'openai-compatible': 'providerOpenAICompatible'
    };
    const key = providerLabelKeys[lastDetectedProvider];
    lineEl.textContent = key ? t('llmProtocolDetected', { protocol: t(key) }) : t('llmProtocolUnknown');
  }

  const TEXT_PROVIDER_PRESETS = {
    gemini: {
      baseUrl: 'https://generativelanguage.googleapis.com',
      defaultModel: 'gemini-3.8-flash',
      fastModel: 'gemini-3.5-flash-lite',
      thinkingModel: 'gemini-4-argon',
      models: [
        { id: 'gemini-4-argon', label: 'Gemini 4 Argon (Google Cloud / Coding & Reasoning)' },
        { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Google Cloud / Fast Daily & Agentic)' },
        { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Google Cloud / Fast & High Quality)' },
        { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (Google Cloud / Free Tier & Light)' },
        { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview (Google Cloud / Deep Reasoning)' }
      ]
    },
    openai: {
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-6.1-sol',
      fastModel: 'gpt-6-luna',
      thinkingModel: 'gpt-6-astra',
      models: [
        { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol (OpenAI / Balanced Flagship)' },
        { id: 'gpt-6-astra', label: 'GPT-6 Astra (OpenAI / Complex Reasoning & Agents)' },
        { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra (OpenAI / Visual & Writing)' },
        { id: 'gpt-6-luna', label: 'GPT-6 Luna (OpenAI / Fast & Cost Effective)' }
      ]
    },
    claude: {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'anthropic/claude-sonnet-5-5',
      fastModel: 'anthropic/claude-haiku-5-5',
      thinkingModel: 'anthropic/claude-opus-5-5',
      models: [
        { id: 'anthropic/claude-sonnet-5-5', label: 'Claude 5.5 Sonnet (Anthropic / Coding & Writing)' },
        { id: 'anthropic/claude-haiku-5-5', label: 'Claude 5.5 Haiku (Anthropic / Ultra Fast)' },
        { id: 'anthropic/claude-opus-5-5', label: 'Claude 5.5 Opus (Anthropic / Heavy Knowledge Work)' },
        { id: 'anthropic/claude-fable-5-2', label: 'Claude 5.2 Fable (Anthropic / Top-Tier Reasoning)' }
      ]
    },
    sakana: {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'sakana/evollm-jp-v1-7b',
      models: [
        { id: 'sakana/evollm-jp-v1-7b', label: 'EvoLLM-JP (Sakana AI / Japanese Evolutionary Model)' }
      ]
    },
    deepseek: {
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      fastModel: 'deepseek-chat',
      thinkingModel: 'deepseek-reasoner',
      models: [
        { id: 'deepseek-chat', label: 'DeepSeek-V4 (DeepSeek / High Performance & Low Cost)' },
        { id: 'deepseek-reasoner', label: 'DeepSeek-R1 (DeepSeek / Deep Reasoning)' }
      ]
    },
    qwen: {
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      defaultModel: 'qwen-plus',
      fastModel: 'qwen-turbo',
      thinkingModel: 'qwen-max',
      models: [
        { id: 'qwen-plus', label: 'Qwen 3.6 Plus (Alibaba / Balanced)' },
        { id: 'qwen-max', label: 'Qwen Max (Alibaba / Flagship)' },
        { id: 'qwen-turbo', label: 'Qwen Turbo (Alibaba / Fast)' },
        { id: 'qwen-coder-plus', label: 'Qwen Coder Plus (Alibaba / Code Specialist)' }
      ]
    },
    moonshot: {
      baseUrl: 'https://api.moonshot.cn/v1',
      defaultModel: 'moonshot-v1-8k',
      models: [
        { id: 'moonshot-v1-8k', label: 'Moonshot Kimi v1 8K (Moonshot AI)' },
        { id: 'moonshot-v1-32k', label: 'Moonshot Kimi v1 32K (Moonshot AI / Long Context)' },
        { id: 'moonshot-v1-128k', label: 'Moonshot Kimi v1 128K (Moonshot AI / Extra Long)' }
      ]
    },
    mistral: {
      baseUrl: 'https://api.mistral.ai/v1',
      defaultModel: 'mistral-large-latest',
      fastModel: 'mistral-small-latest',
      thinkingModel: 'mistral-large-latest',
      models: [
        { id: 'mistral-large-latest', label: 'Mistral Large (Mistral AI / Flagship)' },
        { id: 'mistral-small-latest', label: 'Mistral Small (Mistral AI / Fast)' },
        { id: 'codestral-latest', label: 'Codestral (Mistral AI / Coding Specialist)' }
      ]
    },
    openrouter: {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'google/gemini-3.8-flash',
      fastModel: 'google/gemini-4-hydrogen',
      thinkingModel: 'google/gemini-4-argon',
      models: [
        { id: 'google/gemini-4-argon', label: 'Gemini 4 Argon (OpenRouter)' },
        { id: 'google/gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (OpenRouter)' },
        { id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash (OpenRouter)' },
        { id: 'anthropic/claude-sonnet-5-5', label: 'Claude 5.5 Sonnet (OpenRouter)' },
        { id: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol (OpenRouter)' },
        { id: 'deepseek/deepseek-chat', label: 'DeepSeek V4 (OpenRouter)' },
        { id: 'meta-llama/llama-4-maverick', label: 'Llama 4 Maverick (Meta / OpenRouter)' }
      ]
    },
    groq: {
      baseUrl: 'https://api.groq.com/openai/v1',
      defaultModel: 'llama-4-maverick-17b-128e-instruct',
      models: [
        { id: 'llama-4-maverick-17b-128e-instruct', label: 'Llama 4 Maverick 17B (Meta via Groq / Ultra Fast)' },
        { id: 'llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B (Meta via Groq / Long Context)' },
        { id: 'qwen-3-32b', label: 'Qwen 3 32B (Alibaba via Groq)' }
      ]
    },
    ollama: {
      baseUrl: 'http://localhost:11434',
      defaultModel: 'gemma4:latest',
      fastModel: 'qwen3:latest',
      thinkingModel: 'deepseek-r1:latest',
      models: [
        { id: 'gemma4:latest', label: 'Gemma 4 (Ollama / Local Google Open Weights)' },
        { id: 'qwen3:latest', label: 'Qwen 3 (Ollama / Local Japanese & Coding)' },
        { id: 'llama4:latest', label: 'Llama 4 (Ollama / Meta)' },
        { id: 'deepseek-r1:latest', label: 'DeepSeek R1 (Ollama / Reasoning)' }
      ]
    },
    lmstudio: {
      baseUrl: 'http://localhost:1234/v1',
      defaultModel: 'local-model',
      models: [
        { id: 'local-model', label: 'Currently loaded model in LM Studio' }
      ]
    },
    'syki-lite': {
      baseUrl: 'syki-lite://local',
      defaultModel: 'syki-lite-v7',
      fastModel: 'syki-lite-v7-mini',
      thinkingModel: 'syki-lite-v7',
      models: [
        { id: 'syki-lite-v7', label: 'syki-lite v7 (Qwen3.5-4B edama / Q4_K_M Recommended)' },
        { id: 'syki-lite-v7-mini', label: 'syki-lite v7-mini (Qwen3.5-2B edama / Q4_K_M Ultra-Light)' },
        { id: 'syki-lite-v5', label: 'syki-lite v5 (Qwen3-4B / Legacy)' }
      ]
    }
  };

  function syncTextProviderSelect() {
    const sel = document.getElementById('cfg-text-provider');
    const url = (document.getElementById('cfg-base-url') && document.getElementById('cfg-base-url').value.trim()) || '';
    if (!sel) return;
    if (url.includes('generativelanguage.googleapis.com')) {
      sel.value = 'gemini';
    } else if (url.includes('api.deepseek.com')) {
      sel.value = 'deepseek';
    } else if (url.includes('dashscope') || url.includes('aliyuncs.com')) {
      sel.value = 'qwen';
    } else if (url.includes('moonshot.cn')) {
      sel.value = 'moonshot';
    } else if (url.includes('api.mistral.ai')) {
      sel.value = 'mistral';
    } else if (url.startsWith('syki-lite://')) {
      sel.value = 'syki-lite';
    } else if (url.includes('11434')) {
      sel.value = 'ollama';
    } else if (url.includes('1234')) {
      sel.value = 'lmstudio';
    } else if (url.includes('api.openai.com')) {
      sel.value = 'openai';
    } else if (url.includes('openrouter.ai')) {
      const model = (document.getElementById('cfg-model') && document.getElementById('cfg-model').value.trim()) || '';
      if (model.includes('claude')) sel.value = 'claude';
      else if (model.includes('sakana')) sel.value = 'sakana';
      else sel.value = 'openrouter';
    } else if (url.includes('groq.com')) {
      sel.value = 'groq';
    } else {
      sel.value = 'custom';
    }
    if (typeof refreshLiteLocalUi === 'function') refreshLiteLocalUi();
  }

  function updateModelSuggestionsList(models, datalistId = 'text-model-suggestions') {
    const dl = document.getElementById(datalistId);
    if (!dl || !Array.isArray(models)) return;
    dl.innerHTML = '';
    models.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m.id || m.name || m;
      if (m.label) opt.textContent = m.label;
      dl.appendChild(opt);
    });
  }

  function bindSettingsProviderControls() {
    const cfgTextProviderEl = document.getElementById('cfg-text-provider');
    if (cfgTextProviderEl) {
      cfgTextProviderEl.addEventListener('change', () => {
        const val = cfgTextProviderEl.value;
        const preset = TEXT_PROVIDER_PRESETS[val];
        if (!preset) return;
        const baseUrlInput = document.getElementById('cfg-base-url');
        const modelInput = document.getElementById('cfg-model');
        const fastModelInput = document.getElementById('cfg-fast-model');
        const thinkingModelInput = document.getElementById('cfg-thinking-model');
        if (baseUrlInput) baseUrlInput.value = preset.baseUrl;
        if (modelInput && val !== 'custom') {
          modelInput.value = preset.defaultModel;
        }
        const fastProviderEl = document.getElementById('cfg-fast-provider');
        const thinkingProviderEl = document.getElementById('cfg-thinking-provider');
        if (fastModelInput && val !== 'custom' && (!fastProviderEl || fastProviderEl.value === 'inherit')) {
          fastModelInput.value = preset.fastModel || preset.defaultModel || '';
        }
        if (thinkingModelInput && val !== 'custom' && (!thinkingProviderEl || thinkingProviderEl.value === 'inherit')) {
          thinkingModelInput.value = preset.thinkingModel || preset.defaultModel || '';
        }
        updateModelSuggestionsList(preset.models, 'text-model-suggestions');
        if (!fastProviderEl || fastProviderEl.value === 'inherit') {
          updateModelSuggestionsList(preset.models, 'fast-model-suggestions');
        }
        if (!thinkingProviderEl || thinkingProviderEl.value === 'inherit') {
          updateModelSuggestionsList(preset.models, 'thinking-model-suggestions');
        }
        syncCloudQuickPickChips(val);
        debouncedUpdateLLMProviderDetection();
      });
    }
    const quickPicksEl = document.getElementById('ai-cloud-quick-picks');
    if (quickPicksEl && !quickPicksEl.dataset.bound) {
      quickPicksEl.dataset.bound = '1';
      quickPicksEl.addEventListener('click', (e) => {
        const chip = e.target && e.target.closest ? e.target.closest('.ai-cloud-chip[data-provider]') : null;
        if (!chip) return;
        const provider = chip.getAttribute('data-provider');
        const provSel = document.getElementById('cfg-text-provider');
        if (provSel && provider) {
          provSel.value = provider;
          provSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        syncCloudQuickPickChips(provider);
        const keyInput = document.getElementById('cfg-api-key');
        if (keyInput) keyInput.focus();
      });
    }
    bindTierProviderSelect('cfg-fast-provider', 'cfg-fast-url', 'cfg-fast-model', 'cfg-fast-key', 'fast-model-suggestions', 'fastModel');
    bindTierProviderSelect('cfg-thinking-provider', 'cfg-thinking-url', 'cfg-thinking-model', 'cfg-thinking-key', 'thinking-model-suggestions', 'thinkingModel');
    bindModelBaseUrlAutoFill('cfg-model', 'cfg-base-url', 'llm', (url) => {
      syncTextProviderDropdown(url);
      debouncedUpdateLLMProviderDetection();
    });
    bindModelBaseUrlAutoFill('cfg-auto-model', 'cfg-auto-base-url', 'llm');
    bindModelBaseUrlAutoFill('cfg-action-model', 'cfg-action-base-url', 'action');
    bindModelBaseUrlAutoFill('cfg-vision-model', 'cfg-vision-base-url', 'llm');
    bindModelBaseUrlAutoFill('cfg-semantic-model', 'cfg-semantic-base-url', 'embed');
  }

  function bindTierProviderSelect(selectId, urlId, modelId, keyId, datalistId, tierKey) {
    const selEl = document.getElementById(selectId);
    if (!selEl) return;
    selEl.addEventListener('change', () => {
      const val = selEl.value;
      const urlEl = document.getElementById(urlId);
      const modelEl = document.getElementById(modelId);
      const keyEl = document.getElementById(keyId);
      if (val === 'inherit') {
        if (urlEl) urlEl.value = '';
        if (keyEl) keyEl.value = '';
        const stdProvider = document.getElementById('cfg-text-provider')?.value;
        const stdPreset = TEXT_PROVIDER_PRESETS[stdProvider];
        if (modelEl && stdPreset && stdProvider !== 'custom') {
          modelEl.value = stdPreset[tierKey] || stdPreset.defaultModel || '';
          updateModelSuggestionsList(stdPreset.models, datalistId);
        }
        return;
      }
      const preset = TEXT_PROVIDER_PRESETS[val];
      if (!preset) return;
      if (urlEl) urlEl.value = preset.baseUrl || '';
      if (modelEl) modelEl.value = preset[tierKey] || preset.defaultModel || '';
      updateModelSuggestionsList(preset.models, datalistId);
    });
  }

  function bindModelBaseUrlAutoFill(modelId, baseUrlId, kind, onApplied) {
    const modelEl = document.getElementById(modelId);
    const baseEl = document.getElementById(baseUrlId);
    if (!modelEl || !baseEl) return;
    const apply = () => {
      if (!window.SykiSettingsModal) return;
      const inferred = window.SykiSettingsModal.inferBaseUrlForModel(modelEl.value, { kind });
      if (!window.SykiSettingsModal.shouldAutoFillBaseUrl(baseEl.value, inferred)) return;
      if (baseEl.value.trim() === inferred) return;
      baseEl.value = inferred;
      baseEl.dispatchEvent(new Event('input', { bubbles: true }));
      baseEl.dispatchEvent(new Event('change', { bubbles: true }));
      if (onApplied) onApplied(inferred);
    };
    modelEl.addEventListener('input', apply);
    modelEl.addEventListener('change', apply);
    modelEl.addEventListener('blur', apply);
  }

  const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
  const ensureModelList = () => window.ModelList ? Promise.resolve() : loadScript('js/model_list.js?v=1.0.1');
  const settingValue = (id) => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
  const textEndpoint = () => ({ baseUrl: settingValue('cfg-base-url'), apiKey: settingValue('cfg-api-key') });
  const visionEndpoint = () => {
    const baseUrl = settingValue('cfg-vision-base-url') || GEMINI_BASE;
    return { baseUrl, apiKey: settingValue('cfg-vision-api-key') || borrowedApiKey(baseUrl, [textEndpoint()]) };
  };
  const imageEndpoint = () => ({
    baseUrl: GEMINI_BASE,
    apiKey: settingValue('cfg-image-api-key') || borrowedApiKey(GEMINI_BASE, [visionEndpoint(), textEndpoint()])
  });
  const semanticEndpoint = () => ({ baseUrl: settingValue('cfg-semantic-base-url') || 'http://localhost:11434', apiKey: settingValue('cfg-semantic-api-key') });
  const fastEndpoint = () => ({
    baseUrl: settingValue('cfg-fast-url') || settingValue('cfg-base-url'),
    apiKey: settingValue('cfg-fast-key') || settingValue('cfg-api-key')
  });
  const thinkingEndpoint = () => ({
    baseUrl: settingValue('cfg-thinking-url') || settingValue('cfg-base-url'),
    apiKey: settingValue('cfg-thinking-key') || settingValue('cfg-api-key')
  });
  const syncTierPresetSuggestionsOnFocus = (providerSelectId, datalistId) => {
    const sel = document.getElementById(providerSelectId);
    const prov = (!sel || sel.value === 'inherit') ? (document.getElementById('cfg-text-provider')?.value || '') : sel.value;
    const preset = TEXT_PROVIDER_PRESETS[prov];
    if (preset && Array.isArray(preset.models)) {
      updateModelSuggestionsList(preset.models, datalistId);
    }
  };

  function bindSettingsModelListControls() {
    const textModelField = { input: document.getElementById('cfg-model'), kind: 'text', endpoint: textEndpoint };
    [
      textModelField,
      { input: document.getElementById('cfg-fast-model'), kind: 'text', tier: 'fast', endpoint: fastEndpoint, onFocus: () => syncTierPresetSuggestionsOnFocus('cfg-fast-provider', 'fast-model-suggestions') },
      { input: document.getElementById('cfg-thinking-model'), kind: 'text', tier: 'thinking', endpoint: thinkingEndpoint, onFocus: () => syncTierPresetSuggestionsOnFocus('cfg-thinking-provider', 'thinking-model-suggestions') },
      { input: document.getElementById('cfg-vision-model'), kind: 'text', endpoint: visionEndpoint },
      { input: document.getElementById('cfg-voice-model-rt'), kind: 'voice', endpoint: visionEndpoint },
      { input: document.getElementById('cfg-voice-model-bt'), kind: 'voice', endpoint: visionEndpoint },
      { input: document.getElementById('cfg-voice-refine-model'), kind: 'text', endpoint: visionEndpoint },
      { input: document.getElementById('cfg-image-model'), kind: 'image', endpoint: imageEndpoint },
      { input: document.getElementById('cfg-semantic-model'), kind: 'embed', endpoint: semanticEndpoint }
    ].forEach(field => {
      if (field.input) field.input.addEventListener('focus', () => {
        if (field.onFocus) field.onFocus();
        ensureModelList().then(() => ModelList.refreshIfStale(field), () => {});
      });
    });

    const btnFetchModelsEl = document.getElementById('btn-fetch-models');
    if (btnFetchModelsEl) {
      btnFetchModelsEl.addEventListener('click', async () => {
        if (!textEndpoint().baseUrl) {
          showMessage(t('pleaseEnterBaseUrl') || 'Base URLを入力してください', 3000, { important: true });
          return;
        }
        btnFetchModelsEl.disabled = true;
        const originalText = btnFetchModelsEl.textContent;
        btnFetchModelsEl.textContent = '⏳ Fetching...';
        try {
          await ensureModelList();
          const n = await ModelList.refresh(textModelField);
          if (n > 0) {
            showMessage(`Found ${n} models! Model list updated.`, 3000);
            const modelInput = textModelField.input;
            if (modelInput && !modelInput.value.trim() && modelInput.list && modelInput.list.options[0]) {
              modelInput.value = modelInput.list.options[0].value;
            }
          } else {
            showMessage('No models returned from endpoint.', 3000, { important: true });
          }
        } catch (err) {
          showMessage(`Fetch models failed: ${err.message || String(err)}`, 4000, { important: true });
        } finally {
          btnFetchModelsEl.disabled = false;
          btnFetchModelsEl.textContent = originalText;
        }
      });
    }

    const cfgLanguageSelect = document.getElementById('cfg-language');
    if (cfgLanguageSelect) {
      cfgLanguageSelect.onchange = () => {
        S.config.general.language = cfgLanguageSelect.value;
        const imeCheckbox = document.getElementById('cfg-ime-guardian');
        if (imeCheckbox && S.platformCapabilities.nativeImeSwitch !== false && !S.hasPersistedImeGuardianSetting) {
          imeCheckbox.checked = (cfgLanguageSelect.value === 'ja');
        }
        applyLanguage();
      };
    }
  }

  function readAppearanceControls() {
    const el = (id) => document.getElementById(id);
    const next = Object.assign({}, S.config.appearance || {});
    if (el('cfg-look')) next.look = el('cfg-look').value;
    if (el('cfg-high-contrast')) next.highContrast = el('cfg-high-contrast').getAttribute('aria-pressed') === 'true';
    if (el('cfg-theme')) next.accent = el('cfg-theme').value;
    if (el('cfg-accent-custom-hex')) next.accentCustom = el('cfg-accent-custom-hex').value;
    if (el('cfg-editor-font')) next.editorFont = el('cfg-editor-font').value;
    if (el('cfg-bars')) next.bars = el('cfg-bars').value;
    if (el('cfg-auto-hide')) next.autoHide = el('cfg-auto-hide').checked;
    if (el('cfg-split-boundary')) next.splitBoundary = el('cfg-split-boundary').value;
    return window.Appearance.normalize(next, S.config.general && S.config.general.theme);
  }

  function showAppearanceControls(ap) {
    const el = (id) => document.getElementById(id);
    if (!ap) {
      if (el('cfg-theme')) el('cfg-theme').value = (S.config.general && S.config.general.theme) || 'olive';
      return;
    }
    if (el('cfg-look')) el('cfg-look').value = ap.look;
    if (el('cfg-high-contrast')) {
      const hcOn = ap.highContrast === true;
      el('cfg-high-contrast').setAttribute('aria-pressed', hcOn ? 'true' : 'false');
      el('cfg-high-contrast').textContent = hcOn ? t('highContrastOn') : t('highContrastOff');
    }
    if (el('cfg-theme')) el('cfg-theme').value = ap.accent;
    if (el('cfg-accent-custom-hex')) el('cfg-accent-custom-hex').value = ap.accentCustom;
    if (el('cfg-accent-custom') && ap.accentCustom) el('cfg-accent-custom').value = ap.accentCustom;
    if (el('cfg-editor-font')) el('cfg-editor-font').value = ap.editorFont;
    if (el('cfg-bars')) el('cfg-bars').value = ap.bars;
    if (el('cfg-auto-hide')) el('cfg-auto-hide').checked = ap.autoHide !== false;
    if (el('cfg-split-boundary')) el('cfg-split-boundary').value = ap.splitBoundary;
    refreshAppearanceChrome(ap);
  }

  function refreshAppearanceChrome(ap) {
    const row = document.getElementById('accent-custom-row');
    if (row) row.classList.toggle('hidden', ap.accent !== 'custom');
    document.querySelectorAll('#accent-swatches .accent-swatch').forEach((b) => {
      b.setAttribute('aria-pressed', b.getAttribute('data-accent') === ap.accent ? 'true' : 'false');
    });
    const own = document.getElementById('accent-swatch-custom');
    if (own) {
      if (ap.accentCustom) own.style.setProperty('--swatch-custom', ap.accentCustom);
      else own.style.removeProperty('--swatch-custom');
    }
  }

  function isAppearanceDirty() {
    if (!window.Appearance || !S.openedConfigSnapshot) return false;
    return window.Appearance.signature(readAppearanceControls()) !== window.Appearance.signature(window.Appearance.fromConfig(S.openedConfigSnapshot));
  }

  function previewAppearance() {
    if (!window.Appearance) return;
    const ap = readAppearanceControls();
    refreshAppearanceChrome(ap);
    S.appearancePreviewing = true;
    applyAppearance(ap);
    const modal = getSettingsModal();
    if (modal && !modal.classList.contains('hidden') && S.settingsModalController && typeof S.settingsModalController.notifyUserEdit === 'function') {
      S.settingsModalController.notifyUserEdit();
    }
  }

  function seedCustomAccent() {
    const hexEl = document.getElementById('cfg-accent-custom-hex');
    const pick = document.getElementById('cfg-accent-custom');
    if (!hexEl || !pick || window.Appearance.normHex(hexEl.value)) return;
    const shown = window.getComputedStyle ? String(window.getComputedStyle(document.body).getPropertyValue('--accent-color') || '').trim() : '';
    const seed = window.Appearance.normHex(shown) || window.Appearance.normHex(pick.value);
    hexEl.value = seed;
    if (seed) pick.value = seed;
  }

  function wireAppearanceControls() {
    const el = (id) => document.getElementById(id);
    if (el('cfg-look')) el('cfg-look').onchange = previewAppearance;
    if (el('cfg-high-contrast')) {
      el('cfg-high-contrast').onclick = () => {
        const btn = el('cfg-high-contrast');
        const next = btn.getAttribute('aria-pressed') !== 'true';
        btn.setAttribute('aria-pressed', next ? 'true' : 'false');
        btn.textContent = next ? t('highContrastOn') : t('highContrastOff');
        previewAppearance();
      };
    }
    if (el('cfg-theme')) {
      el('cfg-theme').onchange = () => {
        if (el('cfg-theme').value === 'custom' && window.Appearance) seedCustomAccent();
        previewAppearance();
      };
    }
    const swatches = Array.from(document.querySelectorAll('#accent-swatches .accent-swatch'));
    swatches.forEach((b, idx) => {
      b.onclick = () => {
        const themeEl = el('cfg-theme');
        if (!themeEl) return;
        themeEl.value = b.getAttribute('data-accent');
        if (typeof themeEl.dispatchEvent === 'function' && typeof Event === 'function') {
          themeEl.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (typeof themeEl.onchange === 'function') {
          themeEl.onchange();
        }
      };
      b.onkeydown = (e) => {
        if (!e || e.altKey || e.ctrlKey || e.metaKey) return;
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % swatches.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + swatches.length) % swatches.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = swatches.length - 1;
        if (nextIdx >= 0 && swatches[nextIdx]) {
          e.preventDefault();
          swatches[nextIdx].focus();
        }
      };
    });
    if (el('cfg-accent-custom')) {
      el('cfg-accent-custom').oninput = () => {
        if (el('cfg-accent-custom-hex')) el('cfg-accent-custom-hex').value = el('cfg-accent-custom').value;
        previewAppearance();
      };
    }
    if (el('cfg-accent-custom-hex')) {
      el('cfg-accent-custom-hex').oninput = () => {
        const hex = window.Appearance ? window.Appearance.normHex(el('cfg-accent-custom-hex').value) : '';
        if (!hex) return; // half typed: wait for a whole color
        if (el('cfg-accent-custom')) el('cfg-accent-custom').value = hex;
        previewAppearance();
      };
      el('cfg-accent-custom-hex').onblur = () => {
        const hex = window.Appearance ? window.Appearance.normHex(el('cfg-accent-custom-hex').value) : '';
        if (hex) el('cfg-accent-custom-hex').value = hex;
      };
    }
    if (el('cfg-editor-font')) el('cfg-editor-font').onchange = previewAppearance;
    if (el('cfg-bars')) el('cfg-bars').onchange = previewAppearance;
    if (el('cfg-auto-hide')) el('cfg-auto-hide').onchange = previewAppearance;
    if (el('cfg-split-boundary')) el('cfg-split-boundary').onchange = previewAppearance;
    if (el('btn-editor-font-default')) {
      el('btn-editor-font-default').onclick = () => {
        if (el('cfg-editor-font')) el('cfg-editor-font').value = '';
        previewAppearance();
      };
    }
  }

  let settingsSearchHooksBound = false;
  function bindSettingsSearchHooksOnce() {
    if (settingsSearchHooksBound) return;
    if (!window.SettingsCompact || typeof window.SettingsCompact.setSearchHooks !== 'function') return;
    settingsSearchHooksBound = true;
    window.SettingsCompact.setSearchHooks({
      prepareSearch: () => {
        const toolbarHost = getLayoutToolbarHostEl();
        const contextHost = getLayoutContextHostEl();
        const toolbarEmpty = !toolbarHost || toolbarHost.children.length === 0;
        const contextEmpty = !contextHost || contextHost.children.length === 0;
        if (toolbarEmpty || contextEmpty) {
          const hadContextMenu = !!document.getElementById('context-menu');
          const pending = renderLayoutEditors();
          if (!hadContextMenu && pending && typeof pending.then === 'function') {
            pending.then(() => {
              const currentContextHost = getLayoutContextHostEl();
              const searchEl = document.getElementById('cfg-settings-search');
              if (currentContextHost && currentContextHost.children.length > 0
                && searchEl && String(searchEl.value || '').trim()
                && window.SettingsCompact && typeof window.SettingsCompact.reapplySearch === 'function') {
                window.SettingsCompact.reapplySearch(document);
              }
            });
          }
        }
      },
      syncShortcutsFilter: (query) => {
        const q = query || '';
        const el = document.getElementById('cfg-shortcuts-filter');
        if (el) el.value = q;
        const pane = getPaneShortcuts();
        const paneHidden = !pane || pane.classList.contains('hidden');
        if (paneHidden) {
          S.shortcutsTableDirty = true;
          return countMatchingShortcuts(q);
        }
        renderShortcutsTable(true);
        return countMatchingShortcuts(q);
      }
    });
  }

  let settingsControlsBound = false;
  function bindSettingsModalControlsOnce() {
    if (settingsControlsBound) return;
    const modal = getSettingsModal();
    if (!modal) return;
    settingsControlsBound = true;

    const tabBtnGeneral = getTabBtnGeneral();
    const tabBtnModel = getTabBtnModel();
    const tabBtnMedia = getTabBtnMedia();
    const tabBtnTools = getTabBtnTools();
    const tabBtnShortcuts = getTabBtnShortcuts();
    if (tabBtnGeneral) tabBtnGeneral.onclick = () => switchSettingsTab('general');
    if (tabBtnModel) tabBtnModel.onclick = () => switchSettingsTab('model');
    if (tabBtnMedia) tabBtnMedia.onclick = () => switchSettingsTab('media');
    if (tabBtnTools) tabBtnTools.onclick = () => switchSettingsTab('tools');
    if (tabBtnShortcuts) tabBtnShortcuts.onclick = () => switchSettingsTab('shortcuts');

    const btnBrowseNoteDir = document.getElementById('btn-browse-note-dir');
    if (btnBrowseNoteDir) {
      btnBrowseNoteDir.onclick = async () => {
        if (!window.backend || !window.backend.openFolder) return;
        try {
          const selected = await withNativeDialog(() => window.backend.openFolder());
          const input = document.getElementById('cfg-default-note-dir');
          if (selected && input) input.value = selected;
        } catch (e) {
          console.error('Failed to open the folder dialog for new notes:', e);
        }
      };
    }

    const btnBrowseScrapDir = document.getElementById('btn-browse-scrap-dir');
    if (btnBrowseScrapDir) {
      btnBrowseScrapDir.onclick = async () => {
        if (window.backend && window.backend.openFolder) {
          try {
            const selected = await withNativeDialog(() => window.backend.openFolder());
            if (selected) {
              const input = document.getElementById('cfg-scrap-dir');
              if (input) input.value = selected;
            }
          } catch (e) {
            console.error('Failed to open scrap folder dialog:', e);
          }
        }
      };
    }

    const btnForgetCloudConsent = getBtnForgetCloudConsent();
    if (btnForgetCloudConsent) {
      btnForgetCloudConsent.onclick = () => {
        if (!S.config.general) return;
        S.config.general.cloudConsent = {};
        renderCloudConsentRow();
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.notifyUserEdit === 'function') ctrl.notifyUserEdit();
        showMessage(t('cloudConsentForgotten'), 4000);
      };
    }

    const btnLayoutReset = getBtnLayoutReset();
    if (btnLayoutReset) {
      btnLayoutReset.onclick = async () => {
        const layoutApi = window.ChromeLayout;
        if (!layoutApi) return;
        layoutApi.reset('toolbar', layoutApi.ensureLayout(S.config, 'toolbar'));
        layoutApi.reset('context', layoutApi.ensureLayout(S.config, 'context'));
        await renderLayoutEditors();
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.updateDirtyUi === 'function') ctrl.updateDirtyUi();
      };
    }

    const shortcutsFilterEl = document.getElementById('cfg-shortcuts-filter');
    if (shortcutsFilterEl && !shortcutsFilterEl.dataset.wired) {
      shortcutsFilterEl.dataset.wired = '1';
      shortcutsFilterEl.addEventListener('input', () => {
        renderShortcutsTable(true);
      });
      shortcutsFilterEl.addEventListener('keydown', (e) => {
        if (!e || e.key !== 'Escape') return;
        if (!String(shortcutsFilterEl.value || '').length) return;
        e.preventDefault();
        e.stopPropagation();
        shortcutsFilterEl.value = '';
        renderShortcutsTable(true);
      });
    }

    bindSettingsSearchHooksOnce();

    const btnResetShortcuts = getBtnResetShortcuts();
    if (btnResetShortcuts) {
      btnResetShortcuts.onclick = () => {
        S.config.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS);
        clearShortcutParseCache();
        S.activeRecordingAction = null;
        S.shortcutsTableDirty = true;
        renderShortcutsTable();
        updateShortcutLabels();
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.updateDirtyUi === 'function') ctrl.updateDirtyUi();
      };
    }

    const sendToSection = document.getElementById('sendto-section');
    const sendToCard = document.getElementById('sendto-card');
    if (!hasSendToBackend) {
      const sendToFold = sendToSection && sendToSection.closest && sendToSection.closest('details.settings-section');
      if (sendToFold) sendToFold.classList.add('hidden');
      if (sendToSection) sendToSection.classList.add('hidden');
      if (sendToCard) sendToCard.classList.add('hidden');
    }
    function bindSendToActionButton(buttonId, backendMethodName) {
      const btn = document.getElementById(buttonId);
      if (!btn) return;
      btn.addEventListener('click', async () => {
        const hint = document.getElementById('sendto-result-hint');
        if (!window.backend || typeof window.backend[backendMethodName] !== 'function') return;
        try {
          await window.backend[backendMethodName]();
          if (hint) { hint.textContent = ''; }
        } catch (e) {
          if (hint) hint.textContent = t('sendToInstallFailed', { err: (e && e.message) || String(e) });
        }
        refreshSendToStatus();
      });
    }
    bindSendToActionButton('btn-install-sendto', 'installSendToShortcut');
    bindSendToActionButton('btn-uninstall-sendto', 'uninstallSendToShortcut');

    bindGhostLocalButtons();
    bindDecisionLocalButtons();
    bindLiteLocalButtons();
    bindPiiFilterLocalButtons();
    bindSettingsProviderControls();
    bindSettingsModelListControls();
    wireAppearanceControls();
    if (typeof bindPluginsHubToolbarOnce === 'function') {
      bindPluginsHubToolbarOnce();
    }

    modal.querySelectorAll('.btn-get-gemini-key').forEach(btn => {
      btn.onclick = () => {
        const url = 'https://aistudio.google.com/app/apikey';
        if (window.backend && window.backend.openExternal) {
          window.backend.openExternal(url);
        } else {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      };
    });

    modal.querySelectorAll('.link-external').forEach(link => {
      link.onclick = (e) => {
        e.preventDefault();
        const url = link.getAttribute('href');
        if (url) {
          if (window.backend && window.backend.openExternal) {
            window.backend.openExternal(url);
          } else {
            window.open(url, '_blank', 'noopener,noreferrer');
          }
        }
      };
    });

    const cancelBtn = document.getElementById('btn-cancel-settings');
    const saveBtn = document.getElementById('btn-save-settings');
    const discardBtn = document.getElementById('btn-discard-settings');
    const keepEditingBtn = document.getElementById('btn-keep-editing-settings');
    if (cancelBtn) cancelBtn.onclick = cancelSettings;
    if (saveBtn) saveBtn.onclick = saveSettingsFromModal;
    if (discardBtn) {
      discardBtn.onclick = () => {
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.cancel === 'function') ctrl.cancel();
        else { restoreLiveConfigFromSnapshot(); closeSettings(); }
      };
    }
    if (keepEditingBtn) {
      keepEditingBtn.onclick = () => {
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.hideDiscardBar === 'function') ctrl.hideDiscardBar({ restoreFocus: true });
      };
    }
  }

  async function saveSettingsFromModal() {
    const settingsCtrl = ensureSettingsModal();
    if (settingsCtrl && typeof settingsCtrl.validateForm === 'function') {
      const validation = settingsCtrl.validateForm();
      if (!validation.valid) return;
    }
    S.config.text.baseUrl = document.getElementById('cfg-base-url').value.trim() || 'http://localhost:11434';
    S.config.text.model = document.getElementById('cfg-model').value.trim() || 'qwen2.5:latest';
    S.config.text.apiKey = document.getElementById('cfg-api-key').value.trim();
    S.config.text.systemPrompt = document.getElementById('cfg-system-prompt').value.trim();
    const readPositiveOrZero = (id) => {
      const el = document.getElementById(id);
      if (!el) return 0;
      const n = parseInt(String(el.value || '').trim(), 10);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    S.config.text.maxOutputChars = readPositiveOrZero('cfg-text-max-output');
    S.config.text.fastMaxInputChars = readPositiveOrZero('cfg-fast-max-input');
    S.config.text.forceThinkingInputChars = readPositiveOrZero('cfg-force-thinking-input');
    S.config.textFast = {
      ...(S.config.textFast || {}),
      baseUrl: (document.getElementById('cfg-fast-url')?.value || '').trim(),
      model: (document.getElementById('cfg-fast-model')?.value || '').trim(),
      apiKey: (document.getElementById('cfg-fast-key')?.value || '').trim(),
      maxOutputChars: readPositiveOrZero('cfg-fast-max-output')
    };
    S.config.textThinking = {
      ...(S.config.textThinking || {}),
      baseUrl: (document.getElementById('cfg-thinking-url')?.value || '').trim(),
      model: (document.getElementById('cfg-thinking-model')?.value || '').trim(),
      apiKey: (document.getElementById('cfg-thinking-key')?.value || '').trim(),
      maxOutputChars: readPositiveOrZero('cfg-thinking-max-output')
    };

    S.config.autocomplete.enabled = document.getElementById('cfg-auto-enabled').checked;
    S.config.autocomplete.baseUrl = document.getElementById('cfg-auto-base-url').value.trim() || 'http://localhost:11434';
    S.config.autocomplete.model = document.getElementById('cfg-auto-model').value.trim() || 'qwen2.5:latest';
    S.config.autocomplete.apiKey = document.getElementById('cfg-auto-api-key').value.trim();
    const saveAutoTokensEl = document.getElementById('cfg-auto-tokens');
    if (saveAutoTokensEl) {
      S.config.autocomplete.maxTokens = clampNumber(saveAutoTokensEl.value, 5, 100, 30);
    }

    if (!S.config.action) S.config.action = {};
    const saveActionIntentRouterEl = document.getElementById('cfg-action-intent-router');
    if (saveActionIntentRouterEl) S.config.action.intentRouter = !!saveActionIntentRouterEl.checked;
    const saveActionBaseEl = document.getElementById('cfg-action-base-url');
    if (saveActionBaseEl) S.config.action.baseUrl = saveActionBaseEl.value.trim();
    const saveActionModelEl = document.getElementById('cfg-action-model');
    if (saveActionModelEl) S.config.action.model = saveActionModelEl.value.trim() || 'gemini-decision-1';
    const saveActionKeyEl = document.getElementById('cfg-action-api-key');
    if (saveActionKeyEl) S.config.action.apiKey = saveActionKeyEl.value.trim();

    S.config.vision.baseUrl = document.getElementById('cfg-vision-base-url').value.trim() || 'https://generativelanguage.googleapis.com';
    S.config.vision.model = document.getElementById('cfg-vision-model').value.trim() || 'gemini-flash-lite-latest';
    S.config.vision.apiKey = document.getElementById('cfg-vision-api-key').value.trim();
    S.config.vision.prompt = document.getElementById('cfg-vision-prompt').value.trim();

    const saveInheritEl = document.getElementById('cfg-inherit-to-all');
    if (saveInheritEl) {
      S.config.general.inheritTextConnection = saveInheritEl.checked;
      if (saveInheritEl.checked) {
        if (!S.config.vision.baseUrl || S.config.vision.baseUrl === 'https://generativelanguage.googleapis.com') {
          S.config.vision.baseUrl = S.config.text.baseUrl;
        }
        if (!S.config.vision.apiKey && S.config.text.apiKey) {
          S.config.vision.apiKey = S.config.text.apiKey;
        }
        if (!S.config.image) S.config.image = {};
        if (!S.config.image.apiKey && S.config.text.apiKey) {
          S.config.image.apiKey = S.config.text.apiKey;
        }
      }
    }

    const saveTabBarTopEl = document.getElementById('cfg-tab-bar-top');
    if (saveTabBarTopEl) {
      S.config.general.tabBarTop = saveTabBarTopEl.checked;
      applyTabBarTop();
    }
    const saveTabDockEl = document.getElementById('cfg-tab-dock');
    if (saveTabDockEl) {
      S.config.general.tabDock = saveTabDockEl.checked;
      applyTabDock();
    }
    const saveRewriteHistLinkEl = document.getElementById('cfg-rewrite-history-link');
    if (saveRewriteHistLinkEl) {
      S.config.general.rewriteHistoryLink = saveRewriteHistLinkEl.checked;
    }

    if (!S.config.voice) S.config.voice = {};
    [['-rt', 'realtime'], ['-bt', 'batch']].forEach(([sfx, name]) => {
      const modelEl = document.getElementById('cfg-voice-model' + sfx);
      const styleEl = document.getElementById('cfg-voice-api-style' + sfx);
      if (!modelEl && !styleEl) return;
      const old = S.config.voice[name] && typeof S.config.voice[name] === 'object' ? S.config.voice[name] : {};
      S.config.voice[name] = Object.assign({}, old, {
        model: modelEl ? (modelEl.value.trim() || 'gemini-transcribe-1') : old.model,
        apiStyle: styleEl ? (styleEl.value || 'auto') : old.apiStyle
      });
    });
    const saveVoiceLanguageEl = document.getElementById('cfg-voice-language');
    if (saveVoiceLanguageEl) S.config.voice.languageCodes = textToList(saveVoiceLanguageEl.value, /[\s,、，]+/);
    const saveVoiceModeEl = document.getElementById('cfg-voice-mode');
    if (saveVoiceModeEl) S.config.voice.mode = saveVoiceModeEl.value === 'verbatim' ? 'verbatim' : 'smart';
    const saveVoiceVocabularyEl = document.getElementById('cfg-voice-vocabulary');
    if (saveVoiceVocabularyEl) S.config.voice.customVocabulary = textToList(saveVoiceVocabularyEl.value, /\r?\n/);
    const saveBarVoiceEl = document.getElementById('cfg-bar-voice');
    if (saveBarVoiceEl) S.config.general.barVoice = !!saveBarVoiceEl.checked;
    if (S.barVoice) S.barVoice.refresh();
    const saveVoicePromptEl = document.getElementById('cfg-voice-prompt');
    if (saveVoicePromptEl) S.config.voice.prompt = saveVoicePromptEl.value.trim();
    const saveSystemAudioEl = document.getElementById('cfg-voice-system-audio');
    if (saveSystemAudioEl) S.config.voice.includeSystemAudio = !!saveSystemAudioEl.checked;
    const saveRefineEnabledEl = document.getElementById('cfg-voice-refine-enabled');
    if (saveRefineEnabledEl) {
      const saveRefineModelEl = document.getElementById('cfg-voice-refine-model');
      const prevRefine = S.config.voice.refine && typeof S.config.voice.refine === 'object' ? S.config.voice.refine : {};
      const prevTimeout = Number(prevRefine.timeoutSec);
      S.config.voice.refine = Object.assign({}, prevRefine, {
        enabled: saveRefineEnabledEl.checked,
        model: (saveRefineModelEl && saveRefineModelEl.value.trim()) || 'gemini-flash-lite-latest',
        timeoutSec: Number.isFinite(prevTimeout) && prevTimeout > 0 ? prevTimeout : 5
      });
    }

    if (!S.config.cli) S.config.cli = {};
    const saveCliOpenNewTabEl = document.getElementById('cfg-cli-open-new-tab');
    if (saveCliOpenNewTabEl) S.config.cli.openResultInNewTab = saveCliOpenNewTabEl.checked;
    const saveCliResultPlacementEl = document.getElementById('cfg-cli-result-placement');
    if (saveCliResultPlacementEl) S.config.cli.resultPlacement = saveCliResultPlacementEl.value === 'replace' ? 'replace' : 'below';

    updateActionStatus();

    if (!S.config.image) S.config.image = {};
    const imgApiKeyEl = document.getElementById('cfg-image-api-key');
    if (imgApiKeyEl) S.config.image.apiKey = imgApiKeyEl.value.trim();
    const imgModelEl = document.getElementById('cfg-image-model');
    if (imgModelEl) {
      const enteredModel = imgModelEl.value.trim();
      S.config.image.model = enteredModel || 'gemini-3.1-flash-lite-image';
    }
    const imgAspectEl = document.getElementById('cfg-image-aspect-ratio');
    if (imgAspectEl) S.config.image.aspectRatio = imgAspectEl.value || '16:9';
    const imgResEl = document.getElementById('cfg-image-resolution');
    if (imgResEl) S.config.image.resolution = imgResEl.value || '1024';

    if (window.Appearance) {
      S.config.appearance = readAppearanceControls();
      S.config.general.theme = window.Appearance.legacyThemeFor(S.config.appearance, S.config.general.theme);
    } else {
      const themeSelect = document.getElementById('cfg-theme');
      if (themeSelect) S.config.general.theme = themeSelect.value || 'olive';
    }
    const mermaidToneSelect = document.getElementById('cfg-mermaid-tone');
    if (mermaidToneSelect && window.MermaidTone) {
      const snapGeneral = (S.openedConfigSnapshot && S.openedConfigSnapshot.general) || {};
      const lookBefore = window.Appearance ? window.Appearance.normalize(S.openedConfigSnapshot && S.openedConfigSnapshot.appearance, snapGeneral.theme).look : 'ink';
      const lookAfter = window.Appearance && S.config.appearance ? S.config.appearance.look : lookBefore;
      const prevSelectVal = window.MermaidTone.resolveToneForSettingsSelect
        ? window.MermaidTone.resolveToneForSettingsSelect(snapGeneral.mermaidTone, snapGeneral.mermaidBgStyle)
        : (snapGeneral.mermaidTone === undefined ? 'auto' : window.MermaidTone.normalizeTone(snapGeneral.mermaidTone));
      const nextTone = window.MermaidTone.toneToSave(mermaidToneSelect.value, prevSelectVal, lookBefore, lookAfter);
      S.config.general.mermaidTone = nextTone;
      if (window.MermaidTone.normalizeTone(mermaidToneSelect.value) !== prevSelectVal ||
          (nextTone === 'auto' && prevSelectVal !== 'auto')) {
        if (typeof window.MermaidTone.toneToBgStyle === 'function') {
          S.config.general.mermaidBgStyle = window.MermaidTone.toneToBgStyle(nextTone);
        }
      }
    }
    const saveDiagramDetailSelect = document.getElementById('cfg-diagram-detail');
    if (saveDiagramDetailSelect) {
      S.config.general.diagramDetail = saveDiagramDetailSelect.value || 'balanced';
    }
    const saveDiagramStyleSelect = document.getElementById('cfg-diagram-style');
    if (saveDiagramStyleSelect) {
      S.config.general.diagramStyle = saveDiagramStyleSelect.value || 'material';
    }
    const saveSykiDiagramCb = document.getElementById('cfg-syki-diagram-enabled');
    if (saveSykiDiagramCb) {
      S.config.general.sykiDiagramEnabled = Boolean(
        S.diagramModelInstalled === true && saveSykiDiagramCb.checked && !saveSykiDiagramCb.disabled
      );
      syncInlineDiagramToggleUi();
    }
    S.config.general.language = document.getElementById('cfg-language').value || 'en';
    S.config.general.restoreSession = document.getElementById('cfg-restore-session').checked;
    S.config.general.autoSave = document.getElementById('cfg-autosave').checked;
    const saveNoteDirEl = document.getElementById('cfg-default-note-dir');
    if (saveNoteDirEl) S.config.general.defaultNoteDir = saveNoteDirEl.value.trim();
    S.config.general.pasteImageOcr = document.getElementById('cfg-paste-image-ocr').checked;
    const savePasteHtmlMdEl = document.getElementById('cfg-paste-html-md');
    if (savePasteHtmlMdEl) S.config.general.pasteHtmlAsMarkdown = savePasteHtmlMdEl.checked;
    const imeGuardianSaveCheckbox = document.getElementById('cfg-ime-guardian');
    if (imeGuardianSaveCheckbox) {
      S.config.general.imeGuardian = imeGuardianSaveCheckbox.checked;
    }
    const imeRetypeSaveCheckbox = document.getElementById('cfg-ime-retype');
    if (imeRetypeSaveCheckbox) S.config.general.imeGuardianRetype = imeRetypeSaveCheckbox.checked;
    const imeReverseSaveCheckbox = document.getElementById('cfg-ime-reverse');
    if (imeReverseSaveCheckbox) S.config.general.imeGuardianReverse = imeReverseSaveCheckbox.checked;
    const aiCorrectionSaveCheckbox = document.getElementById('cfg-ai-correction');
    if (aiCorrectionSaveCheckbox) {
      S.config.general.aiCorrection = aiCorrectionSaveCheckbox.checked;
    }
    const commentStyleSaveSelect = document.getElementById('cfg-comment-style');
    if (commentStyleSaveSelect) {
      S.config.general.commentStyle = commentStyleSaveSelect.value === 'block' ? 'block' : 'line';
    }
    const cursorAuraSaveCheckbox = document.getElementById('cfg-cursor-aura');
    if (cursorAuraSaveCheckbox) {
      S.config.general.cursorAura = cursorAuraSaveCheckbox.checked;
      if (!S.config.general.cursorAura) {
        hideCursorAura(true);
      } else {
        triggerCursorAuraDebounced();
      }
    }
    const trayResidentSaveCheckbox = document.getElementById('cfg-tray-resident');
    if (trayResidentSaveCheckbox) {
      S.config.general.trayResident = trayResidentSaveCheckbox.checked;
    }
    const splitViewOnStartupSaveCheckbox = document.getElementById('cfg-split-view-on-startup');
    if (splitViewOnStartupSaveCheckbox) {
      S.config.general.splitViewOnStartup = splitViewOnStartupSaveCheckbox.checked;
    }
    const checkUpdatesSaveCheckbox = document.getElementById('cfg-check-updates');
    if (checkUpdatesSaveCheckbox) S.config.general.checkUpdates = checkUpdatesSaveCheckbox.checked;

    if (window.PiiMasker && typeof window.localStorage !== 'undefined') {
      const { enabledEl, confirmModeEl, keyEl, entitiesEl, contactEl, idEl, finEl, techEl } = getPiiSettingsElements();
      if (keyEl && entitiesEl && contactEl && idEl && finEl && techEl) {
        const savedPii = window.PiiMasker.saveMaskSettings(window.localStorage, {
          enabled: enabledEl ? enabledEl.checked : true,
          confirmMode: confirmModeEl ? confirmModeEl.value : 'ask',
          groups: {
            key: keyEl.checked,
            entities: entitiesEl.checked,
            contact: contactEl.checked,
            id: idEl.checked,
            fin: finEl.checked,
            tech: techEl.checked
          }
        });
        if (typeof window.PiiMasker.saveDictionary === 'function' && document.getElementById('cfg-pii-dict-list')) {
          pendingPiiDictionary = window.PiiMasker.saveDictionary(window.localStorage, pendingPiiDictionary);
        }
        if (!savedPii.enabled || savedPii.confirmMode === 'auto') {
          setPredictStatus('ok');
        }
      }
    }

    const prev = S.openedConfigSnapshot || {};
    const prevShortcuts = prev.shortcuts || {};
    const prevGeneral = prev.general || {};
    const prevAppearanceSignature = window.Appearance ? window.Appearance.signature(window.Appearance.normalize(prev.appearance, prevGeneral.theme)) : '';

    if (!S.config.scraps) S.config.scraps = {};
    const saveScrapDirEl = document.getElementById('cfg-scrap-dir');
    if (saveScrapDirEl) {
      S.config.scraps.scrapDir = saveScrapDirEl.value.trim() || '~/Documents/syki-sok/scraps';
    }

    if (window.SpeechSettings) window.SpeechSettings.save(S.config);
    if (window.SemanticSettings) window.SemanticSettings.save(S.config);

    if (S.config.general.theme !== prevGeneral.theme || S.appearancePreviewing || appearanceSignature() !== prevAppearanceSignature) {
      applyTheme();
    }
    if (S.config.general.language !== prevGeneral.language) {
      applyLanguage();
    }
    renderAutosaveStatus();
    renderImeStatus();
    refreshStatusAI();
    if (window.MermaidTone && (
      window.MermaidTone.normalizeTone(S.config.general.mermaidTone) !== window.MermaidTone.normalizeTone(prevGeneral.mermaidTone) ||
      window.MermaidTone.normalizeBgStyle(S.config.general.mermaidBgStyle) !== window.MermaidTone.normalizeBgStyle(prevGeneral.mermaidBgStyle)
    )) {
      redrawAllMermaidPreviews();
    }

    const prevShortcut = (prevShortcuts && prevShortcuts.globalSummon) || DEFAULT_SHORTCUTS.globalSummon;
    const prevQuickCapture = quickCaptureShortcutOf(prevShortcuts);
    const curShortcut = (S.config.shortcuts && S.config.shortcuts.globalSummon) || DEFAULT_SHORTCUTS.globalSummon;
    if (curShortcut !== prevShortcut) {
      updateShortcutLabels();
    }

    const textModelConfigured = window.FirstRun
      ? !window.FirstRun.isDefaultTextModel(S.config.text)
      : !!(S.config.text.baseUrl || S.config.text.model || S.config.text.apiKey);
    if (textModelConfigured && S.config.general && S.config.general.aiChoiceMade !== true) {
      S.config.general.aiChoiceMade = true;
      S.aiChoiceDismissedForSession = true;
      setInlinePromptChoiceState(false);
    }

    closeSettings();
    saveSessionDebounced();
    const initialSavePromise = savePersistentConfig().then((saved) => {
      if (saved !== false) showMessage(t('settingsSaved'), 2000);
      return saved;
    }).catch(e => {
      console.warn('Failed to save config persistently:', e);
      return false;
    });

    syncGlobalShortcutsOnSave(prevShortcut, prevQuickCapture, initialSavePromise);
  };


  const UPDATE_API_URL = 'https://api.github.com/repos/youshinh/syki/releases/latest';
  const UPDATE_CHECK_TIMEOUT_MS = 15000;

  let updateState = { status: 'idle', latest: '', current: '', url: '' };
  let updateCheckPromise = null;
  let updateNoticeQueuedFor = ''; // the version whose "newer version" notice is on screen or waiting its turn (see showStartupNotice)
  let appVersionCache = '';

  function updateCheckAtStartup() {
    return !(S.config.general && S.config.general.checkUpdates === false);
  }

  async function appVersionString() {
    let currentVersion = '2.0.14';
    if (window.backend && typeof window.backend.getAppVersion === 'function') {
      try {
        const v = await window.backend.getAppVersion();
        if (v) currentVersion = String(v).replace(/^v/, '').trim();
      } catch (_) {}
    }
    appVersionCache = currentVersion;
    return currentVersion;
  }

  function releaseNotesUrlFor(version) {
    return (window.AboutDialog && window.AboutDialog.releaseNotesUrl) ? window.AboutDialog.releaseNotesUrl(version) : 'https://github.com/youshinh/syki/releases';
  }

  function applyUpdateBadge() {
    if (!helpUpdateBadge || !btnHelp) return;
    if (updateState.status === 'checking' || updateState.status === 'error') return; // keep what is shown until an answer comes
    let dismissedVersion = '';
    try {
      dismissedVersion = localStorage.getItem('syki_dismissed_update_version') || '';
    } catch (_) {}
    if (updateState.status === 'newer' && dismissedVersion !== updateState.latest) {
      const overflowClass = (window.ChromeLayout && window.ChromeLayout.OVERFLOW_CLASS) || 'header-overflow-hidden';
      const helpReachable = helpButtonVisible() || (btnHelp.classList.contains(overflowClass) && !btnHelp.classList.contains('layout-hidden'));
      if (helpReachable) {
        helpUpdateBadge.classList.remove('hidden');
        const tooltip = `${t('helpUpdateAvailable') || 'Update available'}: v${updateState.latest}`;
        btnHelp.title = tooltip;
        helpUpdateBadge.title = tooltip;
      } else {
        helpUpdateBadge.classList.add('hidden');
        if (!(window.AboutDialog && window.AboutDialog.isOpen && window.AboutDialog.isOpen()) && updateNoticeQueuedFor !== updateState.latest) {
          const latest = updateState.latest;
          updateNoticeQueuedFor = latest; // a second check while it waits must not queue it twice
          showStartupNotice(t('updateFoundHidden', { latest: 'v' + latest }), 9000, () => {
            try {
              localStorage.setItem('syki_dismissed_update_version', latest);
            } catch (_) {}
          });
        }
      }
    } else {
      helpUpdateBadge.classList.add('hidden');
    }
    syncHeaderOverflowUpdateBadge();
  }

  function helpButtonVisible() {
    if (!btnHelp || typeof btnHelp.getBoundingClientRect !== 'function') return false;
    const rect = btnHelp.getBoundingClientRect();
    return !!(rect && (rect.width || rect.height));
  }

  function checkForAppUpdates() {
    if (updateCheckPromise) return updateCheckPromise;
    updateState = Object.assign({}, updateState, { status: 'checking' });
    const run = (async () => {
      let timer = null;
      try {
        const control = typeof AbortController === 'function' ? new AbortController() : null;
        const limit = new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            if (control) control.abort();
            reject(new Error('timeout'));
          }, UPDATE_CHECK_TIMEOUT_MS);
        });
        const ask = (async () => {
          if (window.backend && typeof window.backend.checkAppUpdate === 'function') {
            return await window.backend.checkAppUpdate();
          }
          const init = { headers: { 'Accept': 'application/vnd.github.v3+json' }, cache: 'no-cache' };
          if (control) init.signal = control.signal;
          const resp = await fetch(UPDATE_API_URL, init);
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          return resp.json();
        })();
        ask.catch(() => {}); // the loser of the race may fail later: nobody is waiting for it
        const data = await Promise.race([ask, limit]);
        const latestTag = String((data && data.tag_name) || '').replace(/^v/, '').trim();
        if (!latestTag) throw new Error('no release tag');
        const currentVersion = await appVersionString();
        updateState = {
          status: isNewerVersion(latestTag, currentVersion) ? 'newer' : 'current',
          latest: latestTag,
          current: currentVersion,
          url: releaseNotesUrlFor(latestTag)
        };
      } catch (e) {
        updateState = Object.assign({}, updateState, { status: 'error' });
      } finally {
        clearTimeout(timer);
      }
      applyUpdateBadge();
      return updateState;
    })();
    updateCheckPromise = run;
    const done = () => { if (updateCheckPromise === run) updateCheckPromise = null; };
    run.then(done, done);
    return run;
  }

  function openExternalUrl(url) {
    if (window.backend && window.backend.openExternal) {
      window.backend.openExternal(url);
    } else {
      window.open(url, '_blank');
    }
  }

  async function openAboutDialog() {
    closeHelpMenu(false);
    try {
      await Promise.all([
        ensureModalHydrated('about-modal', 'partials/about-modal.html'),
        ensureFeature('about')
      ]);
    } catch (e) {
      console.warn('The About dialog assets could not load:', e);
    }
    if (!window.AboutDialog) {
      openExternalUrl('https://github.com/youshinh/syki/releases');
      return null;
    }
    return window.AboutDialog.open({
      t: t,
      language: (S.config.general && S.config.general.language) || 'en',
      userAgent: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
      getVersion: () => appVersionCache,
      getInfo: async () => {
        let info = null;
        if (window.backend && typeof window.backend.getAppInfo === 'function') {
          try { info = await window.backend.getAppInfo(); } catch (_) { info = null; }
        }
        const version = await appVersionString();
        return info ? Object.assign({}, info, { version: info.version || version }) : { version: version };
      },
      getUpdateState: () => updateState,
      checkNow: () => checkForAppUpdates(),
      isCheckAtStartup: updateCheckAtStartup,
      openExternal: openExternalUrl,
      openFolder: async (folder) => {
        if (!window.backend || !window.backend.openPath) throw new Error('openPath is unavailable');
        await window.backend.openPath(folder, '');
      },
      copyText: copyTextToClipboard
    }).catch((e) => {
      console.warn('The About dialog could not open:', e);
    });
  }

  let helpMenuHandlers = null;
  let helpMenuController = null;

  function isHelpMenuOpen() {
    if (helpMenuController) return helpMenuController.isOpen();
    return !!S.helpMenu && !S.helpMenu.classList.contains('hidden');
  }

  function restoreHelpMenuFocus() {
    const helpRect = btnHelp && typeof btnHelp.getBoundingClientRect === 'function' ? btnHelp.getBoundingClientRect() : null;
    const moreRect = btnHeaderOverflow && typeof btnHeaderOverflow.getBoundingClientRect === 'function' ? btnHeaderOverflow.getBoundingClientRect() : null;
    const target = (helpRect && (helpRect.width || helpRect.height))
      ? btnHelp
      : ((moreRect && (moreRect.width || moreRect.height)) ? btnHeaderOverflow : getActiveEditor());
    if (target && typeof target.focus === 'function') target.focus();
  }

  function positionHelpMenu() {
    if (!S.helpMenu) return;
    let rect = (btnHelp && typeof btnHelp.getBoundingClientRect === 'function') ? btnHelp.getBoundingClientRect() : null;
    if ((!rect || (!rect.width && !rect.height)) && btnHeaderOverflow && typeof btnHeaderOverflow.getBoundingClientRect === 'function') {
      const moreRect = btnHeaderOverflow.getBoundingClientRect();
      if (moreRect && (moreRect.width || moreRect.height)) rect = moreRect;
    }
    if (!rect || (!rect.width && !rect.height)) {
      const headerEl = document.getElementById('header');
      const headerRect = (headerEl && typeof headerEl.getBoundingClientRect === 'function') ? headerEl.getBoundingClientRect() : null;
      if (headerRect && (headerRect.width || headerRect.height)) {
        rect = { bottom: headerRect.bottom, right: Math.max(8, headerRect.right - 8) };
      } else {
        rect = { bottom: 36, right: Math.max(8, (window.innerWidth || 0) - 8) };
      }
    }
    S.helpMenu.style.top = Math.round(rect.bottom + 6) + 'px';
    S.helpMenu.style.right = Math.max(8, Math.round(window.innerWidth - rect.right)) + 'px';
  }

  function prepareHelpMenuOpen() {
    if (!S.helpMenu) return false;
    const known = updateState.status === 'newer';
    if (S.helpMenuUpdate) S.helpMenuUpdate.classList.toggle('hidden', !known);
    if (known) {
      if (S.helpMenuUpdateText) S.helpMenuUpdateText.textContent = t('helpMenuUpdateText', { latest: 'v' + updateState.latest, current: 'v' + updateState.current });
      try {
        localStorage.setItem('syki_dismissed_update_version', updateState.latest);
      } catch (_) {}
      applyUpdateBadge();
    }
    S.helpMenu.setAttribute('aria-label', t('helpTitle'));
    return known;
  }

  function handleHelpMenuArrowKey(e) {
    if (!S.helpMenu || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    if (!isHelpMenuOpen()) return;
    const items = Array.prototype.filter.call(S.helpMenu.querySelectorAll('button'), (b) => b.offsetParent !== null);
    if (!items.length) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? items.length - 1 : at - 1);
    items[next].focus();
  }

  let helpMenuBound = false;
  function bindHelpMenuOnce() {
    if (helpMenuBound) return;
    const menu = S.helpMenu || (document && document.getElementById && document.getElementById('help-menu'));
    if (!menu) return;
    helpMenuBound = true;
    S.helpMenu = menu;
    S.helpMenuUpdate = S.helpMenuUpdate || (document && document.getElementById && document.getElementById('help-menu-update'));
    S.helpMenuUpdateText = S.helpMenuUpdateText || (document && document.getElementById && document.getElementById('help-menu-update-text'));
    S.btnHelpMenuNotes = S.btnHelpMenuNotes || (document && document.getElementById && document.getElementById('help-menu-notes'));
    S.btnHelpMenuWelcome = S.btnHelpMenuWelcome || (document && document.getElementById && document.getElementById('help-menu-welcome'));
    S.btnHelpMenuShortcuts = S.btnHelpMenuShortcuts || (document && document.getElementById && document.getElementById('help-menu-shortcuts'));
    S.btnHelpMenuAbout = S.btnHelpMenuAbout || (document && document.getElementById && document.getElementById('help-menu-about'));

    if (btnHelp && S.helpMenu && window.A11y && typeof window.A11y.bindPopover === 'function') {
      btnHelp.onclick = null;
      helpMenuController = window.A11y.bindPopover({
        trigger: btnHelp,
        popover: S.helpMenu,
        onOpen: () => prepareHelpMenuOpen(),
        position: positionHelpMenu,
        initialFocus: () => (updateState.status === 'newer' ? S.btnHelpMenuNotes : (S.btnHelpMenuWelcome || S.btnHelpMenuAbout)),
        restoreFocus: restoreHelpMenuFocus
      });
      S.helpMenu.addEventListener('keydown', handleHelpMenuArrowKey);
    }
    if (S.btnHelpMenuWelcome) {
      S.btnHelpMenuWelcome.onclick = () => {
        closeHelpMenu(false);
        openWelcomeNoteTab();
      };
    }
    if (S.btnHelpMenuShortcuts) {
      S.btnHelpMenuShortcuts.onclick = () => {
        closeHelpMenu(false);
        openSettings('shortcuts');
      };
    }
    if (S.btnHelpMenuAbout) S.btnHelpMenuAbout.onclick = () => { closeHelpMenu(false); openAboutDialog(); };
    if (S.btnHelpMenuNotes) {
      S.btnHelpMenuNotes.onclick = () => {
        closeHelpMenu(true);
        openExternalUrl(updateState.url || releaseNotesUrlFor(updateState.latest));
      };
    }
  }

  bindHelpMenuOnce();
  if (btnHelp && !helpMenuController) {
    btnHelp.onclick = () => { openHelpMenu(); };
  }

  function closeHelpMenu(refocus) {
    if (!isHelpMenuOpen()) return;
    if (helpMenuController) {
      helpMenuController.close({ focus: !!refocus });
      return;
    }
    S.helpMenu.classList.add('hidden');
    if (btnHelp) btnHelp.setAttribute('aria-expanded', 'false');
    if (helpMenuHandlers) {
      document.removeEventListener('mousedown', helpMenuHandlers.down, true);
      document.removeEventListener('keydown', helpMenuHandlers.key, true);
      helpMenuHandlers = null;
    }
    if (refocus) restoreHelpMenuFocus();
  }

  async function openHelpMenu() {
    if (!S.helpMenu) {
      try {
        await ensureModalHydrated('help-menu', 'partials/help-menu.html', bindHelpMenuOnce);
      } catch (_) {
        openAboutDialog();
        return;
      }
    }
    if (!S.helpMenu) {
      openAboutDialog();
      return;
    }
    if (helpMenuController) {
      helpMenuController.toggle();
      return;
    }
    if (isHelpMenuOpen()) {
      closeHelpMenu(true);
      return;
    }
    const known = prepareHelpMenuOpen();
    positionHelpMenu();
    S.helpMenu.classList.remove('hidden');
    if (btnHelp) btnHelp.setAttribute('aria-expanded', 'true');
    helpMenuHandlers = {
      down: (e) => {
        if (S.helpMenu.contains(e.target) || (btnHelp && btnHelp.contains(e.target))) return;
        closeHelpMenu(false);
      },
      key: (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeHelpMenu(true);
        } else if (e.key === 'Tab') {
          closeHelpMenu(true);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          handleHelpMenuArrowKey(e);
        }
      }
    };
    document.addEventListener('mousedown', helpMenuHandlers.down, true);
    document.addEventListener('keydown', helpMenuHandlers.key, true);
    const first = known ? S.btnHelpMenuNotes : (S.btnHelpMenuWelcome || S.btnHelpMenuAbout);
    if (first && typeof first.focus === 'function') first.focus();
  }


  const SHORTCUT_GROUPS = [
    {
      titleKey: 'shortcutGroupFile',
      actions: [
        { key: 'newTab', labelKey: 'shortcutActionNewTab' },
        { key: 'openFile', labelKey: 'shortcutActionOpenFile' },
        { key: 'openFolder', labelKey: 'shortcutActionOpenFolder' },
        { key: 'saveFile', labelKey: 'shortcutActionSaveFile' },
        { key: 'saveFileAs', labelKey: 'shortcutActionSaveFileAs' },
        { key: 'closeTab', labelKey: 'shortcutActionCloseTab' },
        { key: 'reopenClosedTab', labelKey: 'shortcutActionReopenClosedTab' },
        { key: 'exportPlainText', labelKey: 'shortcutActionExportPlainText' }
      ]
    },
    {
      titleKey: 'shortcutGroupEdit',
      actions: [
        { key: 'find', labelKey: 'shortcutActionFind' },
        { key: 'searchScraps', labelKey: 'searchScrapsTitle' },
        { key: 'replace', labelKey: 'shortcutActionReplace' },
        { key: 'gotoLine', labelKey: 'shortcutActionGotoLine' },
        { key: 'gotoHeading', labelKey: 'shortcutActionGotoHeading' },
        { key: 'quickPick', labelKey: 'shortcutActionQuickPick' },
        { key: 'insertDate', labelKey: 'shortcutActionInsertDate' }
      ]
    },
    {
      titleKey: 'shortcutGroupFormat',
      actions: [
        { key: 'formatBold', labelKey: 'shortcutActionFormatBold' },
        { key: 'formatItalic', labelKey: 'shortcutActionFormatItalic' },
        { key: 'formatStrikethrough', labelKey: 'shortcutActionFormatStrikethrough' },
        { key: 'formatInlineCode', labelKey: 'shortcutActionFormatInlineCode' },
        { key: 'formatLink', labelKey: 'shortcutActionFormatLink' },
        { key: 'formatHeading1', labelKey: 'shortcutActionFormatHeading1' },
        { key: 'formatHeading2', labelKey: 'shortcutActionFormatHeading2' },
        { key: 'formatHeading3', labelKey: 'shortcutActionFormatHeading3' },
        { key: 'formatHeading4', labelKey: 'shortcutActionFormatHeading4' },
        { key: 'formatHeading5', labelKey: 'shortcutActionFormatHeading5' },
        { key: 'formatHeading6', labelKey: 'shortcutActionFormatHeading6' },
        { key: 'formatBulletList', labelKey: 'shortcutActionFormatBulletList' },
        { key: 'formatOrderedList', labelKey: 'shortcutActionFormatOrderedList' },
        { key: 'formatTaskList', labelKey: 'shortcutActionFormatTaskList' }
      ]
    },
    {
      titleKey: 'shortcutGroupLine',
      actions: [
        { key: 'moveLineUp', labelKey: 'shortcutActionMoveLineUp' },
        { key: 'moveLineDown', labelKey: 'shortcutActionMoveLineDown' },
        { key: 'duplicateLineUp', labelKey: 'shortcutActionDuplicateLineUp' },
        { key: 'duplicateLineDown', labelKey: 'shortcutActionDuplicateLineDown' },
        { key: 'deleteLine', labelKey: 'shortcutActionDeleteLine' },
        { key: 'insertLineBelow', labelKey: 'shortcutActionInsertLineBelow' },
        { key: 'insertLineAbove', labelKey: 'shortcutActionInsertLineAbove' },
        { key: 'commentToggle', labelKey: 'shortcutActionCommentToggle' }
      ]
    },
    {
      titleKey: 'shortcutGroupResult',
      actions: [
        { key: 'resultNext', labelKey: 'shortcutActionResultNext' },
        { key: 'resultPrev', labelKey: 'shortcutActionResultPrev' },
        { key: 'resultCopy', labelKey: 'shortcutActionResultCopy' },
        { key: 'resultDelete', labelKey: 'shortcutActionResultDelete' },
        { key: 'resultConfirm', labelKey: 'shortcutActionResultConfirm' }
      ]
    },
    {
      titleKey: 'shortcutGroupCLI',
      actions: [
        { key: 'commandBar', labelKey: 'shortcutActionCommandBar' },
        { key: 'runCliFilter', labelKey: 'shortcutActionRunCliFilter' },
        { key: 'runAiCli', labelKey: 'shortcutActionRunAiCli' }
      ]
    },
    {
      titleKey: 'shortcutGroupView',
      actions: [
        { key: 'togglePreview', labelKey: 'shortcutActionTogglePreview' },
        { key: 'previewToSide', labelKey: 'shortcutActionPreviewToSide' },
        { key: 'toggleSplit', labelKey: 'shortcutActionToggleSplit' },
        { key: 'zenMode', labelKey: 'shortcutActionZenMode' },
        { key: 'focusChrome', labelKey: 'shortcutActionFocusChrome' },
        { key: 'toggleFullscreen', labelKey: 'shortcutActionToggleFullscreen' },
        { key: 'toggleMaximize', labelKey: 'shortcutActionToggleMaximize' },
        { key: 'minimize', labelKey: 'shortcutActionMinimize' },
        { key: 'globalSummon', labelKey: 'shortcutActionGlobalSummon', needsBackend: 'updateGlobalShortcut', needsCapability: 'globalHotkey' },
        { key: 'quickCapture', labelKey: 'shortcutActionQuickCapture', needsBackend: 'openQuickCapture', needsCapability: 'globalHotkey' }
      ]
    },
    {
      titleKey: 'shortcutGroupAI',
      actions: [
        { key: 'inlinePrompt', labelKey: 'shortcutActionInlinePrompt', needsBackend: 'queryLLMAsync' },
        { key: 'rewriteSelection', labelKey: 'shortcutActionRewriteSelection', needsBackend: 'queryLLMAsync' },
        { key: 'aiCorrection', labelKey: 'shortcutActionAICorrection', needsBackend: 'queryLLMAsync' },
        { key: 'convertMermaid', labelKey: 'shortcutActionConvertMermaid', needsBackend: 'queryLLMAsync' },
        { key: 'mermaidToImage', labelKey: 'shortcutActionMermaidToImage', needsBackend: 'generateImageAsync' },
        { key: 'voiceInput', labelKey: 'shortcutActionVoiceInput' },
        { key: 'voiceInputRaw', labelKey: 'shortcutActionVoiceInputRaw' },
        { key: 'voiceRefineToggle', labelKey: 'shortcutActionVoiceRefineToggle' }
      ]
    },
    {
      titleKey: 'shortcutGroupGeneral',
      actions: [
        { key: 'openSettings', labelKey: 'shortcutActionOpenSettings' }
      ]
    }
  ];

  function getActionLabelKey(actionKey) {
    for (const group of SHORTCUT_GROUPS) {
      const found = group.actions.find(a => a.key === actionKey);
      if (found) return found.labelKey;
    }
    return actionKey;
  }

  function findShortcutConflict(comboStr, excludeKey) {
    if (!comboStr) return null;
    const norm = normalizeComboForCompare(comboStr);
    for (const key of getAllShortcutActionKeys()) {
      if (key === excludeKey) continue;
      const existing = getEffectiveShortcut(key);
      if (existing && normalizeComboForCompare(existing) === norm) return key;
    }
    return null;
  }

  function commitShortcutAssignment(actionKey, comboOrEmpty, conflictKeyToClear) {
    if (!S.config.shortcuts) S.config.shortcuts = {};
    if (conflictKeyToClear) {
      S.config.shortcuts[conflictKeyToClear] = '';
    }
    S.config.shortcuts[actionKey] = comboOrEmpty;
    clearShortcutParseCache();
    S.shortcutsTableDirty = true;
    renderShortcutsTable();
    updateShortcutLabels();
  }

  function getMatchingShortcutsForGroup(group, filterTerms) {
    const groupTitle = t(group.titleKey);
    const groupTitleLower = groupTitle.toLowerCase();
    const groupMatches = filterTerms.length > 0 && filterTerms.every(term => groupTitleLower.includes(term));

    const visibleActions = group.actions.filter(act => {
      if (act.needsBackend && !(window.backend && window.backend[act.needsBackend])) return false;
      if (act.needsCapability && S.platformCapabilities && S.platformCapabilities[act.needsCapability] === false) return false;
      if (filterTerms.length === 0 || groupMatches) return true;
      const actLabel = t(act.labelKey).toLowerCase();
      const raw = ((S.config.shortcuts && S.config.shortcuts[act.key] !== undefined)
        ? S.config.shortcuts[act.key]
        : (DEFAULT_SHORTCUTS[act.key] || '')).toLowerCase();
      const haystack = `${actLabel} ${act.key.toLowerCase()} ${raw} ${groupTitleLower}`;
      return filterTerms.every(term => haystack.includes(term));
    });
    return ({ groupTitle, visibleActions });
  }

  function countMatchingShortcuts(query) {
    const filterQuery = String(query || '').trim().toLowerCase();
    const filterTerms = filterQuery ? filterQuery.split(/\s+/).filter(Boolean) : [];
    let total = 0;
    SHORTCUT_GROUPS.forEach(group => {
      const { visibleActions } = getMatchingShortcutsForGroup(group, filterTerms);
      total += visibleActions.length;
    });
    return total;
  }

  function renderShortcutsTable(force) {
    const shortcutsListBody = getShortcutsListBody();
    if (!shortcutsListBody) return;
    if (!force && S.shortcutsTableRendered && !S.shortcutsTableDirty && !S.activeRecordingAction) {
      return;
    }
    const shortcutsHintEl = document.getElementById('shortcuts-hint');
    if (shortcutsHintEl) {
      shortcutsHintEl.textContent = S.activeRecordingAction ? t('shortcutRecordingHint') : t('shortcutsHint');
    }

    const filterInput = document.getElementById('cfg-shortcuts-filter');
    const filterQuery = (filterInput && filterInput.value ? filterInput.value.trim().toLowerCase() : '');
    const filterTerms = filterQuery ? filterQuery.split(/\s+/).filter(Boolean) : [];

    const fragment = document.createDocumentFragment();
    let totalVisible = 0;

    SHORTCUT_GROUPS.forEach(group => {
      const { groupTitle, visibleActions } = getMatchingShortcutsForGroup(group, filterTerms);

      if (visibleActions.length === 0) return;

      const headerTr = document.createElement('tr');
      headerTr.className = 'shortcut-category-row';
      const headerTh = document.createElement('th');
      headerTh.colSpan = 2;
      headerTh.textContent = groupTitle;
      headerTr.appendChild(headerTh);
      fragment.appendChild(headerTr);

      visibleActions.forEach(act => {
        totalVisible++;
        const tr = document.createElement('tr');
        tr.className = 'shortcut-action-row';

        const tdAction = document.createElement('td');
        tdAction.textContent = t(act.labelKey);

        const tdKey = document.createElement('td');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'shortcut-key-btn';
        if (S.activeRecordingAction === act.key) {
          btn.classList.add('recording');
          btn.textContent = t('shortcutPressKey');
        } else {
          const raw = (S.config.shortcuts && S.config.shortcuts[act.key] !== undefined)
            ? S.config.shortcuts[act.key]
            : (DEFAULT_SHORTCUTS[act.key] || '');
          if (raw) {
            btn.textContent = formatShortcutForDisplay(raw);
          } else {
            btn.classList.add('empty');
            btn.textContent = t('shortcutUnassigned');
            btn.title = t('shortcutClickToAssign');
          }
        }

        btn.onclick = (e) => {
          e.stopPropagation();
          if (S.activeRecordingAction === act.key) {
            S.activeRecordingAction = null;
          } else {
            S.activeRecordingAction = act.key;
          }
          renderShortcutsTable(true);
        };

        tdKey.appendChild(btn);
        tr.appendChild(tdAction);
        tr.appendChild(tdKey);
        fragment.appendChild(tr);
      });
    });

    if (totalVisible === 0 && filterQuery) {
      const emptyTr = document.createElement('tr');
      emptyTr.className = 'shortcut-empty-row';
      const emptyTd = document.createElement('td');
      emptyTd.colSpan = 2;
      emptyTd.style.textAlign = 'center';
      emptyTd.style.padding = '16px';
      emptyTd.style.color = 'var(--text-muted)';
      emptyTd.textContent = t('quickPickNoMatch') || 'No matching shortcuts';
      emptyTr.appendChild(emptyTd);
      fragment.appendChild(emptyTr);
    }

    shortcutsListBody.innerHTML = '';
    shortcutsListBody.appendChild(fragment);
    S.shortcutsTableRendered = true;
    S.shortcutsTableDirty = false;
  }

  function physicalCharFromCode(code) {
    if (typeof code !== 'string') return '';
    if (code.slice(0, 3) === 'Key' && code.length === 4) return code.slice(3);
    if (code.slice(0, 5) === 'Digit' && code.length === 6) return code.slice(5);
    const PUNCT = {
      Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
      Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/'
    };
    return PUNCT[code] || '';
  }

  function comboFromKeyEvent(e) {
    const parts = [];
    if (isMac) {
      if (e.ctrlKey) parts.push('Ctrl');
      if (e.metaKey) parts.push('Cmd');
      if (e.altKey) parts.push('Option');
      if (e.shiftKey) parts.push('Shift');
    } else {
      if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
      if (e.shiftKey) parts.push('Shift');
      if (e.altKey) parts.push('Alt');
    }

    let k = e.key;
    if (e.altKey) {
      const physical = physicalCharFromCode(e.code);
      if (physical) k = physical;
    }
    if (k === ' ') k = 'Space';
    else if (k.length === 1) k = k.toUpperCase();
    parts.push(k);
    return parts.join('+');
  }

  window.addEventListener('keydown', (e) => {
    if (S.activeRecordingAction) {
      const _sm = getSettingsModal();
      if (!_sm || _sm.classList.contains('hidden')) {
        S.activeRecordingAction = null;
        return;
      }
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;

      e.preventDefault();
      e.stopPropagation();

      const recordingKey = S.activeRecordingAction;

      if (e.key === 'Escape') {
        S.activeRecordingAction = null;
        renderShortcutsTable();
        return;
      }

      if (e.key === 'Backspace' || e.key === 'Delete') {
        S.activeRecordingAction = null;
        commitShortcutAssignment(recordingKey, '', null);
        return;
      }

      const newCombo = comboFromKeyEvent(e);

      S.activeRecordingAction = null;

      if (isReservedSystemShortcut(newCombo)) {
        renderShortcutsTable();
        showMessage(t('shortcutReservedByApp', { combo: formatShortcutForDisplay(newCombo) }), 4000);
        return;
      }

      const conflictKey = findShortcutConflict(newCombo, recordingKey);
      if (conflictKey) {
        renderShortcutsTable();
        const conflictLabel = t(getActionLabelKey(conflictKey));
        customConfirm(t('shortcutOverwriteConfirm', { action: conflictLabel })).then((confirmed) => {
          if (confirmed) {
            commitShortcutAssignment(recordingKey, newCombo, conflictKey);
          }
        });
        return;
      }

      commitShortcutAssignment(recordingKey, newCombo, null);
    }
  }, true);

  function initDraggablePanels() {
    const PANEL_SELECTOR = [
      '#inline-prompt-bar',
      '#cli-filter-bar',
      '#quick-pick-modal .quick-pick-modal',
      '.scraps-search-dialog',
      '#tab-list-panel',
      '#settings-modal .modal-card'
    ].join(', ');

    const INTERACTIVE_SELECTOR = 'button, input, textarea, a, select, option, details, summary, .quick-pick-item';

    function getTransformXY(el) {
      const tr = (el && el.style && el.style.transform) || '';
      const match = tr.match(/translate(?:3d)?\(\s*(-?[\d.]+)px\s*,\s*(-?[\d.]+)px/);
      if (match) {
        return { x: parseFloat(match[1]) || 0, y: parseFloat(match[2]) || 0 };
      }
      return { x: 0, y: 0 };
    }

    document.addEventListener('dblclick', (e) => {
      if (!e || !e.target || typeof e.target.closest !== 'function') return;
      if (e.target.closest(INTERACTIVE_SELECTOR)) return;
      const panel = e.target.closest(PANEL_SELECTOR);
      if (!panel || !panel.style) return;
      panel.style.transform = 'translate3d(0px, 0px, 0px)';
    });

    let currentPanel = null;
    let isDragging = false;
    let startX = 0;
    let startY = 0;
    let baseTx = 0;
    let baseTy = 0;

    document.addEventListener('pointerdown', (e) => {
      if (!e || e.button !== 0) return;
      if (!e.target || typeof e.target.closest !== 'function') return;
      if (e.target.closest(INTERACTIVE_SELECTOR)) return;

      const panel = e.target.closest(PANEL_SELECTOR);
      if (!panel || !panel.style) return;

      if (panel.matches && panel.matches('#settings-modal .modal-card') && !e.target.closest('.modal-header')) return;

      e.preventDefault();

      currentPanel = panel;
      isDragging = true;
      let hasMoved = false;
      startX = e.clientX;
      startY = e.clientY;

      const currentXY = getTransformXY(panel);
      baseTx = currentXY.x;
      baseTy = currentXY.y;

      document.body.classList.add('is-panel-dragging');

      try { e.target.setPointerCapture(e.pointerId); } catch (_) {}

      const onPointerMove = (ev) => {
        if (!isDragging || !currentPanel) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;

        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
          hasMoved = true;
        }

        const newTx = Math.round(baseTx + dx);
        const newTy = Math.round(baseTy + dy);

        currentPanel.style.transform = `translate3d(${newTx}px, ${newTy}px, 0px)`;
      };

      const onPointerUp = (ev) => {
        if (!isDragging) return;
        isDragging = false;
        document.body.classList.remove('is-panel-dragging');
        if (hasMoved) {
          window.__recentlyDraggedPanel = true;
          setTimeout(() => {
            window.__recentlyDraggedPanel = false;
          }, 150);
        }
        try { ev.target.releasePointerCapture(ev.pointerId); } catch (_) {}
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
        currentPanel = null;
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
    });
  }
  initDraggablePanels();

    return {
      openSettings,
      countMatchingShortcuts,
      renderShortcutsTable,
      isPiiDictionaryDirty,
      syncPiiMaskSettingsUi,
      refreshPiiFilterLocalUi,
      cancelSettings,
      setLastDetectedProvider: (v) => { lastDetectedProvider = v; },
      renderProviderDetectLine,
      TEXT_PROVIDER_PRESETS,
      syncTextProviderSelect,
      showAppearanceControls,
      isAppearanceDirty,
      updateCheckAtStartup,
      checkForAppUpdates,
      openAboutDialog,
      openHelpMenu,
      closeHelpMenu,
      isHelpMenuOpen,
      refreshSendToStatus, updateApiKeyPlaceholders,
      refreshGhostLocalUi, bindGhostLocalButtons, renderLocalModelFeedbackError, clearLocalModelFeedback,
      refreshDecisionLocalUi, bindDecisionLocalButtons, checkDiagramModelInstalled, refreshLiteLocalUi,
      syncInlineDiagramToggleUi, syncInlinePromptDiagramState, bindInlineDiagramListeners,
      setInlineDiagramInstallUi, reopenAskBarForDownload, refreshDiagramLocalUi, bindLiteLocalButtons,
    };
  }

  if (global.__sykiDeferredHost && typeof global.__sykiDeferredHost.register === 'function') {
    global.__sykiDeferredHost.register('settings', initDeferredSettingsHelp);
  } else {
    (global.__sykiDeferredQueue = global.__sykiDeferredQueue || []).push(['settings', initDeferredSettingsHelp]);
  }
})(typeof window !== 'undefined' ? window : globalThis);
