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
    let providerDetectReqToken = 0;
    let openerEl = null;
    const boundSettingsTablists = new WeakSet();

    function getTabStrip() {
      return (win && win.TabStrip) || global.TabStrip || null;
    }

    function syncTabEntries(listEl, entries, activeId) {
      const valid = entries.filter((entry) => entry && entry.btn);
      const TS = getTabStrip();
      if (TS && typeof TS.syncTablist === 'function') {
        TS.syncTablist({
          listEl,
          tabs: valid.map((entry) => entry.btn),
          getId: (_btn, i) => valid[i].id,
          activeId,
          getPanel: (_btn, i) => valid[i].panel || null,
        });
        // Also ensure panels without a matching button stay synchronized.
        entries.forEach((entry) => {
          if (!entry || entry.btn || !entry.panel) return;
          if (entry.panel.classList && typeof entry.panel.classList.toggle === 'function') {
            entry.panel.classList.toggle('hidden', entry.id !== activeId);
          }
        });
        return;
      }
      const hasActive = valid.some((entry) => entry.id === activeId);
      valid.forEach((entry, idx) => {
        const isActive = entry.id === activeId;
        const isFocusable = isActive || (!hasActive && idx === 0);
        if (entry.btn.classList && typeof entry.btn.classList.toggle === 'function') {
          entry.btn.classList.toggle('active', isActive);
        }
        if (typeof entry.btn.setAttribute === 'function') {
          entry.btn.setAttribute('role', 'tab');
          entry.btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
          entry.btn.setAttribute('tabindex', isFocusable ? '0' : '-1');
        }
      });
      entries.forEach((entry) => {
        if (!entry || !entry.panel) return;
        const isActive = entry.id === activeId;
        if (entry.panel.classList && typeof entry.panel.classList.toggle === 'function') {
          entry.panel.classList.toggle('hidden', !isActive);
        }
        if (typeof entry.panel.setAttribute === 'function') {
          entry.panel.setAttribute('role', 'tabpanel');
        }
      });
    }

    function getSettingsTabEntries(els) {
      return [
        { id: 'general', btn: els.tabBtnGeneral, panel: els.paneGeneral },
        { id: 'model', btn: els.tabBtnModel, panel: els.paneModel },
        { id: 'agent', btn: els.tabBtnAgent, panel: els.paneAgent },
        { id: 'sync', btn: els.tabBtnSync, panel: els.paneSync },
        { id: 'shortcuts', btn: els.tabBtnShortcuts, panel: els.paneShortcuts },
      ];
    }

    function ensureSettingsTablistBound(settingsModal) {
      const tablistEl = settingsModal && typeof settingsModal.querySelector === 'function'
        ? settingsModal.querySelector('.settings-tabs')
        : null;
      if (!tablistEl || boundSettingsTablists.has(tablistEl)) return tablistEl;
      const TS = getTabStrip();
      if (!TS || typeof TS.bindTablist !== 'function') return tablistEl;
      boundSettingsTablists.add(tablistEl);
      TS.bindTablist({
        listEl: tablistEl,
        orientation: 'horizontal',
        activation: 'auto',
        getTabs: () => {
          const curEls = deps.getElements ? deps.getElements() : {};
          return getSettingsTabEntries(curEls).map((e) => e.btn).filter(Boolean);
        },
        getId: (btn) => {
          const curEls = deps.getElements ? deps.getElements() : {};
          const match = getSettingsTabEntries(curEls).find((e) => e.btn === btn);
          return match ? match.id : (btn && btn.id ? btn.id.replace(/^tab-btn-/, '') : '');
        },
        onActivate: (id) => {
          if (id) switchTab(id);
        },
      });
      return tablistEl;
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
    }

    function switchTab(tabName) {
      // Normalize legacy tab names
      if (tabName === 'text') tabName = 'general';
      if (tabName === 'autocomplete' || tabName === 'vision' || tabName === 'image') tabName = 'model';
      if (tabName === 'cli') tabName = 'agent';
      if (tabName === 'scraps') tabName = 'sync';
      if (tabName === 'keys') tabName = 'shortcuts';

      const els = deps.getElements ? deps.getElements() : {};
      const {
        settingsModal,
        tabBtnGeneral,
        tabBtnModel,
        tabBtnAgent,
        tabBtnSync,
        tabBtnShortcuts,
        paneGeneral,
        paneText,
        paneImage,
        paneModel,
        paneAgent,
        paneSync,
        paneShortcuts,
      } = els;

      // 0ms immediate UI switch: toggle tab highlight, ARIA tablist state, & pane visibility without blocking
      const tablistEl = ensureSettingsTablistBound(settingsModal);
      syncTabEntries(tablistEl, getSettingsTabEntries(els), tabName);

      if (paneText) paneText.classList.toggle('hidden', true);
      if (paneImage) paneImage.classList.toggle('hidden', true);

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
            if (win.SpeechSettings) {
              win.SpeechSettings.init({ t: deps.t, backend: win.backend, doc: doc });
              win.SpeechSettings.load(config);
            }
            if (win.SemanticSettings) {
              win.SemanticSettings.init({
                t: deps.t,
                backend: win.backend,
                doc: doc,
                oneLine: deps.oneLineFailure,
              });
              win.SemanticSettings.load(config);
            }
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

    function open() {
      const els = deps.getElements ? deps.getElements() : {};
      const {
        settingsModal,
        contextMenu,
        tabBtnGeneral,
        tabBtnModel,
        tabBtnAgent,
        tabBtnSync,
        tabBtnShortcuts,
      } = els;

      if (contextMenu) contextMenu.classList.add('hidden');
      const refreshRequested = deps.consumeRefreshRequested ? deps.consumeRefreshRequested() : false;
      // A second open of a dialog that is already up (Ctrl+, again, the gear button) only brings the focus back: reading every field
      // from the config again would wipe what was typed, and the new snapshot would make Cancel keep a language or theme tried since.
      if (settingsModal && !settingsModal.classList.contains('hidden') && !refreshRequested) {
        if (tabBtnGeneral && !settingsModal.contains(doc.activeElement)) tabBtnGeneral.focus();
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

      const inferTierProvider = (url, model) => {
        const u = String(url || '').trim().toLowerCase();
        const m = String(model || '').trim().toLowerCase();
        if (!u) return 'inherit';
        if (u.startsWith('syki-lite://')) return 'syki-lite';
        if (u.includes('generativelanguage.googleapis.com')) return 'gemini';
        if (u.includes('api.openai.com')) return 'openai';
        if (u.includes('openrouter.ai')) return m.includes('claude') ? 'claude' : 'openrouter';
        if (u.includes('groq.com')) return 'groq';
        if (u.includes('api.deepseek.com')) return 'deepseek';
        if (u.includes('dashscope')) return 'qwen';
        if (u.includes('api.mistral.ai')) return 'mistral';
        if (u.includes('11434')) return 'ollama';
        if (u.includes('1234')) return 'lmstudio';
        return 'inherit';
      };
      setVal('cfg-fast-provider', inferTierProvider(tf.baseUrl, tf.model));
      setVal('cfg-thinking-provider', inferTierProvider(tt.baseUrl, tt.model));

      const tierSelectEl = byId('cfg-text-tier-select');
      const tierTabsEl = byId('ai-tier-tabs');
      if (tierSelectEl) {
        const getTierBtns = () => (tierTabsEl && typeof tierTabsEl.querySelectorAll === 'function'
          ? Array.from(tierTabsEl.querySelectorAll('.ai-tier-tab'))
          : []);
        const applyTextTierPanel = () => {
          const val = tierSelectEl.value || 'standard';
          const panels = {
            standard: byId('text-tier-panel-standard'),
            fast: byId('text-tier-panel-fast'),
            thinking: byId('text-tier-panel-thinking'),
          };
          const btns = getTierBtns();
          const btnByTier = {};
          btns.forEach((btn) => {
            if (btn && btn.dataset && btn.dataset.tier) btnByTier[btn.dataset.tier] = btn;
          });
          syncTabEntries(tierTabsEl, [
            { id: 'standard', btn: btnByTier.standard || null, panel: panels.standard },
            { id: 'fast', btn: btnByTier.fast || null, panel: panels.fast },
            { id: 'thinking', btn: btnByTier.thinking || null, panel: panels.thinking },
          ], val);
        };
        tierSelectEl.value = 'standard';
        applyTextTierPanel();
        if (!tierSelectEl.dataset.wired) {
          tierSelectEl.dataset.wired = '1';
          tierSelectEl.addEventListener('change', applyTextTierPanel);
          if (tierTabsEl) {
            tierTabsEl.addEventListener('click', (e) => {
              const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('.ai-tier-tab') : null;
              if (!btn || !btn.dataset || !btn.dataset.tier) return;
              tierSelectEl.value = btn.dataset.tier;
              applyTextTierPanel();
            });
            const TS = getTabStrip();
            if (TS && typeof TS.bindTablist === 'function') {
              TS.bindTablist({
                listEl: tierTabsEl,
                orientation: 'horizontal',
                activation: 'auto',
                getTabs: getTierBtns,
                getId: (btn) => (btn && btn.dataset && btn.dataset.tier) || '',
                onActivate: (tier) => {
                  if (!tier) return;
                  tierSelectEl.value = tier;
                  applyTextTierPanel();
                },
              });
            }
          }
        }
      }

      setChecked('cfg-inherit-to-all', config.general ? (config.general.inheritTextConnection !== false) : true);
      setVal('cfg-rewrite-history-dir', (config.general && config.general.rewriteHistoryDir) || 'history');

      const tabBarTopEl = byId('cfg-tab-bar-top');
      if (tabBarTopEl) tabBarTopEl.checked = !!(config.general && config.general.tabBarTop);
      const tabDockEl = byId('cfg-tab-dock');
      if (tabDockEl) tabDockEl.checked = !(config.general && config.general.tabDock === false);
      const tabStripWidthEl = byId('cfg-tab-strip-width');
      if (tabStripWidthEl) {
        tabStripWidthEl.value = String(Math.max(12, Math.min(48, Math.round(Number(config.general && config.general.tabStripWidth) || 24))));
        const widthOut = byId('cfg-tab-strip-width-value');
        const showWidth = () => { if (widthOut) widthOut.textContent = tabStripWidthEl.value + 'px'; };
        showWidth();
        if (!tabStripWidthEl.dataset.wired) {
          tabStripWidthEl.dataset.wired = '1';
          tabStripWidthEl.addEventListener('input', showWidth);
        }
      }
      const tabHideDelayEl = byId('cfg-tab-hide-delay');
      if (tabHideDelayEl) {
        const rawDelay = config.general && config.general.tabHideDelayMs;
        const delay = typeof rawDelay === 'number' && isFinite(rawDelay) ? rawDelay : 300;
        tabHideDelayEl.value = String(Math.max(0, Math.min(1500, Math.round(delay / 50) * 50)));
        const delayOut = byId('cfg-tab-hide-delay-value');
        const showDelay = () => { if (delayOut) delayOut.textContent = tabHideDelayEl.value + 'ms'; };
        showDelay();
        if (!tabHideDelayEl.dataset.wired) {
          tabHideDelayEl.dataset.wired = '1';
          tabHideDelayEl.addEventListener('input', showDelay);
        }
      }
      const tabHideDurEl = byId('cfg-tab-hide-duration');
      if (tabHideDurEl) {
        const rawDur = config.general && config.general.tabHideDurationMs;
        const dur = typeof rawDur === 'number' && isFinite(rawDur) ? rawDur : 250;
        tabHideDurEl.value = String(Math.max(100, Math.min(2000, Math.round(dur / 50) * 50)));
        const durOut = byId('cfg-tab-hide-duration-value');
        const showDur = () => { if (durOut) durOut.textContent = tabHideDurEl.value + 'ms'; };
        showDur();
        if (!tabHideDurEl.dataset.wired) {
          tabHideDurEl.dataset.wired = '1';
          tabHideDurEl.addEventListener('input', showDur);
        }
      }
      const tabDockOsEl = byId('cfg-tab-dock-follow-os');
      if (tabDockOsEl) tabDockOsEl.checked = !!(config.general && config.general.tabDockFollowOs);
      const tabDockStrengthEl = byId('cfg-tab-dock-strength');
      if (tabDockStrengthEl) {
        const strength = (config.general && Number(config.general.tabDockStrength)) || 100;
        tabDockStrengthEl.value = String(Math.max(20, Math.min(100, strength)));
        if (tabDockEl) tabDockStrengthEl.disabled = !tabDockEl.checked;
        if (tabDockOsEl && tabDockEl) tabDockOsEl.disabled = !tabDockEl.checked;
        const out = byId('cfg-tab-dock-strength-value');
        const show = () => { if (out) out.textContent = tabDockStrengthEl.value + '%'; };
        show();
        if (!tabDockStrengthEl.dataset.wired) {
          tabDockStrengthEl.dataset.wired = '1';
          tabDockStrengthEl.addEventListener('input', show);
          if (tabDockEl) {
            tabDockEl.addEventListener('change', () => {
              tabDockStrengthEl.disabled = !tabDockEl.checked;
              if (tabDockOsEl) tabDockOsEl.disabled = !tabDockEl.checked;
            });
          }
        }
      }
      setChecked('cfg-rewrite-history-link', config.general ? (config.general.rewriteHistoryLink !== false) : true);

      if (deps.syncTextProviderSelect) deps.syncTextProviderSelect();
      if (deps.updateApiKeyPlaceholders) deps.updateApiKeyPlaceholders();

      setChecked('cfg-auto-enabled', config.autocomplete && config.autocomplete.enabled);
      setVal('cfg-auto-base-url', (config.autocomplete && config.autocomplete.baseUrl) || 'http://localhost:11434');
      setVal('cfg-auto-model', (config.autocomplete && config.autocomplete.model) || 'qwen2.5:latest');
      setVal('cfg-auto-api-key', (config.autocomplete && config.autocomplete.apiKey) || '');
      setVal('cfg-auto-delay', (config.autocomplete && config.autocomplete.delayMs) || 500);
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
          : { model: config.voice && config.voice.model, apiStyle: config.voice && config.voice.apiStyle };
        setVal('cfg-voice-model' + sfx, prof.model || 'gemini-transcribe-1');
        setVal('cfg-voice-api-style' + sfx, (prof.apiStyle === 'interactions' || prof.apiStyle === 'generateContent') ? prof.apiStyle : 'auto');
      });
      if (deps.listToText) {
        setVal('cfg-voice-language', deps.listToText(config.voice && config.voice.languageCodes, ', '));
        setVal('cfg-voice-vocabulary', deps.listToText(config.voice && config.voice.customVocabulary, '\n'));
      }
      setVal('cfg-voice-mode', (config.voice && config.voice.mode === 'verbatim') ? 'verbatim' : 'smart');
      setVal('cfg-voice-silence', (config.voice && config.voice.silence_timeout_sec) || 5);
      setChecked('cfg-bar-voice', !(config.general && config.general.barVoice === false));
      setVal('cfg-voice-bar-silence', (config.voice && config.voice.barSilenceSec) || 1.5);
      const voiceRefine = (config.voice && config.voice.refine) || {};
      setChecked('cfg-voice-refine-enabled', deps.voiceRefineEnabled ? deps.voiceRefineEnabled() : false);
      if (deps.initMeetingAudioSettings) deps.initMeetingAudioSettings();
      setVal('cfg-voice-refine-model', voiceRefine.model || 'gemini-flash-lite-latest');
      setVal('cfg-voice-refine-timeout', voiceRefine.timeoutSec || 5);
      setVal('cfg-voice-prompt', (config.voice && config.voice.prompt) || '');
      const voiceCredentialHintEl = byId('cfg-voice-credential-hint');
      if (voiceCredentialHintEl) {
        voiceCredentialHintEl.classList.toggle('hidden', !!(config.voice && config.voice.apiKey));
      }

      setVal('cfg-cli-model', (config.cli && config.cli.model) || '');
      setVal('cfg-cli-base-url', (config.cli && config.cli.baseUrl) || '');
      setVal('cfg-cli-api-key', (config.cli && config.cli.apiKey) || '');
      setVal('cfg-cli-system-prompt', (config.cli && config.cli.systemPrompt) || '');
      setChecked('cfg-cli-open-new-tab', config.cli ? (config.cli.openResultInNewTab !== false) : true);
      if (deps.cliResultPlacement) setVal('cfg-cli-result-placement', deps.cliResultPlacement());
      setChecked('cfg-cli-open-error-tab', config.cli ? (config.cli.openErrorInNewTab !== false) : true);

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
        mermaidToneSelect.value = win.MermaidTone.normalizeTone(config.general.mermaidTone);
      }
      setVal('cfg-diagram-detail', (config.general && config.general.diagramDetail) || 'balanced');
      setVal('cfg-diagram-style', (config.general && config.general.diagramStyle) || 'material');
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
      setChecked('cfg-trim-webview', !config.general || config.general.trimWebViewWhenHidden !== false);
      setChecked('cfg-webview-inproc-gpu', !!(config.general && config.general.webViewInProcessGpu === true));
      setChecked('cfg-tray-resident', !config.general || config.general.trayResident !== false);
      setChecked('cfg-split-view-on-startup', !!(config.general && config.general.splitViewOnStartup));
      if (deps.updateCheckAtStartup) setChecked('cfg-check-updates', deps.updateCheckAtStartup());
      if (deps.renderCloudConsentRow) deps.renderCloudConsentRow();

      setVal('cfg-scrap-dir', (config.scraps && config.scraps.scrapDir) || config.scrap_dir || '~/Documents/syki-sok/scraps');
      setVal('cfg-max-pipe-size', (config.scraps && config.scraps.maxPipeSizeMB) || config.max_pipe_size_mb || 10);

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

      if (settingsModal) settingsModal.classList.remove('hidden');

      resetTabInit();

      setTimeout(() => {
        if (deps.refreshSendToStatus) deps.refreshSendToStatus();
        if (deps.refreshFileTypesStatus) deps.refreshFileTypesStatus();
        if (deps.updateShortcutLabels) deps.updateShortcutLabels();
      }, 20);
      setTimeout(() => {
        const shown = [tabBtnGeneral, tabBtnModel, tabBtnAgent, tabBtnSync, tabBtnShortcuts].find(
          (b) => b && b.classList && b.classList.contains('active')
        );
        const target = shown || tabBtnGeneral;
        if (target) target.focus();
      }, 50);
    }

    function close() {
      if (deps.clearRecordingAction) deps.clearRecordingAction();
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

    return {
      switchTab,
      open,
      close,
      restoreLiveConfigFromSnapshot,
      cancel,
      updateProviderDetection,
      resetTabInit,
    };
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

  const api = { create, inferBaseUrlForModel, shouldAutoFillBaseUrl };
  global.SykiSettingsModal = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
