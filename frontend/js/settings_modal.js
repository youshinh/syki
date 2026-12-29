/**
 * SykiSettingsModal — Settings dialog controller, tab orchestration,
 * live-preview snapshot/restore, and LLM provider detection.
 *
 * Extracted from app.js to isolate modal session state behind a clean
 * dependency port (`deps`) while keeping startup config loading in app.js.
 */
(function (global) {
  'use strict';

  function create(deps) {
    const doc = deps.document || global.document;
    const win = deps.window || global;

    let settingsTabTaskTimer = null;
    let modelTabInitialized = false;
    let mediaTabInitialized = false;
    let toolsTabInitialized = false;
    let providerDetectReqToken = 0;
    let openerEl = null;
    let preDiscardFocusEl = null;
    const baselineFormState = new Map();

    const IGNORED_DIRTY_IDS = new Set([
      'cfg-settings-search',
      'cfg-shortcuts-filter',
      'cfg-show-advanced',
      'cfg-text-tier-select',
      'cfg-pii-dict-term',
      'cfg-pii-dict-category',
    ]);

    const APPEARANCE_DIRTY_IDS = new Set([
      'cfg-look',
      'cfg-theme',
      'cfg-accent-custom',
      'cfg-accent-custom-hex',
      'cfg-editor-font',
      'cfg-bars',
      'cfg-auto-hide',
      'cfg-split-boundary',
    ]);

    const URL_VALIDATION_FIELDS = [
      { id: 'cfg-base-url', pane: 'model', allowedProtocols: ['http:', 'https:', 'syki-lite:'] },
      { id: 'cfg-fast-url', pane: 'model', tier: 'fast', allowedProtocols: ['http:', 'https:', 'syki-lite:'] },
      { id: 'cfg-thinking-url', pane: 'model', tier: 'thinking', allowedProtocols: ['http:', 'https:', 'syki-lite:'] },
      { id: 'cfg-auto-base-url', pane: 'model', allowedProtocols: ['http:', 'https:', 'syki-lite:', 'syki-ghost:'] },
      { id: 'cfg-action-base-url', pane: 'model', allowedProtocols: ['http:', 'https:', 'syki-lite:', 'syki-decision:'] },
      { id: 'cfg-vision-base-url', pane: 'media', allowedProtocols: ['http:', 'https:', 'syki-lite:'] },
    ];

    const NUMERIC_VALIDATION_FIELDS = [
      { id: 'cfg-text-max-output', pane: 'model', tier: 'standard', min: 0, max: 32000, allowEmpty: true },
      { id: 'cfg-fast-max-input', pane: 'model', tier: 'fast', min: 0, max: 50000, allowEmpty: true },
      { id: 'cfg-fast-max-output', pane: 'model', tier: 'fast', min: 0, max: 32000, allowEmpty: true },
      { id: 'cfg-force-thinking-input', pane: 'model', tier: 'thinking', min: 0, max: 100000, allowEmpty: true },
      { id: 'cfg-thinking-max-output', pane: 'model', tier: 'thinking', min: 0, max: 100000, allowEmpty: true },
      { id: 'cfg-auto-tokens', pane: 'model', min: 5, max: 100, allowEmpty: false },
    ];

    function translate(key, vars, fallback) {
      if (deps.t) return deps.t(key, vars);
      let s = fallback || key;
      if (vars) {
        Object.keys(vars).forEach((k) => {
          s = s.replace(`{${k}}`, String(vars[k]));
        });
      }
      return s;
    }

    function readControlValue(el) {
      if (!el) return '';
      if (el.type === 'checkbox' || el.type === 'radio') return !!el.checked;
      return String(el.value == null ? '' : el.value);
    }

    function isBaselineIgnoredId(id) {
      if (IGNORED_DIRTY_IDS.has(id)) return true;
      if (typeof deps.isAppearanceDirty === 'function' && APPEARANCE_DIRTY_IDS.has(id)) return true;
      return false;
    }

    function captureBaselineFromContainer(container, clearExisting) {
      if (clearExisting) baselineFormState.clear();
      if (!container || typeof container.querySelectorAll !== 'function') return;
      const controls = container.querySelectorAll('input, select, textarea');
      controls.forEach((el) => {
        if (!el || !el.id || isBaselineIgnoredId(el.id)) return;
        baselineFormState.set(el.id, readControlValue(el));
      });
    }

    function syncBaselineControls(ids) {
      if (!Array.isArray(ids)) return;
      ids.forEach((rawId) => {
        const id = typeof rawId === 'string' ? rawId.replace(/^#/, '') : '';
        if (!id || isBaselineIgnoredId(id)) return;
        const el = doc.getElementById(id);
        if (!el) return;
        baselineFormState.set(id, readControlValue(el));
      });
      updateDirtyUi();
    }

    function isLiveConfigDirty() {
      if (deps.isPiiDictionaryDirty && deps.isPiiDictionaryDirty()) {
        return true;
      }
      if (deps.isAppearanceDirty && deps.isAppearanceDirty()) {
        return true;
      }
      const snap = deps.getSnapshot ? deps.getSnapshot() : null;
      const config = deps.getConfig ? deps.getConfig() : null;
      if (!snap || !config) return false;
      if (config.general && snap.general) {
        if (config.general.language !== snap.general.language) return true;
        if (config.general.theme !== snap.general.theme) return true;
        for (const key of ['toolbarLayout', 'contextMenuLayout', 'cloudConsent']) {
          if (JSON.stringify(config.general[key]) !== JSON.stringify(snap.general[key])) return true;
        }
      }
      if (snap.shortcuts && JSON.stringify(config.shortcuts) !== JSON.stringify(snap.shortcuts)) {
        return true;
      }
      return false;
    }

    function isDirty() {
      for (const [id, initialVal] of baselineFormState.entries()) {
        const el = doc.getElementById(id);
        if (el && readControlValue(el) !== initialVal) return true;
      }
      return isLiveConfigDirty();
    }

    function isDiscardBarVisible() {
      const discardBar = doc.getElementById('settings-discard-bar');
      return !!(discardBar && discardBar.classList && !discardBar.classList.contains('hidden'));
    }

    function updateDirtyUi() {
      const dirty = isDirty();
      const indicator = doc.getElementById('settings-dirty-indicator');
      if (indicator && indicator.classList) {
        indicator.classList.toggle('hidden', !dirty);
      }
      if (!dirty && isDiscardBarVisible()) {
        hideDiscardBar({ restoreFocus: false });
      }
      return dirty;
    }

    function notifyUserEdit() {
      if (isDiscardBarVisible()) {
        hideDiscardBar({ restoreFocus: false });
      }
      return updateDirtyUi();
    }

    function showDiscardBar() {
      const defaultFooter = doc.getElementById('settings-footer-default');
      const discardBar = doc.getElementById('settings-discard-bar');
      const keepBtn = doc.getElementById('btn-keep-editing-settings');
      if (!discardBar) return false;
      const active = doc && doc.activeElement;
      const els = deps.getElements ? deps.getElements() : {};
      if (active && els.settingsModal && typeof els.settingsModal.contains === 'function' && els.settingsModal.contains(active)) {
        preDiscardFocusEl = active;
      } else {
        preDiscardFocusEl = null;
      }
      if (defaultFooter && defaultFooter.classList) defaultFooter.classList.add('hidden');
      if (discardBar.classList) discardBar.classList.remove('hidden');
      if (keepBtn && typeof keepBtn.focus === 'function') keepBtn.focus();
      return true;
    }

    function hideDiscardBar(opts) {
      const defaultFooter = doc.getElementById('settings-footer-default');
      const discardBar = doc.getElementById('settings-discard-bar');
      if (discardBar && discardBar.classList) discardBar.classList.add('hidden');
      if (defaultFooter && defaultFooter.classList) defaultFooter.classList.remove('hidden');
      const indicator = doc.getElementById('settings-dirty-indicator');
      if (indicator && indicator.classList) {
        indicator.classList.toggle('hidden', !isDirty());
      }
      if (opts && opts.restoreFocus) {
        const target = preDiscardFocusEl;
        preDiscardFocusEl = null;
        if (isRestorableOpener(target)) {
          target.focus();
        } else {
          const saveBtn = doc.getElementById('btn-save-settings');
          if (saveBtn && typeof saveBtn.focus === 'function') saveBtn.focus();
        }
      } else {
        preDiscardFocusEl = null;
      }
    }

    function clearFieldError(el) {
      if (!el || !el.id) return;
      if (typeof el.removeAttribute === 'function') {
        el.removeAttribute('aria-invalid');
      }
      const errId = `${el.id}-error`;
      syncDescribedByToken(el, errId, false);
      const errEl = doc.getElementById(errId);
      if (errEl && errEl.parentNode && typeof errEl.parentNode.removeChild === 'function') {
        errEl.parentNode.removeChild(errEl);
      }
    }

    function clearValidationErrors() {
      URL_VALIDATION_FIELDS.forEach((f) => clearFieldError(doc.getElementById(f.id)));
      NUMERIC_VALIDATION_FIELDS.forEach((f) => clearFieldError(doc.getElementById(f.id)));
    }

    function showFieldError(el, message) {
      if (!el || !el.id) return;
      clearFieldError(el);
      const errId = `${el.id}-error`;
      if (typeof el.setAttribute === 'function') {
        el.setAttribute('aria-invalid', 'true');
        syncDescribedByToken(el, errId, true);
      }
      if (typeof doc.createElement === 'function' && el.parentNode && typeof el.parentNode.insertBefore === 'function') {
        const errEl = doc.createElement('p');
        errEl.id = errId;
        errEl.className = 'settings-field-error';
        if (typeof errEl.setAttribute === 'function') errEl.setAttribute('role', 'alert');
        errEl.textContent = message;
        el.parentNode.insertBefore(errEl, el.nextSibling || null);
      }
    }

    function activateTextTier(tier) {
      if (!tier) return;
      const tierSelectEl = doc.getElementById('cfg-text-tier-select');
      if (tierSelectEl) tierSelectEl.value = tier;
      const panels = {
        standard: doc.getElementById('text-tier-panel-standard'),
        fast: doc.getElementById('text-tier-panel-fast'),
        thinking: doc.getElementById('text-tier-panel-thinking'),
      };
      Object.entries(panels).forEach(([k, panelEl]) => {
        if (panelEl && panelEl.classList) panelEl.classList.toggle('hidden', k !== tier);
      });
      const tierTabsEl = doc.getElementById('ai-tier-tabs');
      if (tierTabsEl && typeof tierTabsEl.querySelectorAll === 'function') {
        tierTabsEl.querySelectorAll('.ai-tier-tab').forEach((btn) => {
          const active = btn.dataset && btn.dataset.tier === tier;
          if (btn.classList) btn.classList.toggle('active', active);
          if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-selected', active ? 'true' : 'false');
        });
      }
    }

    function revealFieldForValidation(field, el) {
      if (field.pane) switchTab(field.pane);
      if (field.tier) activateTextTier(field.tier);
      let cur = el ? el.parentElement : null;
      let needsAdvanced = false;
      while (cur) {
        if (cur.tagName && String(cur.tagName).toUpperCase() === 'DETAILS') {
          cur.open = true;
        }
        if (typeof cur.hasAttribute === 'function' && cur.hasAttribute('data-advanced')) {
          needsAdvanced = true;
        }
        if (cur.classList && cur.classList.contains('settings-search-miss')) {
          cur.classList.remove('settings-search-miss');
        }
        cur = cur.parentElement;
      }
      if (needsAdvanced) {
        const advToggle = doc.getElementById('cfg-show-advanced');
        if (advToggle && !advToggle.checked) {
          advToggle.checked = true;
          if (typeof advToggle.dispatchEvent === 'function' && typeof Event === 'function') {
            advToggle.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
      }
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' });
      }
      if (el && typeof el.focus === 'function') {
        el.focus();
      }
    }

    function validateForm() {
      clearValidationErrors();
      const errors = [];

      for (const field of URL_VALIDATION_FIELDS) {
        const el = doc.getElementById(field.id);
        if (!el) continue;
        const res = validateUrlValue(el.value, { allowedProtocols: field.allowedProtocols });
        if (!res.valid) {
          const msg = translate(
            'settingsValidationInvalidUrl',
            null,
            'Enter a valid http://, https://, or syki-lite:// URL.'
          );
          showFieldError(el, msg);
          errors.push({ field, el, message: msg });
        }
      }

      for (const field of NUMERIC_VALIDATION_FIELDS) {
        const el = doc.getElementById(field.id);
        if (!el) continue;
        const attrMin = typeof el.getAttribute === 'function' ? el.getAttribute('min') : null;
        const attrMax = typeof el.getAttribute === 'function' ? el.getAttribute('max') : null;
        const min = attrMin !== null && attrMin !== '' && Number.isFinite(Number(attrMin)) ? Number(attrMin) : field.min;
        const max = attrMax !== null && attrMax !== '' && Number.isFinite(Number(attrMax)) ? Number(attrMax) : field.max;
        const badInput = !!(el.validity && el.validity.badInput);
        const res = validateNumericValue(el.value, { min, max, allowEmpty: field.allowEmpty, badInput });
        if (!res.valid) {
          const msg = res.reason === 'number'
            ? translate('settingsValidationInvalidNumber', null, 'Enter a valid number.')
            : translate('settingsValidationNumberRange', { min: res.min, max: res.max }, `Enter a number between ${res.min} and ${res.max}.`);
          showFieldError(el, msg);
          errors.push({ field, el, message: msg });
        }
      }

      if (errors.length > 0) {
        if (isDiscardBarVisible()) hideDiscardBar({ restoreFocus: false });
        revealFieldForValidation(errors[0].field, errors[0].el);
        return { valid: false, errors };
      }
      return { valid: true, errors: [] };
    }

    function wireModalDirtyListeners(settingsModal) {
      if (!settingsModal || !settingsModal.dataset || settingsModal.dataset.dirtyListenersWired === '1') return;
      if (typeof settingsModal.addEventListener !== 'function') return;
      settingsModal.dataset.dirtyListenersWired = '1';
      const handleEdit = (e) => {
        const target = e && e.target;
        if (target && target.id && IGNORED_DIRTY_IDS.has(target.id)) return;
        if (target && target.id) {
          clearFieldError(target);
          if (target.id === 'cfg-text-provider') clearFieldError(doc.getElementById('cfg-base-url'));
          if (target.id === 'cfg-fast-provider') clearFieldError(doc.getElementById('cfg-fast-url'));
          if (target.id === 'cfg-thinking-provider') clearFieldError(doc.getElementById('cfg-thinking-url'));
        }
        notifyUserEdit();
      };
      settingsModal.addEventListener('input', handleEdit);
      settingsModal.addEventListener('change', handleEdit);
    }

    function isRestorableOpener(el) {
      if (!el || typeof el.focus !== 'function') return false;
      if (el.isConnected === false) return false;
      if (el.disabled) return false;
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
      if (typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
      }
      return true;
    }

    function resetTabInit() {
      modelTabInitialized = false;
      mediaTabInitialized = false;
      toolsTabInitialized = false;
      if (win.SpeechSettings && typeof win.SpeechSettings.reset === 'function') {
        win.SpeechSettings.reset();
      }
    }

    function switchTab(tabName) {
      // Normalize legacy tab names
      if (tabName === 'text' || tabName === 'sync' || tabName === 'scraps') tabName = 'general';
      if (tabName === 'autocomplete' || tabName === 'ai' || tabName === 'models') tabName = 'model';
      if (tabName === 'voice' || tabName === 'vision' || tabName === 'image' || tabName === 'diagram' || tabName === 'diagrams') tabName = 'media';
      if (tabName === 'agent' || tabName === 'cli' || tabName === 'semantic' || tabName === 'search') tabName = 'tools';
      if (tabName === 'keys') tabName = 'shortcuts';

      const els = deps.getElements ? deps.getElements() : {};
      const {
        settingsModal,
        tabBtnGeneral,
        tabBtnModel,
        tabBtnMedia,
        tabBtnTools,
        tabBtnShortcuts,
        paneGeneral,
        paneModel,
        paneMedia,
        paneTools,
        paneShortcuts,
      } = els;

      // 0ms immediate UI switch: toggle tab highlight & pane visibility without blocking
      if (tabBtnGeneral) tabBtnGeneral.classList.toggle('active', tabName === 'general');
      if (tabBtnModel) tabBtnModel.classList.toggle('active', tabName === 'model');
      if (tabBtnMedia) tabBtnMedia.classList.toggle('active', tabName === 'media');
      if (tabBtnTools) tabBtnTools.classList.toggle('active', tabName === 'tools');
      if (tabBtnShortcuts) tabBtnShortcuts.classList.toggle('active', tabName === 'shortcuts');

      if (paneGeneral) paneGeneral.classList.toggle('hidden', tabName !== 'general');
      if (paneModel) paneModel.classList.toggle('hidden', tabName !== 'model');
      if (paneMedia) paneMedia.classList.toggle('hidden', tabName !== 'media');
      if (paneTools) paneTools.classList.toggle('hidden', tabName !== 'tools');
      if (paneShortcuts) paneShortcuts.classList.toggle('hidden', tabName !== 'shortcuts');

      const modalBody = settingsModal ? settingsModal.querySelector('.modal-body') : null;
      if (modalBody) {
        modalBody.classList.toggle('tab-shortcuts-active', tabName === 'shortcuts');
      }

      if (tabName !== 'shortcuts' && deps.getRecordingAction && deps.getRecordingAction()) {
        if (deps.clearRecordingAction) deps.clearRecordingAction();
      }

      // Shortcuts: once rendered, switching to it is purely a 0ms un-hide operation.
      if (tabName === 'shortcuts') {
        if (deps.isShortcutsDirtyOrUnrendered && deps.isShortcutsDirtyOrUnrendered()) {
          if (deps.renderShortcutsTable) deps.renderShortcutsTable();
        }
        return;
      }

      // Heavy IPC tasks deferred and initialized purely ON DEMAND (only on first tab visit)
      if (settingsTabTaskTimer) {
        clearTimeout(settingsTabTaskTimer);
        settingsTabTaskTimer = null;
      }
      settingsTabTaskTimer = setTimeout(() => {
        settingsTabTaskTimer = null;
        const config = deps.getConfig();
        if (tabName === 'model') {
          if (!modelTabInitialized) {
            modelTabInitialized = true;
            if (deps.refreshPiiFilterLocalUi) {
              deps.refreshPiiFilterLocalUi();
            }
          }
        } else if (tabName === 'media') {
          if (!mediaTabInitialized) {
            mediaTabInitialized = true;
            if (win.SpeechSettings) {
              win.SpeechSettings.init({
                t: deps.t,
                getLang: () => {
                  const cfg = deps.getConfig ? deps.getConfig() : null;
                  return (cfg && cfg.general && cfg.general.language) || 'en';
                },
                backend: win.backend,
                doc: doc
              });
              win.SpeechSettings.load(config);
              captureBaselineFromContainer(doc.getElementById('pane-media'), false);
              updateDirtyUi();
              if (win.SettingsCompact && win.SettingsCompact.reapplySearch) {
                win.SettingsCompact.reapplySearch(doc);
              }
            }
          }
        } else if (tabName === 'tools') {
          if (!toolsTabInitialized) {
            toolsTabInitialized = true;
            if (win.SemanticSettings) {
              win.SemanticSettings.init({
                t: deps.t,
                backend: win.backend,
                doc: doc,
                oneLine: deps.oneLineFailure,
              });
              win.SemanticSettings.load(config);
              captureBaselineFromContainer(doc.getElementById('pane-tools'), false);
              updateDirtyUi();
            }
          }
          if (deps.refreshPluginsHub) {
            deps.refreshPluginsHub();
          }
        }
      }, 20);
    }

    async function updateProviderDetection() {
      const lineEl = doc.getElementById('text-provider-detect-line');
      if (!lineEl) return;
      if (!(win.backend && win.backend.detectLLMProvider)) {
        if (deps.setLastDetectedProvider) deps.setLastDetectedProvider(null);
        lineEl.classList.add('hidden');
        return;
      }
      const baseUrlEl = doc.getElementById('cfg-base-url');
      const apiKeyEl = doc.getElementById('cfg-api-key');
      const baseUrl = baseUrlEl ? baseUrlEl.value.trim() : '';
      const apiKey = apiKeyEl ? apiKeyEl.value.trim() : '';
      if (!baseUrl) {
        if (deps.setLastDetectedProvider) deps.setLastDetectedProvider(null);
        lineEl.classList.add('hidden');
        return;
      }
      const myToken = ++providerDetectReqToken;
      try {
        const provider = await win.backend.detectLLMProvider(baseUrl, apiKey);
        if (myToken !== providerDetectReqToken) return; // stale response, URL changed since
        if (deps.setLastDetectedProvider) {
          deps.setLastDetectedProvider(provider == null ? '' : String(provider));
        }
        if (deps.renderProviderDetectLine) deps.renderProviderDetectLine();
        lineEl.classList.remove('hidden');
      } catch (e) {
        if (deps.setLastDetectedProvider) deps.setLastDetectedProvider(null);
        lineEl.classList.add('hidden');
      }
    }

    function open(openOptions) {
      const els = deps.getElements ? deps.getElements() : {};
      const {
        settingsModal,
        contextMenu,
        tabBtnGeneral,
        tabBtnModel,
        tabBtnMedia,
        tabBtnTools,
        tabBtnShortcuts,
      } = els;

      if (contextMenu) contextMenu.classList.add('hidden');
      // A second open of a dialog that is already up (Ctrl+, again, the gear button) only brings the focus back: reading every field
      // from the config again would wipe what was typed, and the new snapshot would make Cancel keep a language or theme tried since.
      if (settingsModal && !settingsModal.classList.contains('hidden')) {
        if (!settingsModal.contains(doc.activeElement)) focusActiveTab();
        return;
      }

      const active = doc && doc.activeElement;
      if (active && active !== doc.body && (!settingsModal || !settingsModal.contains || !settingsModal.contains(active))) {
        openerEl = active;
      } else {
        openerEl = null;
      }

      const config = deps.getConfig();
      let snap;
      try {
        snap = JSON.parse(JSON.stringify(config));
      } catch (e) {
        snap = Object.assign({}, config);
      }
      if (deps.setSnapshot) deps.setSnapshot(snap);

      const byId = (id) => doc.getElementById(id);
      const setVal = (id, val) => {
        const el = byId(id);
        if (el) el.value = val;
      };
      const setChecked = (id, val) => {
        const el = byId(id);
        if (el) el.checked = !!val;
      };

      const txtModel = (config.text && config.text.model) || '';
      const txtBaseUrl = (config.text && config.text.baseUrl) || inferBaseUrlForModel(txtModel, { kind: 'llm' }) || '';
      setVal('cfg-base-url', txtBaseUrl);
      setVal('cfg-model', txtModel);
      setVal('cfg-api-key', (config.text && config.text.apiKey) || '');
      setVal('cfg-system-prompt', (config.text && config.text.systemPrompt) || '');
      setVal('cfg-text-max-output', (config.text && config.text.maxOutputChars > 0) ? config.text.maxOutputChars : '');
      setVal('cfg-fast-max-input', (config.text && config.text.fastMaxInputChars > 0) ? config.text.fastMaxInputChars : '');
      setChecked('cfg-cascade-enabled', !!(config.cascade && config.cascade.enabled));
      setVal('cfg-cascade-strong-model', (config.cascade && config.cascade.strongModel) || 'syki-lite-v8.4');
      setVal('cfg-force-thinking-input', (config.text && config.text.forceThinkingInputChars > 0) ? config.text.forceThinkingInputChars : '');
      const tf = config.textFast || {};
      setVal('cfg-fast-url', tf.baseUrl || '');
      setVal('cfg-fast-model', tf.model || '');
      setVal('cfg-fast-key', tf.apiKey || '');
      setVal('cfg-fast-max-output', tf.maxOutputChars > 0 ? tf.maxOutputChars : '');
      const tt = config.textThinking || {};
      setVal('cfg-thinking-url', tt.baseUrl || '');
      setVal('cfg-thinking-model', tt.model || '');
      setVal('cfg-thinking-key', tt.apiKey || '');
      setVal('cfg-thinking-max-output', tt.maxOutputChars > 0 ? tt.maxOutputChars : '');

      const fastProvider = inferProviderFromUrl(tf.baseUrl, tf.model, { allowInherit: true });
      const thinkingProvider = inferProviderFromUrl(tt.baseUrl, tt.model, { allowInherit: true });
      setVal('cfg-fast-provider', fastProvider);
      setVal('cfg-thinking-provider', thinkingProvider);
      const fastOverrideBox = byId('cfg-fast-override-box');
      if (fastOverrideBox) fastOverrideBox.open = fastProvider !== 'inherit' || Boolean(String(tf.apiKey || '').trim());
      const thinkingOverrideBox = byId('cfg-thinking-override-box');
      if (thinkingOverrideBox) thinkingOverrideBox.open = thinkingProvider !== 'inherit' || Boolean(String(tt.apiKey || '').trim());

      const tierSelectEl = byId('cfg-text-tier-select');
      const tierTabsEl = byId('ai-tier-tabs');
      if (tierSelectEl) {
        const applyTextTierPanel = () => {
          const val = tierSelectEl.value || 'standard';
          const panels = {
            standard: byId('text-tier-panel-standard'),
            fast: byId('text-tier-panel-fast'),
            thinking: byId('text-tier-panel-thinking'),
          };
          Object.entries(panels).forEach(([k, el]) => {
            if (el) el.classList.toggle('hidden', k !== val);
          });
          if (tierTabsEl && typeof tierTabsEl.querySelectorAll === 'function') {
            tierTabsEl.querySelectorAll('.ai-tier-tab').forEach((btn) => {
              const active = btn.dataset.tier === val;
              btn.classList.toggle('active', active);
              btn.setAttribute('aria-selected', active ? 'true' : 'false');
            });
          }
        };
        tierSelectEl.value = 'standard';
        applyTextTierPanel();
        if (!tierSelectEl.dataset.wired) {
          tierSelectEl.dataset.wired = '1';
          tierSelectEl.addEventListener('change', applyTextTierPanel);
          if (tierTabsEl) {
            tierTabsEl.addEventListener('click', (e) => {
              const btn = e.target.closest('.ai-tier-tab');
              if (!btn || !btn.dataset.tier) return;
              tierSelectEl.value = btn.dataset.tier;
              applyTextTierPanel();
            });
          }
        }
      }

      setChecked('cfg-inherit-to-all', config.general ? (config.general.inheritTextConnection !== false) : true);

      const tabBarTopEl = byId('cfg-tab-bar-top');
      if (tabBarTopEl) tabBarTopEl.checked = !!(config.general && config.general.tabBarTop);
      const tabDockEl = byId('cfg-tab-dock');
      if (tabDockEl) tabDockEl.checked = !(config.general && config.general.tabDock === false);
      setChecked('cfg-rewrite-history-link', config.general ? (config.general.rewriteHistoryLink !== false) : true);

      if (deps.syncTextProviderSelect) deps.syncTextProviderSelect();
      if (deps.updateApiKeyPlaceholders) deps.updateApiKeyPlaceholders();
      const fetchFeedbackEl = byId('fetch-models-feedback');
      if (fetchFeedbackEl) {
        fetchFeedbackEl.textContent = '';
        if (fetchFeedbackEl.classList) {
          fetchFeedbackEl.classList.add('hidden');
          fetchFeedbackEl.classList.remove('is-error', 'is-success');
        }
      }

      setChecked('cfg-auto-enabled', config.autocomplete && config.autocomplete.enabled);
      setVal('cfg-auto-base-url', (config.autocomplete && config.autocomplete.baseUrl) || '');
      setVal('cfg-auto-model', (config.autocomplete && config.autocomplete.model) || '');
      setVal('cfg-auto-api-key', (config.autocomplete && config.autocomplete.apiKey) || '');
      setVal('cfg-auto-tokens', (config.autocomplete && config.autocomplete.maxTokens) || 30);
      setChecked('cfg-action-intent-router', !(config.action && config.action.intentRouter === false));
      setVal('cfg-action-base-url', (config.action && config.action.baseUrl) || '');
      setVal('cfg-action-model', (config.action && config.action.model) || 'gemini-decision-1');
      setVal('cfg-action-api-key', (config.action && config.action.apiKey) || '');

      const visModel = (config.vision && config.vision.model) || 'gemini-flash-lite-latest';
      const visBaseUrl = (config.vision && config.vision.baseUrl) || inferBaseUrlForModel(visModel, { kind: 'llm' }) || '';
      setVal('cfg-vision-base-url', visBaseUrl);
      setVal('cfg-vision-model', visModel);
      setVal('cfg-vision-api-key', (config.vision && config.vision.apiKey) || '');
      setVal('cfg-vision-prompt', (config.vision && config.vision.prompt) || '');

      [['-rt', 'realtime'], ['-bt', 'batch']].forEach(([sfx, name]) => {
        const prof = win.VoiceProfiles
          ? win.VoiceProfiles.resolve(config.voice, name)
          : { model: config.voice && config.voice.model };
        setVal('cfg-voice-model' + sfx, prof.model || 'gemini-transcribe-1');
      });
      if (deps.listToText) {
        setVal('cfg-voice-language', deps.listToText(config.voice && config.voice.languageCodes, ', '));
        setVal('cfg-voice-vocabulary', deps.listToText(config.voice && config.voice.customVocabulary, '\n'));
      }
      setVal('cfg-voice-mode', (config.voice && config.voice.mode === 'verbatim') ? 'verbatim' : 'smart');
      setChecked('cfg-bar-voice', !(config.general && config.general.barVoice === false));
      const voiceRefine = (config.voice && config.voice.refine) || {};
      setChecked('cfg-voice-refine-enabled', deps.voiceRefineEnabled ? deps.voiceRefineEnabled() : false);
      if (deps.initMeetingAudioSettings) deps.initMeetingAudioSettings();
      setVal('cfg-voice-refine-model', voiceRefine.model || 'gemini-flash-lite-latest');
      setVal('cfg-voice-prompt', (config.voice && config.voice.prompt) || '');
      const voiceCredentialHintEl = byId('cfg-voice-credential-hint');
      if (voiceCredentialHintEl) {
        voiceCredentialHintEl.classList.toggle('hidden', !!(config.voice && config.voice.apiKey));
      }

      setChecked('cfg-cli-open-new-tab', config.cli ? (config.cli.openResultInNewTab !== false) : true);
      if (deps.cliResultPlacement) setVal('cfg-cli-result-placement', deps.cliResultPlacement());

      setVal('cfg-image-api-key', (config.image && config.image.apiKey) || '');
      const imgModelInput = byId('cfg-image-model');
      if (imgModelInput) {
        const rawModel = config.image && config.image.model;
        imgModelInput.value = rawModel ? rawModel.trim() : 'gemini-3.1-flash-lite-image';
      }
      setVal('cfg-image-aspect-ratio', (config.image && config.image.aspectRatio) || '16:9');
      setVal('cfg-image-resolution', (config.image && config.image.resolution) || '1024');

      if (deps.showAppearanceControls) {
        deps.showAppearanceControls(win.Appearance ? win.Appearance.fromConfig(config) : null);
      }
      const mermaidToneSelect = byId('cfg-mermaid-tone');
      if (mermaidToneSelect && win.MermaidTone) {
        mermaidToneSelect.value = typeof win.MermaidTone.resolveToneForSettingsSelect === 'function'
          ? win.MermaidTone.resolveToneForSettingsSelect(config.general.mermaidTone, config.general.mermaidBgStyle)
          : win.MermaidTone.normalizeTone(config.general.mermaidTone);
      }
      setVal('cfg-diagram-detail', (config.general && config.general.diagramDetail) || 'balanced');
      setVal('cfg-diagram-style', (config.general && config.general.diagramStyle) || 'material');
      const diagramInstalled = typeof deps.isDiagramModelInstalled === 'function'
        ? Boolean(deps.isDiagramModelInstalled())
        : true;
      const diagramEnabledCb = byId('cfg-syki-diagram-enabled');
      if (diagramEnabledCb) {
        diagramEnabledCb.disabled = !diagramInstalled;
        diagramEnabledCb.checked = diagramInstalled && Boolean(config.general && config.general.sykiDiagramEnabled);
        syncDescribedByToken(diagramEnabledCb, 'diagram-enable-install-cue', !diagramInstalled);
      }
      const diagramEnabledLabel = byId('cfg-syki-diagram-enabled-label');
      if (diagramEnabledLabel && diagramEnabledLabel.classList) {
        diagramEnabledLabel.classList.toggle('is-disabled', !diagramInstalled);
      }
      const diagramInstallCue = byId('diagram-enable-install-cue');
      if (diagramInstallCue && diagramInstallCue.classList) {
        diagramInstallCue.classList.toggle('hidden', diagramInstalled);
      }
      setVal('cfg-language', (config.general && config.general.language) || 'en');
      setChecked('cfg-restore-session', !config.general || config.general.restoreSession !== false);
      setChecked('cfg-autosave', !!(config.general && config.general.autoSave));
      setVal('cfg-default-note-dir', (config.general && config.general.defaultNoteDir) || '');
      setChecked('cfg-paste-image-ocr', !!(config.general && config.general.pasteImageOcr));
      setChecked('cfg-paste-html-md', !config.general || config.general.pasteHtmlAsMarkdown !== false);
      setChecked('cfg-ime-guardian', !!(config.general && config.general.imeGuardian));

      const hasRetype = !!(win.backend && win.backend.retypeWithImeAsync);
      const imeRetypeGroup = byId('ime-retype-group');
      if (imeRetypeGroup) imeRetypeGroup.classList.toggle('hidden', !hasRetype);
      const imeReverseGroup = byId('ime-reverse-group');
      if (imeReverseGroup) imeReverseGroup.classList.toggle('hidden', !hasRetype);
      setChecked('cfg-ime-reverse', !!(config.general && config.general.imeGuardianReverse));
      setChecked('cfg-ime-retype', !!(config.general && config.general.imeGuardianRetype));

      if (deps.updateImeGuardianCapabilityHint) deps.updateImeGuardianCapabilityHint();
      if (deps.applyTrayCapabilityUI) deps.applyTrayCapabilityUI();

      setChecked('cfg-ai-correction', !config.general || config.general.aiCorrection !== false);
      setChecked('cfg-cursor-aura', !config.general || config.general.cursorAura !== false);
      setVal('cfg-comment-style', (config.general && config.general.commentStyle === 'block') ? 'block' : 'line');
      setChecked('cfg-tray-resident', !config.general || config.general.trayResident !== false);
      setChecked('cfg-split-view-on-startup', !!(config.general && config.general.splitViewOnStartup));
      if (deps.updateCheckAtStartup) setChecked('cfg-check-updates', deps.updateCheckAtStartup());
      if (deps.renderCloudConsentRow) deps.renderCloudConsentRow();

      setVal('cfg-scrap-dir', (config.scraps && config.scraps.scrapDir) || '~/Documents/syki-sok/scraps');

      const shortcutsFilterEl = byId('cfg-shortcuts-filter');
      if (shortcutsFilterEl && shortcutsFilterEl.value) {
        shortcutsFilterEl.value = '';
      }
      switchTab('general');
      updateProviderDetection();
      if (win.SettingsCompact && win.SettingsCompact.refresh) {
        win.SettingsCompact.refresh(doc);
      }

      const mainKeyInput = byId('cfg-api-key');
      if (mainKeyInput && !mainKeyInput.dataset.inheritedPlaceholderWired && deps.updateApiKeyPlaceholders) {
        mainKeyInput.dataset.inheritedPlaceholderWired = '1';
        mainKeyInput.addEventListener('input', deps.updateApiKeyPlaceholders);
      }

      if (deps.syncPiiMaskSettingsUi) deps.syncPiiMaskSettingsUi();

      const findActiveTabTarget = () => {
        const shown = [tabBtnGeneral, tabBtnModel, tabBtnMedia, tabBtnTools, tabBtnShortcuts].find(
          (b) => b && b.classList && b.classList.contains('active')
        );
        return shown || tabBtnGeneral || null;
      };

      const beforeBaseline = openOptions && typeof openOptions === 'object' && typeof openOptions.beforeBaseline === 'function'
        ? openOptions.beforeBaseline
        : null;
      if (beforeBaseline) {
        try {
          beforeBaseline();
        } catch (e) {
          // Caller callback errors must not prevent baseline capture or dirty UI sync.
        }
      }

      if (settingsModal) {
        if (win && win.A11y && typeof win.A11y.registerDialog === 'function') {
          win.A11y.registerDialog(settingsModal, {
            doc,
            initialFocus: findActiveTabTarget,
          });
        }
        settingsModal.classList.remove('hidden');
        wireModalDirtyListeners(settingsModal);
        captureBaselineFromContainer(settingsModal, true);
      }
      clearValidationErrors();
      hideDiscardBar({ restoreFocus: false });
      updateDirtyUi();

      resetTabInit();
      focusActiveTab();

      setTimeout(() => {
        if (deps.refreshSendToStatus) deps.refreshSendToStatus();
        if (deps.refreshPluginsHub) deps.refreshPluginsHub();
        if (deps.updateShortcutLabels) deps.updateShortcutLabels();
      }, 20);
    }

    function close() {
      if (deps.clearRecordingAction) deps.clearRecordingAction();
      clearValidationErrors();
      hideDiscardBar({ restoreFocus: false });
      baselineFormState.clear();
      const indicator = doc.getElementById('settings-dirty-indicator');
      if (indicator && indicator.classList) indicator.classList.add('hidden');
      const els = deps.getElements ? deps.getElements() : {};
      if (els.settingsModal) els.settingsModal.classList.add('hidden');
      const opener = openerEl;
      openerEl = null;
      if (isRestorableOpener(opener)) {
        opener.focus();
        return;
      }
      const editor = deps.getActiveEditor ? deps.getActiveEditor() : null;
      if (editor) editor.focus();
    }

    function restoreLiveConfigFromSnapshot() {
      const snap = deps.getSnapshot ? deps.getSnapshot() : null;
      if (!snap) return;
      const config = deps.getConfig();
      let languageChanged = false;
      let themeChanged = false;
      if (config.general && snap.general) {
        if (config.general.language !== snap.general.language) {
          config.general.language = snap.general.language;
          languageChanged = true;
        }
        if (config.general.theme !== snap.general.theme) {
          config.general.theme = snap.general.theme;
          themeChanged = true;
        }
      }
      if (snap.shortcuts && JSON.stringify(config.shortcuts) !== JSON.stringify(snap.shortcuts)) {
        config.shortcuts = Object.assign({}, snap.shortcuts);
        if (deps.clearShortcutParseCache) deps.clearShortcutParseCache();
        if (deps.updateShortcutLabels) deps.updateShortcutLabels();
      }
      let layoutChanged = false;
      if (config.general && snap.general) {
        for (const key of ['toolbarLayout', 'contextMenuLayout']) {
          if (JSON.stringify(config.general[key]) !== JSON.stringify(snap.general[key])) {
            config.general[key] = snap.general[key]
              ? JSON.parse(JSON.stringify(snap.general[key]))
              : { order: [], hidden: [] };
            layoutChanged = true;
          }
        }
      }
      if (config.general && snap.general && JSON.stringify(config.general.cloudConsent) !== JSON.stringify(snap.general.cloudConsent)) {
        config.general.cloudConsent = snap.general.cloudConsent ? JSON.parse(JSON.stringify(snap.general.cloudConsent)) : {};
      }
      if (languageChanged && deps.applyLanguage) deps.applyLanguage();
      const previewing = deps.getIsAppearancePreviewing ? deps.getIsAppearancePreviewing() : false;
      if ((themeChanged || previewing) && deps.applyTheme) deps.applyTheme();
      if (layoutChanged && deps.applyChromeLayout) deps.applyChromeLayout();
    }

    function cancel() {
      restoreLiveConfigFromSnapshot();
      close();
    }

    function requestCancel() {
      if (isDiscardBarVisible()) {
        hideDiscardBar({ restoreFocus: true });
        return false;
      }
      if (isDirty() && doc.getElementById('settings-discard-bar')) {
        showDiscardBar();
        return false;
      }
      cancel();
      return true;
    }

    function focusActiveTab() {
      const els = deps.getElements ? deps.getElements() : {};
      const shownTab = [
        els.tabBtnGeneral,
        els.tabBtnModel,
        els.tabBtnMedia,
        els.tabBtnTools,
        els.tabBtnShortcuts,
      ].find((b) => b && b.classList && b.classList.contains('active'));
      const target = shownTab || els.tabBtnGeneral;
      if (target && typeof target.focus === 'function') {
        target.focus();
      }
    }

    return {
      switchTab,
      focusActiveTab,
      open,
      close,
      restoreLiveConfigFromSnapshot,
      cancel,
      requestCancel,
      isDirty,
      syncBaselineControls,
      updateDirtyUi,
      notifyUserEdit,
      showDiscardBar,
      hideDiscardBar,
      isDiscardBarVisible,
      validateForm,
      clearValidationErrors,
      clearFieldError,
      updateProviderDetection,
      resetTabInit,
    };
  }

  const DEFAULT_URL_PROTOCOLS = new Set(['http:', 'https:', 'syki-lite:']);

  function validateUrlValue(raw, opts) {
    const trimmed = String(raw == null ? '' : raw).trim();
    if (!trimmed) return { valid: true };
    if (/\s/.test(trimmed)) return { valid: false, reason: 'url' };
    const allowed = (opts && opts.allowedProtocols) ? new Set(opts.allowedProtocols) : DEFAULT_URL_PROTOCOLS;
    try {
      const parsed = new URL(trimmed);
      if (!allowed.has(parsed.protocol)) return { valid: false, reason: 'url' };
      if (!parsed.hostname) return { valid: false, reason: 'url' };
      return { valid: true };
    } catch (_) {
      return { valid: false, reason: 'url' };
    }
  }

  function validateNumericValue(raw, opts) {
    const cfg = opts || {};
    if (cfg.badInput) return { valid: false, reason: 'number' };
    const trimmed = String(raw == null ? '' : raw).trim();
    if (!trimmed) {
      if (cfg.allowEmpty) return { valid: true };
      const min = typeof cfg.min === 'number' && Number.isFinite(cfg.min) ? cfg.min : 0;
      const max = typeof cfg.max === 'number' && Number.isFinite(cfg.max) ? cfg.max : Infinity;
      return { valid: false, reason: 'range', min, max };
    }
    if (!/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
      return { valid: false, reason: 'number' };
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return { valid: false, reason: 'number' };
    const min = typeof cfg.min === 'number' && Number.isFinite(cfg.min) ? cfg.min : 0;
    const max = typeof cfg.max === 'number' && Number.isFinite(cfg.max) ? cfg.max : Infinity;
    if (num < min || num > max) {
      return { valid: false, reason: 'range', min, max };
    }
    return { valid: true };
  }

  const KNOWN_PRESET_BASE_URLS = new Set([
    'http://localhost:11434',
    'http://127.0.0.1:11434',
    'https://generativelanguage.googleapis.com',
    'https://api.openai.com/v1',
    'https://openrouter.ai/api/v1',
    'https://api.deepseek.com/v1',
    'https://api.mistral.ai/v1',
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  ]);

  const LOCAL_EMBED_MODELS = new Set([
    'bge-m3',
    'nomic-embed-text',
    'mxbai-embed-large',
    'snowflake-arctic-embed',
  ]);

  const OPENROUTER_PREFIXES = [
    'google/',
    'openai/',
    'anthropic/',
    'meta-llama/',
    'deepseek/',
    'sakana/',
    'qwen/',
    'mistralai/',
  ];

  function inferBaseUrlForModel(model, opts) {
    const m = String(model == null ? '' : model).trim().toLowerCase();
    if (!m) return null;
    const kind = opts && opts.kind ? opts.kind : 'llm';

    if (!m.includes(':') && OPENROUTER_PREFIXES.some((p) => m.startsWith(p))) {
      return 'https://openrouter.ai/api/v1';
    }
    if (m === 'gemini' || m.startsWith('gemini-') || m.startsWith('models/gemini-')) {
      return 'https://generativelanguage.googleapis.com';
    }
    if (
      m === 'gpt' ||
      m.startsWith('gpt-') ||
      m.startsWith('chatgpt-') ||
      m.startsWith('o1-') ||
      m.startsWith('o3-') ||
      m.startsWith('o4-') ||
      m.startsWith('text-embedding-')
    ) {
      return 'https://api.openai.com/v1';
    }
    if (m === 'claude' || m.startsWith('claude-')) {
      return 'https://openrouter.ai/api/v1';
    }
    if (m.startsWith('deepseek-')) {
      return 'https://api.deepseek.com/v1';
    }
    if (m.startsWith('mistral-') || m.startsWith('codestral-')) {
      return 'https://api.mistral.ai/v1';
    }
    if (m.startsWith('qwen-') && !m.includes(':')) {
      return 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
    }
    if (m.includes(':') || LOCAL_EMBED_MODELS.has(m)) {
      return 'http://localhost:11434';
    }
    return null;
  }

  function shouldAutoFillBaseUrl(currentBaseUrl, inferredBaseUrl) {
    if (!inferredBaseUrl) return false;
    const current = String(currentBaseUrl == null ? '' : currentBaseUrl)
      .trim()
      .toLowerCase()
      .replace(/\/+$/, '');
    if (current === '') return true;
    if (
      inferredBaseUrl === 'http://localhost:11434' &&
      (current === 'http://localhost:1234/v1' || current === 'http://127.0.0.1:1234/v1')
    ) {
      return false;
    }
    return KNOWN_PRESET_BASE_URLS.has(current);
  }

  function inferProviderFromUrl(url, model, options) {
    const u = String(url == null ? '' : url).trim().toLowerCase();
    const m = String(model == null ? '' : model).trim().toLowerCase();
    const allowInherit = !!(options && options.allowInherit);
    if (!u) return allowInherit ? 'inherit' : 'custom';
    if (u.startsWith('syki-lite://')) return 'syki-lite';
    if (u.includes('generativelanguage.googleapis.com')) return 'gemini';
    if (u.includes('api.deepseek.com')) return 'deepseek';
    if (u.includes('dashscope') || u.includes('aliyuncs.com')) return 'qwen';
    if (u.includes('moonshot.cn')) return 'moonshot';
    if (u.includes('api.mistral.ai')) return 'mistral';
    if (u.includes('11434')) return 'ollama';
    if (u.includes('1234')) return 'lmstudio';
    if (u.includes('api.openai.com')) return 'openai';
    if (u.includes('openrouter.ai')) {
      if (m.includes('claude')) return 'claude';
      if (m.includes('sakana')) return 'sakana';
      return 'openrouter';
    }
    if (u.includes('groq.com')) return 'groq';
    return 'custom';
  }

  function syncDescribedByToken(el, tokenId, active) {
    const a11y = (global && global.A11y) || (typeof require === 'function' && typeof module !== 'undefined' && module.exports ? require('./a11y.js') : null);
    if (a11y && typeof a11y.syncDescribedByToken === 'function') {
      a11y.syncDescribedByToken(el, tokenId, active);
    }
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
      defaultModel: 'syki-lite-v8.4',
      fastModel: 'syki-lite-v8-mini',
      thinkingModel: 'syki-lite-v8.4',
      models: [
        { id: 'syki-lite-v8.4', label: 'syki-lite v8.4 (Qwen3.5-4B edama / Q4_K_M Recommended)' },
        { id: 'syki-lite-v8.2', label: 'syki-lite v8.2 (Qwen3.5-4B edama / Q4_K_M)' },
        { id: 'syki-small', label: 'syki-small v5 (llm-jp-4.2-8b-thinking / Q4_K_M 4.94 GB)' },
        { id: 'syki-lite-v8', label: 'syki-lite v8 (Qwen3.5-4B edama / Q4_K_M)' },
        { id: 'syki-lite-v8-mini', label: 'syki-lite v8-mini (Qwen3.5-2B edama / Q4_K_M Ultra-Light)' },
        { id: 'syki-lite-v7', label: 'syki-lite v7 (Qwen3.5-4B edama / Knowledge Baseline)' },
        { id: 'syki-lite-v7-mini', label: 'syki-lite v7-mini (Qwen3.5-2B edama / Fastest 2B)' },
        { id: 'syki-lite-v5', label: 'syki-lite v5 (Qwen3-4B / Legacy)' }
      ]
    }
  };

  function bindProviderAndModelControls(deps) {
    const doc = deps.document || global.document;
    const win = deps.window || global;
    const {
      S,
      getPlatformCapabilities,
      hasPersistedImeGuardianSetting,
      t,
      loadScript,
      ensureFeature,
      borrowedApiKey,
      plainLlmError,
      redactLlmSecrets,
      showMessage,
      syncCloudQuickPickChips,
      applyLanguage,
      onProviderChanged,
      onBaseUrlChanged,
      onModelBaseUrlApplied,
    } = deps;

    function isSykiLiteActive() {
      const provEl = doc.getElementById('cfg-text-provider');
      const urlEl = doc.getElementById('cfg-base-url');
      const prov = provEl ? String(provEl.value || '').trim().toLowerCase() : '';
      const url = urlEl ? String(urlEl.value || '').trim().toLowerCase() : '';
      return prov === 'syki-lite' || url.startsWith('syki-lite://');
    }

    function syncFetchModelsButtonVisibility() {
      const btn = doc.getElementById('btn-fetch-models');
      if (btn && btn.classList) {
        btn.classList.toggle('hidden', isSykiLiteActive());
      }
    }

    function clearFetchModelsFeedback() {
      const fb = doc.getElementById('fetch-models-feedback');
      if (!fb) return;
      fb.textContent = '';
      if (fb.classList) {
        fb.classList.add('hidden');
        fb.classList.remove('is-error', 'is-success');
      }
    }

    function setFetchModelsFeedback(message, kind) {
      const fb = doc.getElementById('fetch-models-feedback');
      if (!fb) return;
      fb.textContent = message || '';
      if (fb.classList) {
        fb.classList.toggle('hidden', !message);
        fb.classList.toggle('is-error', kind === 'error');
        fb.classList.toggle('is-success', kind === 'success');
      }
    }

    function redactFetchError(rawText, extraSecrets) {
      let s = String(rawText == null ? '' : rawText);
      if (!s) return s;
      const secrets = [];
      if (Array.isArray(extraSecrets)) {
        for (const sec of extraSecrets) {
          if (typeof sec === 'string' && sec.trim()) secrets.push(sec.trim());
        }
      }
      const cfgObj = S && S.config && typeof S.config === 'object' ? S.config : null;
      if (cfgObj) {
        Object.keys(cfgObj).forEach((group) => {
          const entry = cfgObj[group];
          if (entry && typeof entry === 'object' && typeof entry.apiKey === 'string' && entry.apiKey) {
            secrets.push(entry.apiKey);
          }
        });
      }
      if (win.LlmError && typeof win.LlmError.redact === 'function') {
        s = win.LlmError.redact(s, secrets);
      } else if (typeof redactLlmSecrets === 'function') {
        s = redactLlmSecrets(s);
        for (const sec of secrets) {
          if (sec.length >= 6) s = s.split(sec).join('***');
        }
      } else {
        for (const sec of secrets) {
          if (sec.length >= 6) s = s.split(sec).join('***');
        }
        s = s
          .replace(/([?&;](?:key|api[_-]?key|apikey|access[_-]?token|token)=)[^&\s"'<>)\]]+/gi, '$1***')
          .replace(/AIza[0-9A-Za-z_-]{16,}/g, '***')
          .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
          .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '***');
      }
      return s;
    }

    function formatFetchModelsError(err, ep) {
      const raw = (err && typeof err.message === 'string' && err.message) ? err.message : String(err || '');
      const redacted = redactFetchError(raw, [ep && ep.apiKey]);
      if (/^no base url$/i.test(redacted.trim())) {
        return t('pleaseEnterBaseUrl');
      }
      const llmErrApi = win.LlmError;
      const info = (llmErrApi && typeof llmErrApi.classify === 'function')
        ? llmErrApi.classify(redacted)
        : { kind: 'other', status: null };
      if (info.kind === 'auth' && !info.status && (/\bno api key\b/i.test(redacted) || /api key is required/i.test(redacted))) {
        return t('fetchModelsFailed', { err: t('fetchModelsMissingApiKey') });
      }
      const modelCfg = { baseUrl: (ep && ep.baseUrl) || '', model: settingValue('cfg-model') };
      let summary = '';
      if (typeof plainLlmError === 'function') {
        summary = plainLlmError(redacted, modelCfg);
      } else if (llmErrApi && info.kind !== 'other') {
        const local = typeof llmErrApi.isLocal === 'function' ? llmErrApi.isLocal(modelCfg.baseUrl) : true;
        const keys = {
          conn: local ? 'llmErrConnLocal' : 'llmErrConnCloud',
          auth: 'llmErrAuth',
          model: 'llmErrModel',
          timeout: 'llmErrTimeout',
          rate: 'llmErrRate',
          server: 'llmErrServer',
          other: 'llmErrOther',
        };
        const target = (typeof llmErrApi.hostOf === 'function' ? llmErrApi.hostOf(modelCfg.baseUrl) : modelCfg.baseUrl) || 'localhost:11434';
        summary = t(keys[info.kind] || 'llmErrOther', { target, model: modelCfg.model || '', status: info.status || '' });
      } else {
        summary = (llmErrApi && typeof llmErrApi.oneLine === 'function')
          ? llmErrApi.oneLine(redacted, 200)
          : redacted.replace(/\s+/g, ' ').trim().substring(0, 200);
      }
      return t('fetchModelsFailed', { err: redactFetchError(summary, [ep && ep.apiKey]) });
    }

    function updateModelSuggestionsList(models, datalistId = 'text-model-suggestions') {
      const dl = doc.getElementById(datalistId);
      if (!dl || !Array.isArray(models)) return;
      dl.innerHTML = '';
      models.forEach((m) => {
        const opt = doc.createElement('option');
        opt.value = m.id || m.name || m;
        if (m.label) opt.textContent = m.label;
        dl.appendChild(opt);
      });
    }

    function bindTierProviderSelect(selectId, urlId, modelId, keyId, datalistId, tierKey, overrideBoxId) {
      const selEl = doc.getElementById(selectId);
      if (!selEl) return;
      selEl.addEventListener('change', () => {
        const val = selEl.value;
        const urlEl = doc.getElementById(urlId);
        const modelEl = doc.getElementById(modelId);
        const keyEl = doc.getElementById(keyId);
        const overrideBoxEl = overrideBoxId ? doc.getElementById(overrideBoxId) : null;
        if (overrideBoxEl) overrideBoxEl.open = Boolean(val && val !== 'inherit');
        if (val === 'inherit') {
          if (urlEl) urlEl.value = '';
          if (keyEl) keyEl.value = '';
          const stdProvider = doc.getElementById('cfg-text-provider')?.value;
          const stdPreset = TEXT_PROVIDER_PRESETS[stdProvider];
          if (modelEl && stdPreset && stdProvider !== 'custom') {
            modelEl.value = stdPreset[tierKey] || stdPreset.defaultModel || '';
            updateModelSuggestionsList(stdPreset.models, datalistId);
          }
          return;
        }
        if (val === 'custom') {
          return;
        }
        const preset = TEXT_PROVIDER_PRESETS[val];
        if (!preset) return;
        if (urlEl) urlEl.value = preset.baseUrl || '';
        if (modelEl) modelEl.value = preset[tierKey] || preset.defaultModel || '';
        updateModelSuggestionsList(preset.models, datalistId);
      });
      const urlEl = doc.getElementById(urlId);
      if (urlEl && typeof urlEl.addEventListener === 'function' && !(urlEl.dataset && urlEl.dataset.tierSyncBound)) {
        if (urlEl.dataset) urlEl.dataset.tierSyncBound = '1';
        const syncTierSelectFromUrl = () => {
          const modelEl = doc.getElementById(modelId);
          const inferred = inferProviderFromUrl(urlEl.value, modelEl ? modelEl.value : '', { allowInherit: true });
          if (selEl.value !== inferred) {
            selEl.value = inferred;
          }
        };
        urlEl.addEventListener('input', syncTierSelectFromUrl);
        urlEl.addEventListener('change', syncTierSelectFromUrl);
      }
    }

    function bindModelBaseUrlAutoFill(modelId, baseUrlId, kind, onApplied) {
      const modelEl = doc.getElementById(modelId);
      const baseEl = doc.getElementById(baseUrlId);
      if (!modelEl || !baseEl) return;
      const apply = () => {
        const inferred = inferBaseUrlForModel(modelEl.value, { kind });
        if (!shouldAutoFillBaseUrl(baseEl.value, inferred)) return;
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

    const cfgTextProviderEl = doc.getElementById('cfg-text-provider');
    if (cfgTextProviderEl) {
      cfgTextProviderEl.addEventListener('change', () => {
        const val = cfgTextProviderEl.value;
        const preset = TEXT_PROVIDER_PRESETS[val];
        if (!preset) return;
        const baseUrlInput = doc.getElementById('cfg-base-url');
        const modelInput = doc.getElementById('cfg-model');
        const fastModelInput = doc.getElementById('cfg-fast-model');
        const thinkingModelInput = doc.getElementById('cfg-thinking-model');
        if (baseUrlInput) baseUrlInput.value = preset.baseUrl;
        if (modelInput && val !== 'custom') modelInput.value = preset.defaultModel;
        const fastProviderEl = doc.getElementById('cfg-fast-provider');
        const thinkingProviderEl = doc.getElementById('cfg-thinking-provider');
        const fastUrlInput = doc.getElementById('cfg-fast-url');
        const thinkingUrlInput = doc.getElementById('cfg-thinking-url');
        const fastInherits = (!fastProviderEl || fastProviderEl.value === 'inherit') && !(fastUrlInput && String(fastUrlInput.value || '').trim());
        const thinkingInherits = (!thinkingProviderEl || thinkingProviderEl.value === 'inherit') && !(thinkingUrlInput && String(thinkingUrlInput.value || '').trim());
        if (fastModelInput && val !== 'custom' && fastInherits) {
          fastModelInput.value = preset.fastModel || preset.defaultModel || '';
        }
        if (thinkingModelInput && val !== 'custom' && thinkingInherits) {
          thinkingModelInput.value = preset.thinkingModel || preset.defaultModel || '';
        }
        updateModelSuggestionsList(preset.models, 'text-model-suggestions');
        if (fastInherits) {
          updateModelSuggestionsList(preset.models, 'fast-model-suggestions');
        }
        if (thinkingInherits) {
          updateModelSuggestionsList(preset.models, 'thinking-model-suggestions');
        }
        if (syncCloudQuickPickChips) syncCloudQuickPickChips(val);
        syncFetchModelsButtonVisibility();
        clearFetchModelsFeedback();
        if (onProviderChanged) onProviderChanged();
      });
    }
    const cfgBaseUrlEl = doc.getElementById('cfg-base-url');
    if (cfgBaseUrlEl && !cfgBaseUrlEl.dataset.fetchSyncBound) {
      cfgBaseUrlEl.dataset.fetchSyncBound = '1';
      const handleBaseUrlEdit = () => {
        clearFetchModelsFeedback();
        if (onBaseUrlChanged) {
          onBaseUrlChanged();
        } else {
          syncFetchModelsButtonVisibility();
        }
      };
      cfgBaseUrlEl.addEventListener('input', handleBaseUrlEdit);
      cfgBaseUrlEl.addEventListener('change', handleBaseUrlEdit);
    }
    const quickPicksEl = doc.getElementById('ai-cloud-quick-picks');
    if (quickPicksEl && !quickPicksEl.dataset.bound) {
      quickPicksEl.dataset.bound = '1';
      quickPicksEl.addEventListener('click', (e) => {
        const chip = e.target && e.target.closest ? e.target.closest('.ai-cloud-chip[data-provider]') : null;
        if (!chip) return;
        const provider = chip.getAttribute('data-provider');
        const provSel = doc.getElementById('cfg-text-provider');
        if (provSel && provider) {
          provSel.value = provider;
          provSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (syncCloudQuickPickChips) syncCloudQuickPickChips(provider);
        const keyInput = doc.getElementById('cfg-api-key');
        if (keyInput) keyInput.focus();
      });
    }
    bindTierProviderSelect('cfg-fast-provider', 'cfg-fast-url', 'cfg-fast-model', 'cfg-fast-key', 'fast-model-suggestions', 'fastModel', 'cfg-fast-override-box');
    bindTierProviderSelect('cfg-thinking-provider', 'cfg-thinking-url', 'cfg-thinking-model', 'cfg-thinking-key', 'thinking-model-suggestions', 'thinkingModel', 'cfg-thinking-override-box');
    bindModelBaseUrlAutoFill('cfg-model', 'cfg-base-url', 'llm', (url) => {
      if (onModelBaseUrlApplied) onModelBaseUrlApplied(url);
    });
    bindModelBaseUrlAutoFill('cfg-auto-model', 'cfg-auto-base-url', 'llm');
    bindModelBaseUrlAutoFill('cfg-action-model', 'cfg-action-base-url', 'action');
    bindModelBaseUrlAutoFill('cfg-vision-model', 'cfg-vision-base-url', 'llm');
    bindModelBaseUrlAutoFill('cfg-semantic-model', 'cfg-semantic-base-url', 'embed');

    const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
    const ensureModelList = () => win.ModelList ? Promise.resolve() : loadScript('js/model_list.js?v=1.0.1');
    const settingValue = (id) => { const el = doc.getElementById(id); return el ? el.value.trim() : ''; };
    const textEndpoint = () => ({ baseUrl: settingValue('cfg-base-url'), apiKey: settingValue('cfg-api-key') });
    const borrowKey = (baseUrl, groups) => (typeof borrowedApiKey === 'function' ? borrowedApiKey(baseUrl, groups) : '');
    const visionEndpoint = () => {
      const baseUrl = settingValue('cfg-vision-base-url') || GEMINI_BASE;
      return { baseUrl, apiKey: settingValue('cfg-vision-api-key') || borrowKey(baseUrl, [textEndpoint()]) };
    };
    const imageEndpoint = () => ({
      baseUrl: GEMINI_BASE,
      apiKey: settingValue('cfg-image-api-key') || borrowKey(GEMINI_BASE, [visionEndpoint(), textEndpoint()])
    });
    const semanticEndpoint = () => ({ baseUrl: settingValue('cfg-semantic-base-url') || 'http://localhost:11434', apiKey: settingValue('cfg-semantic-api-key') });
    const fastEndpoint = () => {
      const baseUrl = settingValue('cfg-fast-url') || settingValue('cfg-base-url');
      return { baseUrl, apiKey: settingValue('cfg-fast-key') || borrowKey(baseUrl, [textEndpoint()]) };
    };
    const thinkingEndpoint = () => {
      const baseUrl = settingValue('cfg-thinking-url') || settingValue('cfg-base-url');
      return { baseUrl, apiKey: settingValue('cfg-thinking-key') || borrowKey(baseUrl, [textEndpoint()]) };
    };
    const syncTierPresetSuggestionsOnFocus = (providerSelectId, urlInputId, datalistId) => {
      const sel = doc.getElementById(providerSelectId);
      const urlEl = urlInputId ? doc.getElementById(urlInputId) : null;
      const tierUrl = urlEl ? String(urlEl.value || '').trim() : '';
      const tierProvider = sel ? String(sel.value || '').trim() : '';
      let prov = '';
      if ((!tierProvider || tierProvider === 'inherit') && !tierUrl) {
        prov = doc.getElementById('cfg-text-provider')?.value || '';
      } else if (tierProvider && tierProvider !== 'inherit') {
        prov = tierProvider;
      } else {
        return;
      }
      if (!prov || prov === 'custom') return;
      const preset = TEXT_PROVIDER_PRESETS[prov];
      if (preset && Array.isArray(preset.models)) {
        updateModelSuggestionsList(preset.models, datalistId);
      }
    };

    const textModelField = { input: doc.getElementById('cfg-model'), kind: 'text', endpoint: textEndpoint };
    [
      textModelField,
      { input: doc.getElementById('cfg-fast-model'), kind: 'text', tier: 'fast', endpoint: fastEndpoint, onFocus: () => syncTierPresetSuggestionsOnFocus('cfg-fast-provider', 'cfg-fast-url', 'fast-model-suggestions') },
      { input: doc.getElementById('cfg-thinking-model'), kind: 'text', tier: 'thinking', endpoint: thinkingEndpoint, onFocus: () => syncTierPresetSuggestionsOnFocus('cfg-thinking-provider', 'cfg-thinking-url', 'thinking-model-suggestions') },
      { input: doc.getElementById('cfg-vision-model'), kind: 'text', endpoint: visionEndpoint },
      { input: doc.getElementById('cfg-voice-model-rt'), kind: 'voice', endpoint: visionEndpoint },
      { input: doc.getElementById('cfg-voice-model-bt'), kind: 'voice', endpoint: visionEndpoint },
      { input: doc.getElementById('cfg-voice-refine-model'), kind: 'text', endpoint: visionEndpoint },
      { input: doc.getElementById('cfg-image-model'), kind: 'image', endpoint: imageEndpoint },
      { input: doc.getElementById('cfg-semantic-model'), kind: 'embed', endpoint: semanticEndpoint }
    ].forEach((field) => {
      if (field.input) field.input.addEventListener('focus', () => {
        if (field.onFocus) field.onFocus();
        ensureModelList().then(() => win.ModelList.refreshIfStale(field), () => {});
      });
    });

    const btnFetchModelsEl = doc.getElementById('btn-fetch-models');
    if (btnFetchModelsEl) {
      syncFetchModelsButtonVisibility();
      btnFetchModelsEl.addEventListener('click', async () => {
        if (isSykiLiteActive()) {
          syncFetchModelsButtonVisibility();
          clearFetchModelsFeedback();
          return;
        }
        const ep = textEndpoint();
        if (!ep.baseUrl) {
          const msg = t('pleaseEnterBaseUrl');
          setFetchModelsFeedback(msg, 'error');
          showMessage(msg, 3000, { important: true });
          return;
        }
        btnFetchModelsEl.disabled = true;
        const originalText = btnFetchModelsEl.textContent;
        const loadingText = t('fetchModelsLoading');
        btnFetchModelsEl.textContent = loadingText;
        clearFetchModelsFeedback();
        try {
          const loaders = [ensureModelList()];
          if (!win.LlmError) {
            if (typeof ensureFeature === 'function') {
              loaders.push(ensureFeature('ai').catch(() => {}));
            } else if (typeof loadScript === 'function') {
              loaders.push(loadScript('js/llm_error.js?v=1.0.1').catch(() => {}));
            }
          }
          await Promise.all(loaders);
          const n = await win.ModelList.refresh(textModelField);
          if (n > 0) {
            setFetchModelsFeedback(t('fetchModelsFound', { count: n }), 'success');
            const modelInput = textModelField.input;
            if (modelInput && !modelInput.value.trim() && modelInput.list && modelInput.list.options[0]) {
              modelInput.value = modelInput.list.options[0].value;
            }
          } else {
            setFetchModelsFeedback(t('fetchModelsEmpty'), 'error');
          }
        } catch (err) {
          setFetchModelsFeedback(formatFetchModelsError(err, ep), 'error');
        } finally {
          btnFetchModelsEl.disabled = false;
          btnFetchModelsEl.textContent = originalText;
        }
      });
    }

    const cfgLanguageSelect = doc.getElementById('cfg-language');
    if (cfgLanguageSelect) {
      cfgLanguageSelect.onchange = () => {
        S.config.general.language = cfgLanguageSelect.value;
        const imeCheckbox = doc.getElementById('cfg-ime-guardian');
        const caps = typeof getPlatformCapabilities === 'function' ? getPlatformCapabilities() : S.platformCapabilities;
        const hasPersistedIme = typeof hasPersistedImeGuardianSetting === 'function'
          ? hasPersistedImeGuardianSetting()
          : S.hasPersistedImeGuardianSetting;
        if (imeCheckbox && (!caps || caps.nativeImeSwitch !== false) && !hasPersistedIme) {
          imeCheckbox.checked = (cfgLanguageSelect.value === 'ja');
        }
        applyLanguage();
      };
    }
  }

  const api = {
    create,
    inferBaseUrlForModel,
    inferProviderFromUrl,
    shouldAutoFillBaseUrl,
    validateUrlValue,
    validateNumericValue,
    syncDescribedByToken,
    TEXT_PROVIDER_PRESETS,
    bindProviderAndModelControls,
  };
  global.SykiSettingsModal = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
