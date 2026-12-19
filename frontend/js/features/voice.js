// syki feature module: voice (extracted from frontend/js/app.js)
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.voice = function register_voice(SykiApp) {
    with (SykiApp) {
  // @syki-feature-body-start
  let voiceModulesInitialized = false;
  let pendingEarlyVoiceAfterDefer = false;
  function ensureVoiceModules() {
    if (voiceModulesInitialized) return;
    if (!window.BarVoice && !window.VoiceInput) return;
    voiceModulesInitialized = true;
    if (window.BarVoice) {
      barVoice = window.BarVoice.create({
        document: document, window: window, navigator: navigator, VoiceInput: window.VoiceInput,
        getConfig: () => config, getBackend: () => window.backend, t: (key, params) => t(key, params),
        openVoiceSettings: () => openSettings('media'),
        formatError: (err, cfg) => {
          const rawText = err && typeof err === 'object' ? String(err.message != null ? err.message : err) : String(err == null ? '' : err);
          const structured = formatStructuredBackendError(err);
          const redacted = redactLlmSecrets((structured && structured.message) || rawText);
          if (structured && structured.code && structured.message && structured.message !== rawText) {
            return redacted;
          }
          return plainLlmError(redacted, cfg || (config && config.voice));
        },
        onSetupNeeded: (preflight) => {
          const helpers = window.VoiceInput && window.VoiceInput.helpers;
          const fallbackKey = preflight && preflight.kind === 'local' ? 'voiceSetupLocalMissing' : 'voiceSetupCloudMissing';
          const text = (helpers && typeof helpers.formatPreflightSetupMessage === 'function')
            ? helpers.formatPreflightSetupMessage(preflight, (k, p) => t(k, p))
            : t(fallbackKey);
          showVoiceBanner({
            kind: 'setup',
            text: text,
            showInstallLocal: !(preflight && preflight.localReady),
            showSettings: true,
            showCheckAudio: false
          });
        }
      });
      if (inlinePromptInput && inlinePromptBar) {
        barVoice.attach('ask', {
          input: inlinePromptInput, row: inlinePromptBar.querySelector('.inline-prompt-row'), send: btnInlinePromptSend,
          onText: () => { lastInlineBarVoiceAt = Date.now(); if (askBarFade && askBarFade.markTyped) askBarFade.markTyped(); }
        });
      }
      if (cliFilterInput && cliFilterBar) {
        barVoice.attach('cmd', {
          input: cliFilterInput, row: cliFilterBar.querySelector('.inline-prompt-row'), send: btnCliFilterSend,
          available: () => isAiCliMode, // the manual mode takes a command: exact input, typed
          onText: () => { if (cliBarFade && cliBarFade.markTyped) cliBarFade.markTyped(); }
        });
      }
      window.__barVoiceHandle = (reqId, text, err) => barVoice.handleResult(reqId, text, err);
      window.__barVoiceBusy = () => barVoice.busy();
    }
    if (window.VoiceInput && window.VoiceInput.onStateChange) {
      window.VoiceInput.onStateChange((recording) => {
        if (btnVoiceInput) btnVoiceInput.classList.toggle('active', !!recording);
      });
    }
    if (pendingEarlyVoiceAfterDefer && window.VoiceInput) {
      pendingEarlyVoiceAfterDefer = false;
      setTimeout(() => { if (window.VoiceInput) window.VoiceInput.toggle(); }, 0);
    }
  }
  ensureVoiceModules();

  async function triggerVoiceToggle(opts) {
    try {
      await ensureFeature('voice');
      ensureVoiceModules();
      if (opts && opts.barId && barVoice) {
        barVoice.toggle(opts.barId);
        return;
      }
      if (window.VoiceInput) {
        if (opts && opts.raw) window.VoiceInput.toggle({ raw: true });
        else window.VoiceInput.toggle();
      }
    } catch (err) {
      console.warn('Voice feature load failed:', err);
    }
  }


  // Non-modal Inline Voice Setup / Warning Banner
  let voiceBannerKind = '';
  let voiceBannerPendingKind = '';
  let voiceBannerSeq = 0;
  let voiceBannerWired = false;
  let voiceBannerA11y = null;
  let voiceRecoveryBarA11y = null;
  function ensureVoiceBannerWired() {
    if (voiceBannerWired) return;
    const banner = document.getElementById('voice-inline-banner');
    if (!banner) return;
    voiceBannerWired = true;
    voiceBannerA11y = (window.A11y && typeof window.A11y.bindRecoverySurface === 'function')
      ? window.A11y.bindRecoverySurface(banner, {
          isOpen: () => !banner.classList.contains('hidden'),
          onClose: () => hideVoiceBanner()
        })
      : null;
    const btnClose = document.getElementById('btn-voice-banner-close');
    const btnSettings = document.getElementById('btn-voice-banner-settings');
    const btnInstallLocal = document.getElementById('btn-voice-banner-install-local');
    const btnCheckAudio = document.getElementById('btn-voice-banner-check-audio');
    if (btnClose) btnClose.onclick = () => hideVoiceBanner();
    if (btnSettings) btnSettings.onclick = () => {
      hideVoiceBanner('setup');
      openSettings('media');
    };
    if (btnInstallLocal) btnInstallLocal.onclick = async () => {
      hideVoiceBanner('setup');
      await openSettings('media');
      setTimeout(() => {
        const installBtn = document.getElementById('btn-speech-rt-install') || document.getElementById('btn-speech-batch-install');
        if (installBtn && !installBtn.disabled && !installBtn.classList.contains('hidden')) {
          installBtn.click();
        }
      }, 120);
    };
    if (btnCheckAudio) btnCheckAudio.onclick = async () => {
      await openSettings('media');
      setTimeout(() => {
        const checkBtn = document.getElementById('btn-check-meeting-audio');
        if (checkBtn && !checkBtn.disabled) checkBtn.click();
      }, 120);
    };
  }

  function renderVoiceBanner(opts) {
    const banner = document.getElementById('voice-inline-banner');
    const textEl = document.getElementById('voice-inline-banner-text');
    const metaEl = document.getElementById('voice-inline-banner-meta');
    const btnCheckAudio = document.getElementById('btn-voice-banner-check-audio');
    const btnInstallLocal = document.getElementById('btn-voice-banner-install-local');
    const btnSettings = document.getElementById('btn-voice-banner-settings');
    const btnClose = document.getElementById('btn-voice-banner-close');
    if (!banner || !textEl) return;
    ensureVoiceBannerWired();
    const o = opts || {};
    voiceBannerKind = o.kind || 'setup';
    voiceBannerPendingKind = '';
    const isErr = voiceBannerKind === 'meeting-error';
    const wasHidden = banner.classList.contains('hidden');
    if (wasHidden && voiceBannerA11y) voiceBannerA11y.rememberOpener();
    banner.classList.toggle('is-error', isErr);
    textEl.textContent = o.text || '';
    if (metaEl) {
      metaEl.textContent = o.meta || '';
      metaEl.classList.toggle('hidden', !o.meta);
    }
    if (btnCheckAudio) btnCheckAudio.classList.toggle('hidden', !o.showCheckAudio);
    if (btnInstallLocal) btnInstallLocal.classList.toggle('hidden', !o.showInstallLocal);
    if (btnSettings) btnSettings.classList.toggle('hidden', o.showSettings === false);
    banner.classList.remove('hidden');
    if (voiceBannerA11y) {
      voiceBannerA11y.handoffFocus([btnInstallLocal, btnCheckAudio, btnSettings, btnClose]);
    }
    const announceText = [o.text, o.meta].filter(Boolean).join(' ').trim();
    if (announceText && window.A11y && typeof window.A11y.announce === 'function') {
      window.A11y.announce(announceText, isErr ? 'assertive' : 'polite');
    }
  }

  function showVoiceBanner(opts) {
    const o = opts || {};
    const nextKind = o.kind || 'setup';
    const seq = ++voiceBannerSeq;
    const banner = document.getElementById('voice-inline-banner');
    if (!banner) {
      voiceBannerPendingKind = nextKind;
      ensureModalHydrated('voice-inline-banner', 'partials/voice-inline-banner.html', null, { container: 'workspace' })
        .then(() => {
          if (seq !== voiceBannerSeq) return;
          if (!document.getElementById('voice-inline-banner')) {
            voiceBannerPendingKind = '';
            return;
          }
          renderVoiceBanner(o);
        })
        .catch(() => {
          if (seq === voiceBannerSeq) voiceBannerPendingKind = '';
        });
      return;
    }
    renderVoiceBanner(o);
  }

  function hideVoiceBanner(expectedKind) {
    const activeKind = voiceBannerKind || voiceBannerPendingKind;
    if (expectedKind && (!activeKind || activeKind !== expectedKind)) return;
    voiceBannerSeq++;
    const banner = document.getElementById('voice-inline-banner');
    const wasOpen = !!(banner && !banner.classList.contains('hidden'));
    if (banner) banner.classList.add('hidden');
    voiceBannerKind = '';
    voiceBannerPendingKind = '';
    if (wasOpen && voiceBannerA11y) voiceBannerA11y.restoreFocus();
  }

  // Pending Voice Recovery Banner (AAA)
  async function checkPendingVoiceCaches() {
    if (!window.backend || typeof window.backend.listVoiceCaches !== 'function') return;
    try {
      const caches = await window.backend.listVoiceCaches();
      if (!Array.isArray(caches) || caches.length === 0) return;

      await ensureModalHydrated('voice-recovery-bar', 'partials/voice-recovery-bar.html', null, { container: 'workspace' });
      const bar = document.getElementById('voice-recovery-bar');
      const textEl = document.getElementById('voice-recovery-text');
      const progressWrap = document.getElementById('voice-recovery-progress-wrap');
      const progressEl = document.getElementById('voice-recovery-progress');
      const btnTranscribe = document.getElementById('btn-voice-recovery-transcribe');
      const btnRetry = document.getElementById('btn-voice-recovery-retry');
      const btnSettings = document.getElementById('btn-voice-recovery-settings');
      const btnCancel = document.getElementById('btn-voice-recovery-cancel');
      const btnDiscard = document.getElementById('btn-voice-recovery-discard');
      const btnClose = document.getElementById('btn-voice-recovery-close');
      if (!bar || !textEl || !btnTranscribe || !btnDiscard) return;

      let activeItems = caches.slice();
      let running = false;
      let cancelRequested = false;

      const hideBar = () => {
        const wasOpen = !bar.classList.contains('hidden');
        if (running) cancelRequested = true;
        bar.classList.add('hidden');
        if (wasOpen && voiceRecoveryBarA11y) voiceRecoveryBarA11y.restoreFocus();
      };

      if (voiceRecoveryBarA11y && typeof voiceRecoveryBarA11y.destroy === 'function') {
        voiceRecoveryBarA11y.destroy();
      }
      voiceRecoveryBarA11y = (window.A11y && typeof window.A11y.bindRecoverySurface === 'function')
        ? window.A11y.bindRecoverySurface(bar, {
            isOpen: () => !bar.classList.contains('hidden'),
            onClose: hideBar
          })
        : null;

      const setBarMode = (mode) => {
        if (progressWrap) progressWrap.classList.toggle('hidden', mode !== 'running' && mode !== 'failed');
        btnTranscribe.classList.toggle('hidden', mode !== 'idle');
        if (btnRetry) btnRetry.classList.toggle('hidden', mode !== 'failed');
        if (btnSettings) btnSettings.classList.toggle('hidden', mode !== 'failed');
        if (btnCancel) btnCancel.classList.toggle('hidden', mode !== 'running');
        btnDiscard.classList.toggle('hidden', mode === 'running');
        if (btnClose) btnClose.classList.toggle('hidden', mode === 'running');
        if (voiceRecoveryBarA11y) {
          if (mode === 'running') {
            voiceRecoveryBarA11y.handoffFocus([btnCancel]);
          } else if (mode === 'failed') {
            voiceRecoveryBarA11y.handoffFocus([btnRetry, btnSettings, btnDiscard, btnClose]);
          } else {
            voiceRecoveryBarA11y.handoffFocus([btnTranscribe, btnDiscard, btnClose]);
          }
        }
      };

      const renderIdle = () => {
        const count = activeItems.length;
        const latest = activeItems[0];
        textEl.textContent = count === 1
          ? t('voiceRecoverySingle', { timestamp: latest.timestamp, size: latest.sizeStr })
          : t('voiceRecoveryMultiple', { count: String(count), timestamp: latest.timestamp, size: latest.sizeStr });
        const wasHidden = bar.classList.contains('hidden');
        if (wasHidden && voiceRecoveryBarA11y) voiceRecoveryBarA11y.rememberOpener();
        setBarMode('idle');
        bar.classList.remove('hidden');
      };

      renderIdle();

      if (btnClose) btnClose.onclick = hideBar;
      if (btnSettings) btnSettings.onclick = () => openSettings('media');
      if (btnCancel) btnCancel.onclick = () => {
        if (!running) return;
        cancelRequested = true;
        btnCancel.disabled = true;
      };

      btnDiscard.onclick = async () => {
        if (running) return;
        const count = activeItems.length;
        if (!(await customConfirm(t('voiceRecoveryDiscardConfirm', { count: String(count) })))) return;
        try {
          if (activeItems.length === caches.length && window.backend.discardAllVoiceCaches) {
            await window.backend.discardAllVoiceCaches();
          } else {
            for (const c of activeItems) {
              await window.backend.discardVoiceCache(c.path);
            }
          }
          showMessage(t('voiceDiscardSuccess'), 2500);
        } catch (e) {
          showMessage(String((e && e.message) || e), 4000, { important: true });
        }
        hideBar();
      };

      const runBatch = async (itemsToRun) => {
        if (running || !itemsToRun.length) return;
        running = true;
        cancelRequested = false;
        if (btnCancel) btnCancel.disabled = false;
        setBarMode('running');

        const jobs = itemsToRun.map((item) => {
          const profile = item.kind === 'meeting' ? 'batch' : 'realtime';
          const timeout = item.kind === 'meeting' ? 300 : 0;
          const voiceJSON = window.VoiceInput && window.VoiceInput.configJSON
            ? window.VoiceInput.configJSON(config, { timeout, profile })
            : '{}';
          let engine = '';
          try { engine = String((JSON.parse(voiceJSON) || {}).engine || '').trim(); } catch (e) { /* ignore */ }
          return { item, voiceJSON, isLocal: engine === 'whisper-local' };
        });

        const total = jobs.length;
        if (progressEl) {
          progressEl.max = total;
          progressEl.value = 0;
        }

        const hasLocal = jobs.some(j => j.isLocal);
        const concurrency = hasLocal ? 1 : Math.min(4, total);
        const successResults = [];
        const failedItems = [];
        const started = new Array(total).fill(false);
        let completed = 0;
        let nextJobIdx = 0;

        const updateProgressUi = (currentItem) => {
          if (progressEl) progressEl.value = completed;
          const shownIdx = Math.min(completed + 1, total);
          const item = currentItem || (jobs[Math.min(completed, total - 1)] && jobs[Math.min(completed, total - 1)].item) || { timestamp: '', sizeStr: '' };
          const key = failedItems.length > 0 ? 'voiceRecoveryProgressWithFailed' : 'voiceRecoveryProgress';
          textEl.textContent = t(key, {
            done: String(shownIdx),
            total: String(total),
            timestamp: item.timestamp || '',
            size: item.sizeStr || '',
            failed: String(failedItems.length)
          });
        };

        updateProgressUi(jobs[0].item);

        async function runRecoveryWorker() {
          while (nextJobIdx < jobs.length) {
            if (cancelRequested) break;
            const idx = nextJobIdx++;
            started[idx] = true;
            const { item, voiceJSON } = jobs[idx];
            updateProgressUi(item);
            const headingLine = `## ${t('voiceRecoveryHeading', { timestamp: item.timestamp, size: item.sizeStr })}`;
            try {
              let text = '';
              if (window.backend.transcribeVoiceCache) {
                text = await window.backend.transcribeVoiceCache(item.path, voiceJSON);
              }
              if (text && text.trim()) {
                successResults.push({ idx, content: `${headingLine}\n\n${text.trim()}` });
              } else {
                successResults.push({ idx, content: `${headingLine}\n\n> ${t('voiceRecoveryEmpty')}` });
              }
            } catch (err) {
              failedItems.push(item);
            }
            completed++;
            if (progressEl) progressEl.value = completed;
            if (!cancelRequested && completed < total) {
              updateProgressUi(jobs[Math.min(nextJobIdx, total - 1)].item);
            }
          }
        }

        await Promise.all(Array.from({ length: concurrency }, () => runRecoveryWorker()));
        running = false;

        // Unstarted items (when canceled) stay on disk alongside failed items for retry.
        const remainingItems = failedItems.slice();
        for (let i = 0; i < jobs.length; i++) {
          if (!started[i]) remainingItems.push(jobs[i].item);
        }

        if (successResults.length > 0) {
          successResults.sort((a, b) => a.idx - b.idx);
          const nowStr = new Date().toISOString().slice(0, 10);
          const tabTitle = `${t('voiceRecoveryTabPrefix')}${nowStr}.md`;
          const body = successResults.map(r => r.content).join('\n\n---\n\n') + '\n';
          const tab = createTab(tabTitle, body);
          tab.isAutoTitle = false;
          tab.isDirty = true;
          armAutoSave(tab);
          renderTabs();
        }

        if (remainingItems.length > 0) {
          activeItems = remainingItems;
          if (progressEl) progressEl.value = completed;
          textEl.textContent = cancelRequested
            ? t('voiceRecoveryCanceled', { done: String(successResults.length), remaining: String(remainingItems.length) })
            : t('voiceRecoveryPartialFailed', { done: String(successResults.length), failed: String(remainingItems.length) });
          setBarMode('failed');
          bar.classList.remove('hidden');
        } else {
          showMessage(
            successResults.length > 0
              ? t('voiceRecoveryRestored', { count: String(successResults.length) })
              : t('voiceRecoveryEmpty'),
            3500
          );
          hideBar();
        }
      };

      btnTranscribe.onclick = () => runBatch(activeItems);
      if (btnRetry) btnRetry.onclick = () => runBatch(activeItems);
    } catch (e) {
      console.warn('checkPendingVoiceCaches failed:', e);
    }
  }
  function isNewerVersion(latest, current) {
    const p1 = latest.split('.').map(n => parseInt(n, 10) || 0);
    const p2 = current.split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
      const v1 = p1[i] || 0;
      const v2 = p2[i] || 0;
      if (v1 > v2) return true;
      if (v1 < v2) return false;
    }
    return false;
  }


  // end voice banner
  // @syki-feature-body-end
      Object.defineProperty(SykiApp, 'voiceModulesInitialized', { get() { return voiceModulesInitialized; }, set(v) { voiceModulesInitialized = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'pendingEarlyVoiceAfterDefer', { get() { return pendingEarlyVoiceAfterDefer; }, set(v) { pendingEarlyVoiceAfterDefer = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'voiceBannerA11y', { get() { return voiceBannerA11y; }, set(v) { voiceBannerA11y = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'voiceRecoveryBarA11y', { get() { return voiceRecoveryBarA11y; }, set(v) { voiceRecoveryBarA11y = v; }, enumerable: true, configurable: true });
      SykiApp.ensureVoiceModules = ensureVoiceModules;
      SykiApp.triggerVoiceToggle = triggerVoiceToggle;
      SykiApp.ensureVoiceBannerWired = ensureVoiceBannerWired;
      SykiApp.renderVoiceBanner = renderVoiceBanner;
      SykiApp.showVoiceBanner = showVoiceBanner;
      SykiApp.hideVoiceBanner = hideVoiceBanner;
      SykiApp.checkPendingVoiceCaches = checkPendingVoiceCaches;
      SykiApp.isNewerVersion = isNewerVersion;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
