// Deferred LLM Ask/Command bars.
(function (global) {
  'use strict';

  function initDeferredLlmBars(H) {
    const S = H.state;
    const {
      LLM_REQUEST_TIMEOUT_MS, btnAgentSide, editorEl, statLlmIndicator, statLlmText, tabUndoHistory, TEXT_PROVIDER_PRESETS, t, assetExtForMime, genReqId, reopenCliFilterAfterError, loadScript, ensureFeature, ensureModalHydrated, syncTabContent, insertTextWithUndo, flashGhostDiff, uniqueAnchorLabel, holdsWaitingAnchor, applyAnchorReplacement, getFormattedDateTime, createTab, selectTab, getTab, getActiveEditor, getActiveTab, getActivePaneTarget, renderTabs, updateLineNumbers, updateStatusBar, openPreviewToSide, closeSecondaryPane, ensureAgentController, openAgentPane, updateSecondaryPane, updateSecondaryLineNumbers, unwrapFencedHtmlDocument, renderPreview, renderSecondaryPreview, clearGhostText, getTabText, convertBlobToBase64, armAutoSave, refreshStatusAI, setPredictStatus, showMessage, goErr, onEditorInput, dockPanelBar, editorForTab, isImeComposingKey, generateImageFromMermaid, closeFindBar, mirrorEditorText, copyTextToClipboard, ensureSearchWorkbench, checkDiagramModelInstalled, refreshLiteLocalUi, syncInlineDiagramToggleUi, syncInlinePromptDiagramState, bindInlineDiagramListeners, refreshDiagramLocalUi, openSettings, syncPiiMaskSettingsUi, savePersistentConfig, getTabIdForEditor, getNoteDir, queryDecisionModel, isLlmConfigured, isCloudEndpoint, getActivePiiMaskConfig, customConfirm
    } = H;

  function finishLlmTask(reqId, info, status, errorText) {
    if (!info || !(info.isTask || info.listed)) return;
    if (status === 'completed' && Array.isArray(info.injectedNerves) && info.injectedNerves.length > 0) recordNerveFired(info.injectedNerves);
    if (window.TaskManager && window.TaskManager.updateTask) {
      window.TaskManager.updateTask(reqId, { status: status, error: errorText || undefined });
    }
    if (typeof info.onFinish === 'function') {
      try {
        info.onFinish(status);
      } catch (e) { console.warn('LLM task onFinish failed:', e); }
    }
  }

  function llmTaskReplacement(info, cleanedResult, errorText, cfg) {
    if (errorText && info.restoreOnError) return info.cancelReplacement || '';
    const message = errorText ? plainLlmError(errorText, cfg) : '';
    const fallback = errorText ? `[${t('llmError')}${message}]` : cleanedResult;
    const wrap = errorText ? info.wrapError : info.wrapResult;
    if (typeof wrap !== 'function') return fallback;
    try {
      const wrapped = wrap(errorText ? message : cleanedResult);
      return typeof wrapped === 'string' ? wrapped : fallback;
    } catch (e) { return fallback; }
  }

  async function extractLayer2PiiSpansAsync(raw, enabledCategories) {
    if (!raw || !window.PiiMasker || !window.PiiMasker.needsLayer2Model(enabledCategories)) {
      return { spans: [], error: null, ran: false };
    }
    try {
      if (typeof window.sykiPiiExtractor === 'function') {
        const res = await window.sykiPiiExtractor(raw, enabledCategories);
        return { spans: Array.isArray(res) ? res : [], error: null, ran: true };
      }
      if (window.backend && typeof window.backend.extractPiiSpans === 'function') {
        const res = await window.backend.extractPiiSpans(raw);
        if (typeof res === 'string') {
          const parsed = JSON.parse(res);
          return { spans: Array.isArray(parsed) ? parsed : [], error: null, ran: true };
        }
        return { spans: Array.isArray(res) ? res : [], error: null, ran: true };
      }
      return { spans: [], error: null, ran: false };
    } catch (e) {
      const errMsg = e && e.message ? e.message : String(e || 'Layer 2 PII extraction failed');
      console.warn('Layer 2 PII extraction failed (Fail-Closed):', errMsg);
      return { spans: [], error: errMsg, errorObj: e, ran: true };
    }
  }

  function computePayloadFnv1a64(text) {
    const str = String(text == null ? '' : text);
    if (window.EditLedger && typeof window.EditLedger.fnv1a64 === 'function') return window.EditLedger.fnv1a64(str);
    let h = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < str.length; i++) {
      h ^= BigInt(str.charCodeAt(i));
      h = (h * prime) & mask;
    }
    return h.toString(16).padStart(16, '0');
  }

  function formatPiiDestinationLabel(llmCfg) {
    const cfg = llmCfg || (S.config && S.config.text) || {};
    const model = String(cfg.model || 'unknown').trim() || 'unknown';
    let base = String(cfg.baseUrl || '').trim();
    if (!base) {
      const provider = String(cfg.provider || '').trim().toLowerCase();
      if (provider === 'anthropic') {
        base = 'https://api.anthropic.com/v1';
      } else if (provider === 'gemini') {
        base = 'https://generativelanguage.googleapis.com/v1beta/openai';
      } else if (provider === 'ollama') {
        base = 'http://127.0.0.1:11434';
      } else if (provider !== 'syki-lite' && provider !== 'syki-diagram' && provider !== 'syki-ghost' && provider !== 'syki-decision') {
        base = 'https://api.openai.com/v1';
      }
    }
    let host = base;
    try { if (base) host = new URL(base).host; } catch {}
    const prefix = typeof t === 'function' ? t('piiConfirmDestLabel') : '送信先モデル:';
    return host ? `${prefix} ${model} (${host})` : `${prefix} ${model}`;
  }

  async function showPiiConfirmModalAsync(res, llmCfg) {
    await Promise.all([
      ensureModalHydrated('pii-confirm-modal', 'partials/pii-confirm-modal.html'),
      ensureFeature('ai')
    ]);
    const modal = document.getElementById('pii-confirm-modal');
    const destEl = document.getElementById('pii-confirm-destination');
    const summaryEl = document.getElementById('pii-confirm-summary');
    const listEl = document.getElementById('pii-confirm-list');
    const previewEl = document.getElementById('pii-confirm-preview');
    const previewControlsEl = document.getElementById('pii-confirm-preview-controls');
    const previewMetaEl = document.getElementById('pii-confirm-preview-meta');
    const previewToggleBtn = document.getElementById('btn-pii-confirm-preview-toggle');
    const btnSend = document.getElementById('btn-pii-confirm-send');
    const btnCancel = document.getElementById('btn-pii-confirm-cancel');
    const rememberEl = document.getElementById('pii-confirm-remember');
    const rememberLabelEl = document.getElementById('pii-confirm-remember-label');
    const rememberNoteEl = document.getElementById('pii-confirm-remember-note');
    if (!modal || !summaryEl || !listEl || !previewEl || !btnSend || !btnCancel) return Promise.resolve(null);
    if (rememberEl) {
      rememberEl.checked = false;
      rememberEl.disabled = false;
      if (typeof rememberEl.removeAttribute === 'function') rememberEl.removeAttribute('aria-describedby');
    }
    if (rememberLabelEl && rememberLabelEl.classList) rememberLabelEl.classList.remove('is-disabled');
    if (rememberNoteEl && rememberNoteEl.classList) rememberNoteEl.classList.add('hidden');
    if (destEl) destEl.textContent = formatPiiDestinationLabel(llmCfg);
    const mappings = Array.isArray(res && res.mappings) ? res.mappings : [];
    const checkboxes = [];
    listEl.innerHTML = '';
    const computeSelection = () => {
      const activeMappings = [];
      const uncheckedMappings = [];
      let maskedHits = 0;
      for (let i = 0; i < mappings.length; i++) {
        const m = mappings[i];
        const cb = checkboxes[i];
        if (!cb || cb.checked) {
          activeMappings.push(m);
          maskedHits += (m.count || 1);
        } else uncheckedMappings.push(m);
      }
      const nextText = (uncheckedMappings.length > 0 && window.PiiMasker)
        ? window.PiiMasker.unmaskText(res.maskedText, uncheckedMappings)
        : String(res.maskedText || '');
      return { activeMappings, maskedHits, nextText, uncheckedCount: uncheckedMappings.length };
    };
    const PREVIEW_TRUNCATE_LIMIT = 1000;
    let previewExpanded = false;
    let lastPreviewHash = '';
    const refreshPreview = () => {
      const sel = computeSelection();
      lastPreviewHash = computePayloadFnv1a64(sel.nextText);
      summaryEl.textContent = t('piiConfirmSummary', { masked: sel.maskedHits, total: res.hitCount });
      const totalLen = sel.nextText.length;
      const isTruncatable = totalLen > PREVIEW_TRUNCATE_LIMIT;
      if (!isTruncatable) previewExpanded = false;
      previewEl.textContent = (isTruncatable && !previewExpanded)
        ? sel.nextText.slice(0, PREVIEW_TRUNCATE_LIMIT) + '\n...'
        : sel.nextText;
      if (previewEl.style) previewEl.style.maxHeight = (isTruncatable && previewExpanded) ? '320px' : '160px';
      if (previewControlsEl) previewControlsEl.classList.toggle('hidden', !isTruncatable);
      if (previewMetaEl && isTruncatable) {
        previewMetaEl.textContent = previewExpanded
          ? t('piiConfirmPreviewFullMeta', { total: totalLen })
          : t('piiConfirmPreviewTruncatedMeta', { shown: PREVIEW_TRUNCATE_LIMIT, total: totalLen });
      }
      if (previewToggleBtn) {
        previewToggleBtn.setAttribute('aria-expanded', previewExpanded ? 'true' : 'false');
        previewToggleBtn.textContent = t(previewExpanded ? 'piiConfirmShowExcerpt' : 'piiConfirmShowFull');
      }
      const hasUnchecked = sel.uncheckedCount > 0;
      if (rememberEl) {
        if (hasUnchecked) rememberEl.checked = false;
        rememberEl.disabled = hasUnchecked;
        if (rememberNoteEl) {
          if (hasUnchecked) {
            if (typeof rememberEl.setAttribute === 'function') rememberEl.setAttribute('aria-describedby', 'pii-confirm-remember-note');
          } else if (typeof rememberEl.removeAttribute === 'function') {
            rememberEl.removeAttribute('aria-describedby');
          }
        }
      }
      if (rememberLabelEl && rememberLabelEl.classList) rememberLabelEl.classList.toggle('is-disabled', hasUnchecked);
      if (rememberNoteEl && rememberNoteEl.classList) rememberNoteEl.classList.toggle('hidden', !hasUnchecked);
    };
    const onTogglePreview = () => {
      previewExpanded = !previewExpanded;
      refreshPreview();
    };
    if (previewToggleBtn) previewToggleBtn.addEventListener('click', onTogglePreview);
    mappings.forEach((m, idx) => {
      const row = document.createElement('label');
      row.style.cssText = 'display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 3px 4px; border-bottom: 1px solid var(--border-color); cursor: pointer; margin: 0;';
      const leftWrap = document.createElement('span');
      leftWrap.style.cssText = 'display: flex; align-items: center; gap: 6px; font-weight: 600; flex-shrink: 0;';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.dataset.piiIndex = String(idx);
      cb.style.cssText = 'width: auto; margin: 0;';
      cb.addEventListener('change', refreshPreview);
      checkboxes.push(cb);
      const tokSpan = document.createElement('span');
      const countLabel = t(m.count === 1 ? 'piiConfirmItemOne' : 'piiConfirmItemMany', { count: m.count });
      tokSpan.textContent = `${m.token} (${countLabel})`;
      leftWrap.appendChild(cb);
      leftWrap.appendChild(tokSpan);
      const right = document.createElement('span');
      right.style.cssText = 'opacity: 0.85; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
      right.textContent = `← ${m.original}`;
      row.appendChild(leftWrap);
      row.appendChild(right);
      listEl.appendChild(row);
    });
    const irreversibleCount = res.hitCount - mappings.reduce((acc, m) => acc + (m.count || 0), 0);
    if (irreversibleCount > 0) {
      const row = document.createElement('div');
      row.style.cssText = 'padding: 3px 4px; opacity: 0.85;';
      row.textContent = t('piiConfirmIrreversible', { count: irreversibleCount });
      listEl.appendChild(row);
    }
    refreshPreview();
    modal.classList.remove('hidden');
    btnSend.focus();
    return new Promise((resolve) => {
      const cleanup = (accepted) => {
        modal.classList.add('hidden');
        btnSend.removeEventListener('click', onSend);
        btnCancel.removeEventListener('click', onCancel);
        if (previewToggleBtn) previewToggleBtn.removeEventListener('click', onTogglePreview);
        document.removeEventListener('keydown', onKey);
        if (!accepted) {
          resolve({ accepted: false });
          return;
        }
        const sel = computeSelection();
        if (rememberEl && rememberEl.checked && !rememberEl.disabled && sel.uncheckedCount === 0 && window.PiiMasker && typeof window.localStorage !== 'undefined') {
          const current = window.PiiMasker.loadMaskSettings(window.localStorage);
          window.PiiMasker.saveMaskSettings(window.localStorage, {
            enabled: current.enabled,
            confirmMode: 'auto',
            groups: current.groups
          });
          setPredictStatus('ok');
          syncPiiMaskSettingsUi();
        }
        const sendHash = computePayloadFnv1a64(sel.nextText);
        resolve({
          accepted: true,
          maskedText: sel.nextText,
          mappings: sel.activeMappings,
          previewHash: lastPreviewHash,
          sendHash
        });
      };
      const onSend = () => cleanup(true);
      const onCancel = () => cleanup(false);
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cleanup(false);
        }
      };
      btnSend.addEventListener('click', onSend);
      btnCancel.addEventListener('click', onCancel);
      document.addEventListener('keydown', onKey);
    });
  }

  function formatStructuredBackendError(err) {
    const lang = (S.config && S.config.general && S.config.general.language) || 'en';
    if (window.GoText && typeof window.GoText.formatError === 'function') return window.GoText.formatError(err, lang, t);
    const msg = err && typeof err === 'object' ? String(err.message || err) : String(err == null ? '' : err);
    return { message: msg || t('errCodeUnknown'), code: (err && err.code) || '', detail: '' };
  }

  function buildPiiCategorySummary(mappings, hitCount, mode) {
    const categories = Object.create(null);
    let mappedTotal = 0;
    const list = Array.isArray(mappings) ? mappings : [];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m) continue;
      const cat = String(m.category || 'entity').trim().toLowerCase() || 'entity';
      const c = typeof m.count === 'number' && m.count > 0 ? m.count : 1;
      categories[cat] = (categories[cat] || 0) + c;
      mappedTotal += c;
    }
    const rawTotal = typeof hitCount === 'number' && hitCount > 0 ? hitCount : mappedTotal;
    const irreversibleCount = Math.max(0, rawTotal - mappedTotal);
    if (irreversibleCount > 0) categories.key = (categories.key || 0) + irreversibleCount;
    const total = mappedTotal + irreversibleCount;
    return {
      total,
      categories,
      mode: mode === 'auto' ? 'auto' : 'ask'
    };
  }

  function formatPiiCategoryCountLabel(cat, count) {
    const lang = (S.config && S.config.general && S.config.general.language) || 'en';
    const baseLabel = (window.PiiMasker && typeof window.PiiMasker.getCategoryLabel === 'function')
      ? window.PiiMasker.getCategoryLabel(cat, t)
      : String(cat || 'entity');
    if (lang === 'ja') {
      return `${baseLabel} ${count}`;
    }
    if (count === 1) {
      return `${count} ${baseLabel}`;
    }
    let plural = baseLabel;
    if (baseLabel === 'Person') plural = 'People';
    else if (baseLabel === 'Address') plural = 'Addresses';
    else if (baseLabel === 'Sensitive') plural = 'Sensitive items';
    else if (!baseLabel.endsWith('s')) plural = baseLabel + 's';
    return `${count} ${plural}`;
  }

  function formatPiiCategoryBreakdown(categories) {
    if (!categories || typeof categories !== 'object') return '';
    const lang = (S.config && S.config.general && S.config.general.language) || 'en';
    const sep = lang === 'ja' ? '、' : ', ';
    const parts = [];
    const keys = Object.keys(categories);
    for (let i = 0; i < keys.length; i++) {
      const cat = keys[i];
      const count = Number(categories[cat]) || 0;
      if (count > 0) parts.push(formatPiiCategoryCountLabel(cat, count));
    }
    return parts.join(sep);
  }

  function switchPiiConfirmModeToAsk() {
    if (!window.PiiMasker || typeof window.localStorage === 'undefined') return;
    const current = window.PiiMasker.loadMaskSettings(window.localStorage);
    window.PiiMasker.saveMaskSettings(window.localStorage, {
      enabled: current.enabled,
      confirmMode: 'ask',
      groups: current.groups
    });
    if (typeof syncPiiMaskSettingsUi === 'function') syncPiiMaskSettingsUi();
    if (typeof showMessage === 'function') showMessage(t('piiSwitchedToAskNotice'), 3500);
  }

  function formatPiiUnmaskWarning(report, mappings) {
    const missing = Array.isArray(report && report.missingTokens) ? report.missingTokens : [];
    const corrupted = Array.isArray(report && report.corruptedTokens) ? report.corruptedTokens : [];
    if (missing.length === 0 && corrupted.length === 0) return '';
    const tokenToCat = Object.create(null);
    if (Array.isArray(mappings)) {
      for (let i = 0; i < mappings.length; i++) {
        const m = mappings[i];
        if (m && m.token && m.category) tokenToCat[m.token] = m.category;
      }
    }
    const inferCat = (tok) => {
      if (Object.prototype.hasOwnProperty.call(tokenToCat, tok)) return tokenToCat[tok];
      if (window.PiiMasker && typeof window.PiiMasker.inferCategoryFromToken === 'function') return window.PiiMasker.inferCategoryFromToken(tok);
      return 'entity';
    };
    const seenCats = new Set();
    const labels = [];
    const addToken = (tok) => {
      const cat = inferCat(tok);
      if (seenCats.has(cat)) return;
      seenCats.add(cat);
      const label = (window.PiiMasker && typeof window.PiiMasker.getCategoryLabel === 'function')
        ? window.PiiMasker.getCategoryLabel(cat, t)
        : cat;
      labels.push(label);
    };
    missing.forEach(addToken);
    corrupted.forEach(addToken);
    const lang = (S.config && S.config.general && S.config.general.language) || 'en';
    const categories = labels.join(lang === 'ja' ? '、' : ', ');
    if (missing.length > 0 && corrupted.length > 0) {
      return t('piiUnmaskMixedWarning', { categories });
    }
    if (corrupted.length > 0) {
      return t('piiUnmaskCorruptedWarning', { categories });
    }
    return t('piiUnmaskMissingWarning', { categories });
  }

  function showPiiFailClosedNotice(err, opts) {
    const formatted = formatStructuredBackendError(err);
    const noticeMsg = t('piiFailClosedNotice', { reason: formatted.message });
    if (!(opts && opts.suppressToast) && typeof showMessage === 'function') {
      showMessage(noticeMsg, 9000, {
        important: true,
        action: {
          label: t('piiOpenAiModelsBtn'),
          onClick: () => {
            if (typeof openSettings === 'function') openSettings('model', { scrollTo: 'pii-filter-status' });
          }
        }
      });
    }
    return { reason: formatted.message, code: formatted.code, detail: formatted.detail, noticeMsg };
  }

  async function preparePromptWithPiiMaskAsync(promptPayload, llmCfg, opts) {
    const raw = String(promptPayload == null ? '' : promptPayload);
    if (!raw || !isCloudEndpoint(llmCfg)) {
      return { prompt: raw, mappings: null, cancelled: false, piiSummary: null };
    }
    const buildPiiFailClosedResult = (err) => {
      const suppressToast = Boolean(opts && opts.suppressFailClosedToast);
      const notice = showPiiFailClosedNotice(err, { suppressToast });
      return {
        prompt: raw,
        mappings: null,
        cancelled: true,
        failClosed: true,
        alreadyNotified: !suppressToast,
        error: notice.reason,
        errorCode: notice.code,
        detail: notice.detail,
        noticeMsg: notice.noticeMsg
      };
    };
    if (!window.PiiMasker) {
      let loadErr = null;
      if (typeof loadScript === 'function') {
        try {
          await loadScript('js/pii_masker.js?v=1.0.0');
        } catch (err) { loadErr = err; }
      }
      if (loadErr || !window.PiiMasker) {
        const failErr = {
          code: 'PII_INFERENCE_FAILED',
          message: loadErr ? 'Failed to load PII masker module' : 'PII masker module unavailable'
        };
        return buildPiiFailClosedResult(failErr);
      }
    }
    const { settings, enabledCategories } = getActivePiiMaskConfig();
    if (settings && settings.enabled === false) {
      return { prompt: raw, mappings: null, cancelled: false, piiSummary: null };
    }
    const l2 = await extractLayer2PiiSpansAsync(raw, enabledCategories);
    if (l2 && l2.error) return buildPiiFailClosedResult(l2.errorObj || l2.error);
    const externalSpans = l2 && Array.isArray(l2.spans) ? l2.spans : [];
    const customEntries = typeof window.localStorage !== 'undefined'
      ? window.PiiMasker.loadDictionary(window.localStorage)
      : [];
    const secretPlaceholder = typeof t === 'function' ? t('piiSecretRemovedToken') : '[Secret removed]';
    const res = window.PiiMasker.maskText(raw, {
      customEntries,
      enabledCategories,
      externalSpans,
      secretPlaceholder
    });
    if (!res || !res.hitCount) {
      if (l2 && l2.ran && !(opts && opts.nonInteractive) && typeof showMessage === 'function') showMessage(t('piiCheckZeroHits'), 2200);
      return { prompt: raw, mappings: null, cancelled: false, piiSummary: null };
    }
    const hashMismatch = (notify) => {
      const alreadyNotified = Boolean(notify && typeof showMessage === 'function');
      if (alreadyNotified) showMessage(t('piiHashMismatch'), 5000, { important: true });
      return { prompt: raw, mappings: null, cancelled: true, alreadyNotified, error: 'PII payload hash mismatch' };
    };
    const previewHash = computePayloadFnv1a64(res.maskedText);
    if (settings && settings.confirmMode === 'auto') {
      const verifiedAutoHash = computePayloadFnv1a64(res.maskedText);
      if (!previewHash || verifiedAutoHash !== previewHash) return hashMismatch(!(opts && opts.nonInteractive));
      const mappings = Array.isArray(res.mappings) ? res.mappings : [];
      const piiSummary = buildPiiCategorySummary(mappings, res.hitCount, 'auto');
      if (!(opts && opts.nonInteractive) && typeof showMessage === 'function') {
        const details = formatPiiCategoryBreakdown(piiSummary.categories);
        const toastMsg = details
          ? t(piiSummary.total === 1 ? 'piiAutoMaskedSummaryOne' : 'piiAutoMaskedSummaryMany', { count: String(piiSummary.total), details })
          : t('piiAutoMaskedToast', { count: String(res.hitCount) });
        showMessage(toastMsg, 7000, {
          actions: [
            {
              label: t('piiSwitchToAskBtn'),
              onClick: () => { switchPiiConfirmModeToAsk(); }
            },
            {
              label: t('piiOpenActivityLogBtn'),
              secondary: true,
              onClick: () => {
                if (typeof openAiActivityLogModal === 'function') openAiActivityLogModal();
              }
            }
          ]
        });
      }
      return {
        prompt: res.maskedText,
        mappings,
        cancelled: false,
        piiSummary
      };
    }
    if (opts && opts.nonInteractive) {
      return {
        prompt: raw,
        mappings: null,
        cancelled: true,
        requiresInteractiveConfirm: true,
        piiSummary: null
      };
    }
    const modalResult = await showPiiConfirmModalAsync(res, llmCfg);
    if (modalResult === null) {
      const mappings = Array.isArray(res.mappings) ? res.mappings : [];
      const formatPiiCount = (n) => t(n === 1 ? 'piiConfirmItemOne' : 'piiConfirmItemMany', { count: n });
      const previewLines = mappings.slice(0, 8).map((m) => `- ${m.token} ← ${m.original} (${formatPiiCount(m.count)})`);
      const destLine = formatPiiDestinationLabel(llmCfg);
      const msg = t('piiConfirmModalFallbackPrompt', { dest: destLine, count: res.hitCount, preview: previewLines.join('\n') });
      if (typeof window.confirm === 'function' && !window.confirm(msg)) {
        return { prompt: raw, mappings: null, cancelled: true };
      }
      if (computePayloadFnv1a64(res.maskedText) !== previewHash) return hashMismatch(true);
      const piiSummary = buildPiiCategorySummary(mappings, res.hitCount, 'ask');
      return { prompt: res.maskedText, mappings, cancelled: false, piiSummary };
    }
    if (!modalResult.accepted) {
      return { prompt: raw, mappings: null, cancelled: true };
    }
    const verifiedSendHash = computePayloadFnv1a64(modalResult.maskedText);
    if (!modalResult.previewHash || modalResult.previewHash !== modalResult.sendHash || modalResult.previewHash !== verifiedSendHash) {
      return hashMismatch(true);
    }
    const irreversibleCount = Math.max(0, res.hitCount - (Array.isArray(res.mappings) ? res.mappings.reduce((acc, m) => acc + (m.count || 0), 0) : 0));
    const activeMappedCount = Array.isArray(modalResult.mappings) ? modalResult.mappings.reduce((acc, m) => acc + (m.count || 1), 0) : 0;
    const piiSummary = buildPiiCategorySummary(modalResult.mappings, activeMappedCount + irreversibleCount, 'ask');
    return { prompt: modalResult.maskedText, mappings: modalResult.mappings, cancelled: false, piiSummary };
  }

  let localAiCapsCache = null;
  let localAiCapsFetchedAt = 0;
  const LOCAL_AI_CAPS_TTL_MS = 30000;

  function invalidateLocalAiCapabilitiesCache() {
    localAiCapsCache = null;
    localAiCapsFetchedAt = 0;
  }

  async function getLocalAiCapabilitiesAsync(forceRefresh) {
    const now = Date.now();
    if (!forceRefresh && localAiCapsCache && (now - localAiCapsFetchedAt) < LOCAL_AI_CAPS_TTL_MS) return localAiCapsCache;
    const probe = async (fn, check) => {
      if (typeof fn !== 'function') return false;
      try {
        const st = await fn();
        return Boolean(st && check(st));
      } catch (_) { return false; }
    };
    const b = window.backend || {};
    const probeLite = async () => {
      if (typeof b.getLiteStatus !== 'function') return { liteInstalled: false, smallInstalled: false };
      try {
        const st = await b.getLiteStatus();
        if (!st) return { liteInstalled: false, smallInstalled: false };
        const liteInstalled = Boolean(st.installed);
        const smallInstalled = Boolean(st.installed && st.smallInstalled);
        return { liteInstalled, smallInstalled };
      } catch (_) { return { liteInstalled: false, smallInstalled: false }; }
    };
    const [decisionInstalled, liteStatus, filterInstalled] = await Promise.all([
      probe(b.getDecisionStatus, (st) => st.installed),
      probeLite(),
      probe(b.getPiiModelStatus, (st) => st.installed || st.ready || st.available)
    ]);
    localAiCapsCache = {
      decisionInstalled,
      liteInstalled: liteStatus.liteInstalled,
      smallInstalled: liteStatus.smallInstalled,
      filterInstalled
    };
    localAiCapsFetchedAt = now;
    return localAiCapsCache;
  }

  async function resolveRoutedTextModelAsync({ inputText, instruction, opKind, promptPayload, baseCfgOverride }) {
    const rawPrompt = String(promptPayload || '');
    const baseTextCfg = (S.config && S.config.text) || {};
    if (!window.ModelRouter) {
      return {
        tier: 'standard',
        piiMode: isCloudEndpoint(baseTextCfg) ? 'layer2_filter' : 'skip_local',
        cfg: Object.assign({}, baseTextCfg, baseCfgOverride || {}),
        prompt: rawPrompt
      };
    }
    const capabilities = await getLocalAiCapabilitiesAsync(false);
    const isCloud = isCloudEndpoint(baseCfgOverride ? Object.assign({}, baseTextCfg, baseCfgOverride) : baseTextCfg);
    const plan = typeof window.ModelRouter.resolveRoutePlanAsync === 'function'
      ? await window.ModelRouter.resolveRoutePlanAsync({
          inputText: String(inputText || ''),
          instruction: String(instruction || ''),
          opKind: String(opKind || 'ask'),
          config: S.config,
          capabilities,
          isCloud,
          decisionFn: async (req) => {
            const summary = [
              req && req.opKind ? `op=${req.opKind}` : '',
              req && req.instruction ? `instruction=${String(req.instruction).slice(0, 300)}` : '',
              req && req.inputText ? `input(${req.inputLen || 0} chars)=${String(req.inputText).slice(0, 300)}` : ''
            ].filter(Boolean).join('\n');
            const localDecisionCfg = (capabilities && capabilities.decisionInstalled)
              ? {
                  enabled: true,
                  provider: 'syki-decision',
                  baseUrl: 'syki-decision://local',
                  model: 'syki-decision-v2',
                  apiKey: ''
                }
              : null;
            return await queryDecisionModel({
              input: summary,
              choices: req.choices,
              fallback: req.fallback || 'standard',
              prompt: 'Choose the best execution target and PII protection level for the request.',
              timeoutMs: 6000,
              actionConfig: localDecisionCfg
            });
          }
        })
      : Object.assign({ useLocalLite: false, piiMode: isCloud ? 'layer2_filter' : 'skip_local' },
          await window.ModelRouter.selectTextTierAsync({
            inputText: String(inputText || ''),
            instruction: String(instruction || ''),
            opKind: String(opKind || 'ask'),
            config: S.config
          }));
    let resolvedCfg = plan.useLocalSmall && typeof window.ModelRouter.resolveLocalSmallConfig === 'function'
      ? window.ModelRouter.resolveLocalSmallConfig(S.config)
      : plan.useLocalLite && typeof window.ModelRouter.resolveLocalLiteConfig === 'function'
        ? window.ModelRouter.resolveLocalLiteConfig(S.config)
        : window.ModelRouter.resolveTextModelConfig(S.config, plan.tier);
    if (baseCfgOverride && typeof baseCfgOverride === 'object' && !plan.useLocalLite && !plan.useLocalSmall) {
      resolvedCfg = Object.assign({}, resolvedCfg, baseCfgOverride);
    }
    const isJa = /[一-龠ぁ-んァ-ヶ]/.test(rawPrompt) || (S.config && S.config.general && S.config.general.language === 'ja');
    const soft = window.ModelRouter.applySoftOutputLimit(resolvedCfg, rawPrompt, isJa);
    const finalCfg = Object.assign({}, soft.cfg);
    Object.defineProperty(finalCfg, '_piiMode', {
      value: plan.piiMode || (isCloudEndpoint(finalCfg) ? 'layer2_filter' : 'skip_local'),
      enumerable: false,
      configurable: true
    });
    return {
      tier: plan.tier,
      target: plan.target || plan.tier,
      useLocalLite: Boolean(plan.useLocalLite),
      piiMode: finalCfg._piiMode,
      by: plan.by,
      cfg: finalCfg,
      prompt: soft.prompt
    };
  }

  function openAiSetupFromNotice() {
    if (typeof aiChoiceNeeded === 'function' && aiChoiceNeeded() && typeof openInlinePromptBar === 'function') {
      if (S.cliFilterBar && !S.cliFilterBar.classList.contains('hidden') && !isCliFilterRunning && !isAiCliGenerating && typeof closeCliFilterBar === 'function') {
        closeCliFilterBar();
      }
      openInlinePromptBar();
      return;
    }
    if (typeof openAiModelsSettings === 'function') {
      openAiModelsSettings('text');
    }
  }

  function showAiSetupRequiredToast() {
    showMessage(t('askLlmNotConfigured'), 6000, {
      important: true,
      action: {
        label: t('askSetupButton'),
        onClick: () => openAiSetupFromNotice()
      }
    });
  }

  async function ensureAiReadyAndConsented(opts) {
    const o = opts || {};
    const cfg = (o.modelCfg && typeof o.modelCfg === 'object') ? o.modelCfg : ((S.config && S.config.text) || {});
    if (typeof isLlmConfigured === 'function' && !isLlmConfigured(false, cfg)) {
      if (!o.silent) showAiSetupRequiredToast();
      return { ok: false, reason: 'unconfigured' };
    }
    if (!window.LlmError && typeof ensureFeature === 'function') {
      await ensureFeature('ai');
    }
    if (typeof needsCloudConsent === 'function' && needsCloudConsent(cfg)) {
      const dest = typeof askDestination === 'function' ? askDestination(cfg) : null;
      const allowed = typeof customConfirm === 'function'
        ? await customConfirm(t('askConsentText', { host: dest ? dest.host : '' }), { okLabel: t('askConsentAllow'), safeDefault: true })
        : false;
      if (!allowed) {
        if (typeof o.onConsentDeclined === 'function') o.onConsentDeclined();
        return { ok: false, reason: 'consent_declined' };
      }
      if (dest && dest.kind === 'cloud') {
        await rememberCloudConsent(dest.consentKey);
        if (typeof renderCloudConsentRow === 'function') renderCloudConsentRow();
      }
    }
    return { ok: true, reason: '' };
  }

  function dispatchProtectedQueryLLM(reqId, promptPayload, llmCfg) {
    const cfg = llmCfg || (S.config && S.config.text) || {};
    const preflightPromise = typeof ensureAiReadyAndConsented === 'function'
      ? ensureAiReadyAndConsented({ modelCfg: cfg })
      : Promise.resolve({ ok: true, reason: '' });
    preflightPromise.then((preflight) => {
      if (!preflight || !preflight.ok) {
        const reason = preflight && preflight.reason === 'unconfigured'
          ? t('askLlmNotConfigured')
          : t('piiSendCancelled');
        window.__onLLMResult(reqId, '', reason, { suppressToast: true });
        return;
      }
      return preparePromptWithPiiMaskAsync(promptPayload, cfg).then((piiRes) => {
        if (piiRes && piiRes.cancelled) {
          window.__onLLMResult(
            reqId,
            '',
            piiRes.failClosed ? (piiRes.error || t('errCodePiiInferenceFailed')) : t('piiSendCancelled'),
            { suppressToast: Boolean(piiRes.alreadyNotified) }
          );
          return;
        }
        const reqInfo = S.pendingLLMRequests.get(reqId);
        if (!reqInfo) return;
        if (piiRes && piiRes.mappings) reqInfo.piiMappings = piiRes.mappings;
        if (piiRes && piiRes.piiSummary) reqInfo.piiSummary = piiRes.piiSummary;
        const finalPrompt = piiRes ? piiRes.prompt : promptPayload;
        if (!(window.backend && typeof window.backend.queryLLMAsync === 'function')) {
          window.__onLLMResult(reqId, '', t('aiBackendUnavailable'));
          return;
        }
        Promise.resolve(window.backend.queryLLMAsync(reqId, finalPrompt, JSON.stringify(cfg))).catch((err) => {
          window.__onLLMResult(reqId, '', goErr(err || 'queryLLMAsync failed'));
        });
      }).catch((err) => {
        const notice = showPiiFailClosedNotice(err);
        window.__onLLMResult(reqId, '', notice.reason, { suppressToast: true });
      });
    }).catch((err) => {
      window.__onLLMResult(reqId, '', goErr(err || 'AI preflight failed'), { suppressToast: true });
    });
  }

  async function startLlmTask(opts) {
    const o = opts || {};
    if (!o.tabId || !getTab(o.tabId) || !o.anchorText || typeof o.prompt !== 'string') return null;
    let effectivePrompt = o.prompt;
    let piiMappings = Array.isArray(o.piiMappings) ? o.piiMappings : null;
    let piiSummary = o.piiSummary || null;
    if (o.piiMappings === undefined) {
      const masked = await preparePromptWithPiiMaskAsync(effectivePrompt, o.llmCfg || (S.config && S.config.text));
      if (masked.cancelled) {
        applyAnchorReplacement(o.tabId, o.anchorText, o.cancelReplacement || '', o.baseline, { transient: true });
        return null;
      }
      effectivePrompt = masked.prompt;
      piiMappings = masked.mappings;
      piiSummary = masked.piiSummary || null;
    }
    const reqId = genReqId('llm_');
    registerPendingLLMRequest(reqId, {
      tabId: o.tabId,
      anchorId: o.anchorText,
      prompt: effectivePrompt,
      piiMappings: piiMappings,
      piiSummary: piiSummary,
      originalText: typeof o.originalText === 'string' ? o.originalText : '',
      baseline: o.baseline,
      persistRestore: typeof o.persistRestore === 'string' ? o.persistRestore : undefined,
      isTask: true,
      isSykiDiagram: !!o.isSykiDiagram,
      diagramMeta: o.diagramMeta || null,
      llmCfg: o.llmCfg || null,
      injectedNerves: Array.isArray(o.injectedNerves) ? o.injectedNerves : [],
      nerveVersion: o.nerveVersion !== undefined ? o.nerveVersion : null,
      slot: o.slot ? String(o.slot) : '',
      wrapResult: o.wrapResult,
      wrapError: o.wrapError,
      cancelReplacement: typeof o.cancelReplacement === 'string' ? o.cancelReplacement : '',
      restoreOnError: !!o.restoreOnError,
      keepInteractiveToast: !!o.keepInteractiveToast,
      onResultApplied: typeof o.onResultApplied === 'function' ? o.onResultApplied : undefined,
      onFailure: o.onFailure,
      onFinish: o.onFinish
    });
    updateLLMIndicator();
    if (window.TaskManager && window.TaskManager.addTask) {
      window.TaskManager.addTask({
        id: reqId,
        type: 'llm',
        agent: 'LLM',
        instruction: String(o.label || o.prompt).replace(/\s+/g, ' ').trim().substring(0, 80),
        onCancel: () => cancelLlmTask(reqId)
      });
    }
    if (!o.isSykiDiagram && window.BuiltinAI && window.BuiltinAI.isPromptAPIAvailable()) {
      window.BuiltinAI.generateText(effectivePrompt).then((text) => {
        if (text !== null) window.__onLLMResult(reqId, text, ''); else dispatchLlmToBackend(reqId, effectivePrompt, o.llmCfg);
      });
    } else dispatchLlmToBackend(reqId, effectivePrompt, o.llmCfg);
    return reqId;
  }

  function buildLlmRequestConfig(prompt, baseCfg) {
    const cfg = Object.assign({}, baseCfg || {});
    const p = String(prompt || '');
    if (p.includes('公開API') && p.includes('{"steps":')) cfg.twoStageJson = true;
    return cfg;
  }

  function dispatchLlmToBackend(reqId, prompt, llmCfg) {
    if (window.backend && window.backend.queryLLMAsync) window.backend.queryLLMAsync(reqId, prompt, JSON.stringify(buildLlmRequestConfig(prompt, llmCfg || S.config.text))); else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `(LLM生成完了)\n> "${prompt}"\nについての回答です。`, '');
      }, 2500);
    }
  }

  function cancelPendingLlmRequest(reqId, guardProp, getReplacement, opts) {
    const info = S.pendingLLMRequests.get(reqId);
    if (!info || !info[guardProp]) return false;
    S.pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();
    if (typeof window !== 'undefined' && window && window.backend && typeof window.backend.cancelLLMRequest === 'function') {
      try {
        Promise.resolve(window.backend.cancelLLMRequest(reqId)).catch(() => {});
      } catch {}
    }
    const text = getTabText(info.tabId);
    if (text !== null && text.indexOf(info.anchorId) !== -1) {
      applyAnchorReplacement(info.tabId, info.anchorId, getReplacement(info), info.baseline, { transient: true });
    }
    finishLlmTask(reqId, info, 'canceled');
    if (!(opts && opts.silent)) showMessage(t('llmTaskCanceled'), 2500);
    return true;
  }

  function cancelLlmTask(reqId, opts) {
    return cancelPendingLlmRequest(reqId, 'isTask', (info) => info.cancelReplacement || '', opts);
  }

  function cancelRewriteRequest(reqId, opts) {
    return cancelPendingLlmRequest(reqId, 'isRewrite', (info) => info.originalText, opts);
  }

  function visionTargetLabel() {
    const cfg = S.config.vision || {};
    const base = String(cfg.baseUrl || '').trim().toLowerCase();
    const model = String(cfg.model || '').trim();
    if (base === '' || base.indexOf('googleapis.com') !== -1) return 'Gemini';
    return model || base.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '') || 'Gemini';
  }

  const NO_TEXT_ANSWER = 'NO_TEXT';
  const DEFAULT_VISION_PROMPT = 'Transcribe the content of this image (text, diagrams, tables, code, etc.) into structured, faithful Markdown format.';
  const NO_TEXT_RULE = 'If the image has no text, diagram, table or code worth transcribing (for example a photo of scenery or people), answer with exactly ' +
    NO_TEXT_ANSWER + ' and nothing else.';

  function visionPromptWithNoText(prompt) {
    return (String(prompt || '').trim() || DEFAULT_VISION_PROMPT) + '\n\n' + NO_TEXT_RULE;
  }

  function isNoTextAnswer(text) {
    const s = String(text || '').replace(/[`*"'\u300c\u300d\s]/g, '').replace(/[.\u3002!]+$/, '');
    return /^no[_-]?text$/i.test(s);
  }

  async function putImageInsteadOfText(reqId, info) {
    const img = info.noTextImage;
    const done = (status, error) => finishLlmTask(reqId, info, status, error);
    try {
      if (!(window.backend && typeof window.backend.saveAsset === 'function')) throw new Error(t('fanchorImportUnavailable'));
      const noteDir = await getNoteDir(getTab(info.tabId));
      const res = await window.backend.saveAsset(noteDir, assetExtForMime(img.mimeType), img.base64);
      const target = (res && (res.relPath || res.fileUrl)) || '';
      if (!target) throw new Error('no path');
      const safe = window.FileAnchor && window.FileAnchor.encodeLinkTarget ? window.FileAnchor.encodeLinkTarget(target) : target;
      const liveText = getTabText(info.tabId);
      const imgMd = `![image](${safe})`;
      const whole = info.persistedText || '';
      const useWhole = !!(whole && liveText !== null && liveText.indexOf(whole) !== -1 && whole.indexOf(info.anchorId) !== -1);
      const landOn = useWhole ? whole : info.anchorId;
      const replacement = useWhole ? whole.replace(info.anchorId, () => imgMd) : imgMd;
      applyAnchorReplacement(info.tabId, landOn, replacement, info.baseline, { originalText: '' });
      done('completed');
      showMessage(t('pasteImageNoText'), 4000);
    } catch (err) {
      const liveText = getTabText(info.tabId);
      const whole = info.persistedText || '';
      const landOn = whole && liveText !== null && liveText.indexOf(whole) !== -1 ? whole : info.anchorId;
      applyAnchorReplacement(info.tabId, landOn, '', info.baseline, { transient: true }); // the waiting text goes, the note is as it was
      done('failed', String((err && err.message) || err));
      showMessage(t('pasteImageSaveFailed', { error: String((err && err.message) || err) }), 5000, { important: true });
    }
  }

  function insertTransientLlmAnchor(editor, curTab, start, end, text) {
    editor.setSelectionRange(start, end);
    insertTextWithUndo(text, editor, { transient: true });
    curTab.content = editor.value;
    curTab.isDirty = true;
    renderTabs();
    if (editor === S.editorSecondary) updateSecondaryLineNumbers(); else updateLineNumbers();
    updateStatusBar();
  }

  async function triggerClipboardImageOCR(imageFileOrBlob, targetEditor) {
    const target = targetEditor
      ? { editor: targetEditor, tab: getTab(getTabIdForEditor(targetEditor)) }
      : getActivePaneTarget();
    const editor = target.editor;
    let imgData = null;
    if (imageFileOrBlob) imgData = await convertBlobToBase64(imageFileOrBlob); else imgData = await getClipboardImage();
    if (!imgData) {
      showMessage(t('noImageClipboard'), 3000);
      return;
    }
    const curTab = target.tab;
    if (!editor || !curTab) return;
    const reqId = genReqId('vision_');
    const anchorId = `[${uniqueAnchorLabel(curTab.id, t('ocrTranscribingAnchor', { target: visionTargetLabel() }))}]`;
    const insertPos = editor.selectionEnd;
    const insertion = `\n\n${anchorId}\n\n`;
    insertTransientLlmAnchor(editor, curTab, insertPos, insertPos, insertion);
    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      persistedText: insertion,
      persistRestore: '',
      noTextImage: { base64: imgData.base64, mimeType: imgData.mimeType },
      listed: true // in the task panel (finishLlmTask settles it), where it can be cancelled
    });
    updateLLMIndicator();
    if (window.TaskManager && window.TaskManager.addTask) {
      window.TaskManager.addTask({
        id: reqId,
        type: 'llm',
        agent: 'LLM',
        instruction: anchorId.slice(1, -1),
        onCancel: () => cancelImageRead(reqId)
      });
    }
    if (window.backend && window.backend.queryVisionAsync) {
      window.backend.queryVisionAsync(reqId, visionPromptWithNoText(S.config.vision.prompt), imgData.base64, imgData.mimeType, JSON.stringify(S.config.vision));
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `### 画像解析マークダウン (Gemini Flash Lite)\n\n- 解析テキスト完了`, '');
      }, 3000);
    }
  }

  function cancelImageRead(reqId, opts) {
    const info = S.pendingLLMRequests.get(reqId);
    if (!info || !info.listed) return false;
    S.pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();
    const text = getTabText(info.tabId);
    const whole = info.persistedText || '';
    const landOn = whole && text !== null && text.indexOf(whole) !== -1 ? whole : info.anchorId;
    if (text !== null && text.indexOf(landOn) !== -1) applyAnchorReplacement(info.tabId, landOn, '', info.baseline, { transient: true });
    finishLlmTask(reqId, info, 'canceled');
    if (!(opts && opts.silent)) showMessage(t('llmTaskCanceled'), 2500);
    return true;
  }

  function listCancellableRequest(reqId, anchorId) {
    if (!(window.TaskManager && window.TaskManager.addTask)) return;
    window.TaskManager.addTask({
      id: reqId,
      type: 'llm',
      agent: 'LLM',
      instruction: String(anchorId).replace(/^\[|\]$/g, ''),
      onCancel: () => cancelImageRead(reqId)
    });
  }

  function insertCancellableLLMAnchor({
    reqId,
    anchorId,
    tab,
    selectionStart,
    selectionEnd,
    prefix = '\n\n',
    targetEditor,
    extraRequestInfo
  }) {
    const editor = targetEditor || (typeof getActiveEditor === 'function' ? getActiveEditor() : editorEl);
    if (!editor) return;
    const isSecondary = typeof S.editorSecondary !== 'undefined' && S.editorSecondary && editor === S.editorSecondary;
    const insertion = `${prefix}${anchorId}\n\n`;
    editor.setSelectionRange(selectionStart, selectionEnd);
    insertTextWithUndo(insertion, editor, { transient: true });
    tab.content = editor.value;
    tab.isDirty = true;
    renderTabs();
    if (isSecondary) updateSecondaryLineNumbers(); else {
      if (typeof S.cachedLineCount !== 'undefined') S.cachedLineCount = 0;
      updateLineNumbers();
    }
    updateStatusBar();
    if (isSecondary) {
      if (typeof S.activeTabId !== 'undefined' && tab.id === S.activeTabId && editorEl && editorEl.value !== editor.value) {
        mirrorEditorText(editorEl, editor);
        if (typeof S.cachedLineCount !== 'undefined') S.cachedLineCount = 0;
        updateLineNumbers();
        if (typeof S.isPreviewMode !== 'undefined' && S.isPreviewMode) renderPreview();
      }
    } else {
      if (typeof S.isPreviewMode !== 'undefined' && S.isPreviewMode) renderPreview();
      if (typeof S.isSplitMode !== 'undefined' && S.isSplitMode && typeof S.secondaryTabId !== 'undefined' && S.secondaryTabId === tab.id) {
        if (typeof S.secondaryViewMode !== 'undefined' && S.secondaryViewMode === 'preview') renderSecondaryPreview(); else if (typeof S.editorSecondary !== 'undefined' && S.editorSecondary && S.editorSecondary.value !== editor.value) {
          mirrorEditorText(S.editorSecondary, editor);
          updateSecondaryLineNumbers();
        }
      }
    }
    registerPendingLLMRequest(reqId, Object.assign({
      tabId: tab.id,
      anchorId: anchorId,
      persistedText: insertion,
      persistRestore: ''
    }, extraRequestInfo, {
      listed: true // in the task panel, where it can be cancelled (listCancellableRequest)
    }));
    listCancellableRequest(reqId, anchorId);
    updateLLMIndicator();
  }

  let cachedNerveState = null;

  async function ensureNerveState() {
    if (cachedNerveState) return cachedNerveState;
    if (!window.NerveRouter) return { nerves: [], meta: { version: 1, nerves: {} }, version: 1 };
    try {
      if (window.backend && typeof window.backend.getNerveState === 'function') {
        const res = await window.backend.getNerveState();
        const meta = window.NerveRouter.parseMeta(res && res.metaJson);
        const nerves = window.NerveRouter.parseNerveTsv((res && res.tsv) || '', meta);
        cachedNerveState = { nerves, meta, version: meta.version || 1 };
        return cachedNerveState;
      }
    } catch (e) { console.warn('getNerveState failed:', e); }
    return { nerves: [], meta: { version: 1, nerves: {} }, version: 1 };
  }

  function recordNerveFired(injectedNerves) {
    if (!cachedNerveState || !window.NerveRouter || !Array.isArray(injectedNerves) || injectedNerves.length === 0) return;
    const firedIds = new Set(injectedNerves.map((n) => (typeof n === 'string' ? n : n && n.id)).filter(Boolean));
    if (firedIds.size === 0) return;
    const nowIso = new Date().toISOString();
    const meta = cachedNerveState.meta || { version: cachedNerveState.version || 1, nerves: {} };
    if (!meta.nerves || typeof meta.nerves !== 'object') meta.nerves = {};
    for (let i = 0; i < cachedNerveState.nerves.length; i++) {
      const n = cachedNerveState.nerves[i];
      if (firedIds.has(n.id)) {
        n.last_fired_at = nowIso;
        if (!meta.nerves[n.id]) meta.nerves[n.id] = {};
        meta.nerves[n.id].last_fired_at = nowIso;
      }
    }
    cachedNerveState.meta = meta;
    if (window.backend && typeof window.backend.saveNerveState === 'function') {
      try {
        const tsv = window.NerveRouter.serializeNerveTsv(cachedNerveState.nerves);
        Promise.resolve(window.backend.saveNerveState(tsv, JSON.stringify(meta))).catch((e) => {
          console.warn('saveNerveState failed:', e);
        });
      } catch (e) { console.warn('saveNerveState failed:', e); }
    }
  }

  function resolveSlotForCfg(cfg) {
    const tcfg = cfg || (S.config && S.config.text) || {};
    const provider = String(tcfg.provider || '').toLowerCase();
    const model = String(tcfg.model || '').toLowerCase();
    if (provider === 'syki-lite' || model.includes('syki-lite')) {
      if (model.includes('v4') || model.includes('v5')) return '4';
      return '3';
    }
    return 'C';
  }

  function resolveActiveSlot() {
    return resolveSlotForCfg(S.config && S.config.text);
  }

  async function applyNerveRoutingToPrompt(opts) {
    const o = opts || {};
    const basePrompt = String(o.promptPayload || '');
    if (!window.NerveRouter) {
      return { promptPayload: basePrompt, injectedNerves: [], nerveVersion: null, slot: '' };
    }
    const state = await ensureNerveState();
    const scrapDir = (S.config && S.config.scraps && S.config.scraps.scrapDir) || '';
    const tabKind = window.EditLedger ? window.EditLedger.classifyTabKind(o.tabPath || '', scrapDir) : 'note';
    const sel = window.NerveRouter.routeAndSelect({
      nerves: state.nerves,
      op: o.op || 'ask',
      tabKind,
      text: `${o.instruction || ''}\n${o.targetText || ''}`,
      explicitSlot: o.explicitSlot || undefined,
      defaultSlot: o.defaultSlot || resolveActiveSlot(),
    });
    const hasRag = Array.isArray(o.ragChunks) && o.ragChunks.length > 0;
    const promptPayload = (sel.injectionText || hasRag)
      ? window.NerveRouter.injectBeforeUserQuery({
          ragChunks: o.ragChunks,
          injectionText: sel.injectionText,
          userQuery: basePrompt,
        })
      : basePrompt;
    return {
      promptPayload,
      injectedNerves: sel.injectedNerves,
      nerveVersion: state.version,
      slot: sel.slot,
    };
  }

  function registerPendingLLMRequest(reqId, info) {
    S.pendingLLMRequests.set(reqId, info);
    clearPendingLLMTimer(reqId);
    S.llmRequestTimers.set(reqId, setTimeout(() => {
      S.llmRequestTimers.delete(reqId);
      if (!S.pendingLLMRequests.has(reqId)) return;
      window.__onLLMResult(reqId, '', t('llmTimeout'));
    }, LLM_REQUEST_TIMEOUT_MS));
  }

  function clearPendingLLMTimer(reqId) {
    if (S.llmRequestTimers.has(reqId)) {
      clearTimeout(S.llmRequestTimers.get(reqId));
      S.llmRequestTimers.delete(reqId);
    }
  }

  const AI_ACTIVITY_LOG_KEY = 'syki_ai_activity_log_v1';
  const AI_ACTIVITY_LOG_MAX = 30;

  const AI_ACTIVITY_KIND_I18N_MAP = {
    llm: 'aiHistoryKindLlm', rewrite: 'aiHistoryKindRewrite', imgprompt: 'aiHistoryKindImgPrompt',
    pty: 'aiHistoryKindPty', ac: 'aiHistoryKindAutocomplete', dec: 'aiHistoryKindDecision',
    vision: 'aiHistoryKindVision', ocr: 'aiHistoryKindVision', mermaid: 'aiHistoryKindMermaid',
    img: 'aiHistoryKindImage', correct: 'aiHistoryKindCorrect', cli: 'aiHistoryKindCli',
    aicli: 'aiHistoryKindAiCli', ask: 'aiHistoryKindAsk'
  };

  function resolveAiActivityKindLabel(kind) {
    const raw = String(kind || '').trim().toLowerCase();
    const key = AI_ACTIVITY_KIND_I18N_MAP[raw] || AI_ACTIVITY_KIND_I18N_MAP[raw.split('_')[0]] || 'aiHistoryKindOther';
    return t(key) || 'AI task';
  }

  function resolveAiActivitySecurityLabel(item) {
    const code = String((item && item.securityCode) || '').trim().toLowerCase();
    const raw = String((item && item.security) || '').trim();
    const lo = raw.toLowerCase();
    if (code === 'local' || (!code && (lo === 'local' || raw === 'ローカル'))) return t('llmSecLocal') || 'Local';
    if (code === 'pii_on' || (!code && (lo === 'pii masked' || raw === '機密保護'))) return t('llmSecPiiOn') || 'PII Masked';
    if (code === 'pii_off' || (!code && (lo === 'pii off' || lo === '機密保護off'))) return t('llmSecPiiOff') || 'PII Off';
    return raw || '-';
  }

  function getLLMSecurityMeta(reqId, info) {
    const isVision = typeof reqId === 'string' && (reqId.startsWith('vision_') || reqId.startsWith('ocr_'));
    const activeCfg = isVision ? (S.config && S.config.vision) : ((S.config && (S.config.text || S.config.llm)) || {});
    const modelName = (info && info.model) || (activeCfg && activeCfg.model) || '';
    const baseUrl = String((info && info.baseUrl) || (activeCfg && activeCfg.baseUrl) || '').toLowerCase();
    const isLocal = baseUrl.startsWith('syki-lite://') || baseUrl.startsWith('syki-diagram://') || baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1');
    let secCode = 'pii_off';
    let secLabel = '';
    if (isLocal) { secCode = 'local'; secLabel = t('llmSecLocal') || 'Local'; } else {
      const pii = (S.config && S.config.piiMask) || {};
      const loadedPii = window.PiiMasker && typeof window.localStorage !== 'undefined'
        ? window.PiiMasker.loadMaskSettings(window.localStorage) : null;
      const masterOn = loadedPii ? loadedPii.enabled !== false : pii.enabled !== false;
      const g = (loadedPii && loadedPii.groups) || pii;
      const piiOn = masterOn && (g.key !== false || g.entities !== false || g.contact !== false || g.id !== false || g.fin !== false || g.tech !== false);
      secCode = piiOn ? 'pii_on' : 'pii_off';
      secLabel = piiOn ? (t('llmSecPiiOn') || 'PII Masked') : (t('llmSecPiiOff') || 'PII Off');
    }
    return { modelName, secLabel, secCode };
  }

  function loadAiActivityLogs() {
    try {
      const raw = localStorage.getItem(AI_ACTIVITY_LOG_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) { return []; }
  }

  function sanitizePiiSummaryForLog(summary) {
    if (!summary || typeof summary !== 'object') return null;
    const total = Number(summary.total) || 0;
    if (total <= 0) return null;
    const categories = {};
    if (summary.categories && typeof summary.categories === 'object') {
      for (const k0 of Object.keys(summary.categories)) {
        const k = String(k0).toLowerCase(), c = Number(summary.categories[k0]) || 0;
        if (k && c > 0) categories[k] = c;
      }
    }
    return { total, categories, mode: summary.mode === 'auto' ? 'auto' : 'ask' };
  }

  function recordAiActivity(reqId, reqInfo, resultText, errorText) {
    try {
      const list = loadAiActivityLogs();
      const { modelName, secLabel, secCode } = getLLMSecurityMeta(reqId, reqInfo);
      const kind = String(reqId || '').split('_')[0].trim().toLowerCase() || 'llm';
      const detail = errorText
        ? String(errorText).trim().slice(0, 300)
        : String(resultText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      const entry = { ts: Date.now(), kind, model: modelName || '-', security: secLabel || '-', ok: !errorText, detail };
      if (secCode) entry.securityCode = secCode;
      const safePii = sanitizePiiSummaryForLog(reqInfo && reqInfo.piiSummary);
      if (safePii) entry.pii = safePii;
      list.unshift(entry);
      localStorage.setItem(AI_ACTIVITY_LOG_KEY, JSON.stringify(list.slice(0, AI_ACTIVITY_LOG_MAX)));
    } catch (_) {}
  }

  function openAiActivityLogModal() {
    const existing = document.getElementById('ai-activity-log-modal');
    if (existing) { if (typeof existing._closeModal === 'function') existing._closeModal(); else existing.remove(); }
    const logs = loadAiActivityLogs();
    const mk = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
    const overlay = mk('div', 'modal-backdrop');
    overlay.id = 'ai-activity-log-modal';
    const box = mk('div', 'modal-card ai-activity-modal-card');
    const header = mk('div', 'modal-header');
    const heading = mk('h2');
    heading.textContent = t('aiHistoryModalTitle') || 'AI Activity & Error Log';
    const closeBtn = mk('button', 'btn-icon modal-close');
    closeBtn.type = 'button';
    const closeLabel = t('aiHistoryClose') || 'Close';
    closeBtn.title = closeLabel;
    closeBtn.setAttribute('aria-label', closeLabel);
    closeBtn.textContent = '✕';
    header.appendChild(heading);
    header.appendChild(closeBtn);
    const footer = mk('div', 'modal-footer');
    const clearBtn = mk('button', 'btn-secondary');
    clearBtn.type = 'button';
    clearBtn.textContent = t('aiHistoryClear') || 'Clear';
    footer.appendChild(clearBtn);
    const body = mk('div', 'modal-body ai-activity-modal-body');
    if (typeof window !== 'undefined' && window.A11y && typeof window.A11y.makeScrollableRegion === 'function') window.A11y.makeScrollableRegion(body, t('aiHistoryLogRegionLabel', 'AI activity log entries'));
    const renderList = (items) => {
      body.innerHTML = '';
      if (!items.length) {
        const empty = mk('div');
        Object.assign(empty.style, { opacity: '0.75', fontSize: '12px', padding: '16px 4px' });
        empty.textContent = t('aiHistoryEmpty') || 'No AI activity recorded yet.';
        body.appendChild(empty);
        return;
      }
      items.forEach((item) => {
        const row = mk('div');
        Object.assign(row.style, { border: '1px solid var(--border-color)', borderRadius: '6px', padding: '8px 10px', fontSize: '12px' });
        const top = mk('div');
        Object.assign(top.style, { display: 'flex', justifyContent: 'space-between', gap: '8px', marginBottom: '4px', fontWeight: '600' });
        const timeStr = new Date(item.ts || Date.now()).toLocaleTimeString();
        const statusStr = item.ok ? (t('aiHistoryStatusOk') || 'OK') : (t('aiHistoryStatusErr') || 'Error');
        const left = mk('span');
        left.textContent = `${timeStr} · ${resolveAiActivityKindLabel(item.kind)} · ${item.model} · ${resolveAiActivitySecurityLabel(item)}`;
        const right = mk('span', `ai-activity-status ${item.ok ? 'is-ok' : 'is-error'}`);
        right.textContent = statusStr;
        top.appendChild(left);
        top.appendChild(right);
        row.appendChild(top);
        if (item.pii && typeof item.pii === 'object' && Number(item.pii.total) > 0) {
          const piiLine = mk('div', 'ai-activity-pii-summary');
          Object.assign(piiLine.style, { fontSize: '11px', opacity: '0.82', marginBottom: '4px' });
          const modeLabel = item.pii.mode === 'auto' ? t('piiLogModeAuto') : t('piiLogModeAsk');
          const breakdown = formatPiiCategoryBreakdown(item.pii.categories);
          piiLine.textContent = t('piiLogMaskedSummary', { mode: modeLabel, details: breakdown || String(item.pii.total) });
          row.appendChild(piiLine);
        }
        const detail = mk('div');
        Object.assign(detail.style, { opacity: '0.88', whiteSpace: 'pre-wrap', wordBreak: 'break-word' });
        detail.textContent = item.detail || '-';
        row.appendChild(detail);
        body.appendChild(row);
      });
    };
    renderList(logs);
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeModal(); } };
    const closeModal = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
    overlay._closeModal = closeModal;
    clearBtn.addEventListener('click', () => {
      try { localStorage.removeItem(AI_ACTIVITY_LOG_KEY); } catch {}
      renderList([]);
      if (typeof window !== 'undefined' && window.A11y && typeof window.A11y.announce === 'function') window.A11y.announce(t('aiHistoryEmpty') || 'No AI activity recorded yet.', 'polite', document);
    });
    closeBtn.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
    document.addEventListener('keydown', onKey);
    box.appendChild(header); box.appendChild(body); box.appendChild(footer);
    overlay.appendChild(box); document.body.appendChild(overlay);
  }

  function updateLLMIndicator() {
    if (S.pendingLLMRequests.size === 0) statLlmIndicator.classList.add('hidden'); else {
      statLlmIndicator.classList.remove('hidden');
      const entries = Array.from(S.pendingLLMRequests.entries());
      const [lastReqId, lastInfo] = entries[entries.length - 1] || [];
      const { modelName, secLabel } = getLLMSecurityMeta(lastReqId, lastInfo);
      const baseText = t('llmProcessingWithCount', { count: S.pendingLLMRequests.size });
      const meta = [modelName, secLabel].filter(Boolean).join(' · ');
      statLlmText.textContent = meta ? `${baseText} [${meta}]` : baseText;
    }
  }

  async function getClipboardImage() {
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          for (const type of item.types) {
            if (type.startsWith('image/')) {
              const blob = await item.getType(type);
              return await convertBlobToBase64(blob);
            }
          }
        }
      }
    } catch (err) { console.warn('Clipboard image access error:', err); }
    return null;
  }

  function stripMarkdownCodeFences(text, markdownOnly) {
    if (!text || typeof text !== 'string') return text;
    let s = text.trim();
    if (!s.startsWith('```')) return s;
    const lines = s.split('\n');
    if (lines.length < 2) return s;
    const firstLine = lines[0].trim();
    const lastLine = lines[lines.length - 1].trim();
    if (firstLine.startsWith('```') && lastLine === '```') {
      const lang = firstLine.replace(/^```/, '').trim().toLowerCase();
      const isMarkdownTag = lang === 'markdown' || lang === 'md';
      if (isMarkdownTag || (!markdownOnly && (lang === '' || lang === 'text'))) {
        const inner = lines.slice(1, lines.length - 1);
        if (markdownOnly && !fencesAreNested(inner)) return s;
        return inner.join('\n').trim();
      }
    }
    return s;
  }

  function fencesAreNested(innerLines) {
    let open = false;
    for (const line of innerLines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('```')) continue;
      if (open && trimmed !== '```') return false;
      open = !open;
    }
    return !open;
  }

  function cleanAICorrectionResult(rawText) {
    if (!rawText) return '';
    let s = String(rawText);
    const finalIdx = s.lastIndexOf('<|channel|>final');
    if (finalIdx !== -1) {
      s = s.slice(finalIdx + '<|channel|>final'.length);
      if (s.startsWith('<|message|>')) s = s.slice('<|message|>'.length);
    } else {
      s = s.replace(/<\|channel\|>analysis[\s\S]*?<\|end\|>/gi, '');
      const openAnalysis = s.indexOf('<|channel|>analysis');
      if (openAnalysis !== -1) s = s.slice(0, openAnalysis);
    }
    s = s.replace(/<\|(?:start\|>assistant|channel\|>final|channel\|>commentary|channel\|>analysis|start\|>|end\|>|message\|>|return\|>|call\|>|channel\|>|constrain\|>)/gi, '');
    s = s.replace(/<think>[\s\S]*?<\/think>/gi, '');
    if (s.includes('<think>')) s = s.substring(0, s.indexOf('<think>'));
    s = s.trim();
    const introPatterns = [
      /^Here is the corrected text:\s*/i,
      /^Corrected text:\s*/i,
      /^Corrected version:\s*/i,
      /^Here's the corrected text:\s*/i,
      /^修正後のテキスト[：:]\s*/,
      /^修正結果[：:]\s*/,
      /^修正後[：:]\s*/
    ];
    for (const pat of introPatterns) s = s.replace(pat, '').trim();
    s = stripMarkdownCodeFences(s);
    s = s.trim();
    if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
        (s.startsWith('「') && s.endsWith('」') && s.length >= 2)) {
      s = s.slice(1, -1).trim();
    }
    return s;
  }

  function redactLlmSecrets(text) {
    if (!text || !window.LlmError || typeof window.LlmError.redact !== 'function') return text;
    const secrets = [];
    Object.keys(S.config).forEach((group) => {
      const entry = S.config[group];
      if (entry && typeof entry === 'object' && typeof entry.apiKey === 'string' && entry.apiKey) secrets.push(entry.apiKey);
    });
    return window.LlmError.redact(text, secrets);
  }

  function plainLlmError(errorText, cfg) {
    if (errorText === t('llmTimeout') || errorText === t('llmEmptyAnswer')) return errorText; // our own words are plain already
    const failure = describeLlmFailure(errorText, cfg);
    if (failure.kind !== 'other') return failure.summary;
    return window.LlmError ? window.LlmError.oneLine(errorText, 300) : String(errorText || '').replace(/\s+/g, ' ').trim().substring(0, 300);
  }

  const SYKI_DIAGRAM_COMPILE_ERROR_PREFIX = '__SYKI_DIAGRAM_COMPILE_ERROR__:';

  function isSykiDiagramConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    const provider = String(cfg.provider || '').trim().toLowerCase();
    const baseUrl = String(cfg.baseUrl || '').trim().toLowerCase();
    const model = String(cfg.model || '').trim().toLowerCase();
    return provider === 'syki-diagram' || baseUrl.startsWith('syki-diagram://') || model === 'syki-diagram';
  }

  function llmConfigOf(reqId, reqInfo) {
    if (reqInfo && reqInfo.llmCfg) return reqInfo.llmCfg;
    if (reqInfo && reqInfo.isSykiDiagram) {
      if (window.SykiDiagram && typeof window.SykiDiagram.buildForcedConfig === 'function') return window.SykiDiagram.buildForcedConfig();
      return { provider: 'syki-diagram', baseUrl: 'syki-diagram://local', model: 'syki-diagram' };
    }
    if (String(reqId).startsWith('vision_')) return S.config.vision;
    if (String(reqId).startsWith('img_')) return S.config.image;
    return S.config.text;
  }

  window.__onLLMResult = function (reqId, resultText, errorText, meta) {
    const reqInfo = S.pendingLLMRequests.get(reqId);
    if (!reqInfo) return;
    errorText = redactLlmSecrets(errorText);
    S.pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();
    recordAiActivity(reqId, reqInfo, resultText, errorText);
    const targetTab = getTab(reqInfo.tabId);
    if (!targetTab) {
      finishLlmTask(reqId, reqInfo, 'canceled');
      return;
    }
    let cleanedResult = resultText || '';
    const finalIdx = cleanedResult.lastIndexOf('<|channel|>final');
    if (finalIdx !== -1) {
      cleanedResult = cleanedResult.slice(finalIdx + '<|channel|>final'.length);
      if (cleanedResult.startsWith('<|message|>')) cleanedResult = cleanedResult.slice('<|message|>'.length);
    } else {
      cleanedResult = cleanedResult.replace(/<\|channel\|>analysis[\s\S]*?<\|end\|>/gi, '');
      const openAnalysis = cleanedResult.indexOf('<|channel|>analysis');
      if (openAnalysis !== -1) cleanedResult = cleanedResult.slice(0, openAnalysis);
    }
    cleanedResult = cleanedResult.replace(/<\|(?:start\|>assistant|channel\|>final|channel\|>commentary|channel\|>analysis|start\|>|end\|>|message\|>|return\|>|call\|>|channel\|>|constrain\|>)/gi, '');
    cleanedResult = cleanedResult.replace(/<think>[\s\S]*?<\/think>/gi, '');
    if (cleanedResult.includes('<think>')) cleanedResult = cleanedResult.substring(0, cleanedResult.indexOf('<think>'));
    cleanedResult = cleanedResult.trim();
    if (!errorText && reqInfo.piiMappings && reqInfo.piiMappings.length > 0 && window.PiiMasker) {
      if (typeof window.PiiMasker.unmaskTextWithReport === 'function') {
        const report = window.PiiMasker.unmaskTextWithReport(cleanedResult, reqInfo.piiMappings);
        cleanedResult = report.restoredText;
        const hasMissing = Array.isArray(report.missingTokens) && report.missingTokens.length > 0;
        const hasCorrupted = Array.isArray(report.corruptedTokens) && report.corruptedTokens.length > 0;
        if ((hasMissing || hasCorrupted) && typeof showMessage === 'function') {
          const warnMsg = formatPiiUnmaskWarning(report, reqInfo.piiMappings);
          if (warnMsg) showMessage(warnMsg, 5500, { important: true });
        }
      } else cleanedResult = window.PiiMasker.unmaskText(cleanedResult, reqInfo.piiMappings);
    }
    if (reqInfo.noTextImage && !errorText && isNoTextAnswer(cleanedResult)) {
      putImageInsteadOfText(reqId, reqInfo);
      return;
    }
    let isRollback = false;
    if (reqInfo.isCorrection) {
      cleanedResult = cleanAICorrectionResult(cleanedResult);
      if (errorText || !cleanedResult || cleanedResult.trim() === '') {
        cleanedResult = reqInfo.originalText || '';
        isRollback = true;
      }
    } else if (reqInfo.isRewrite) {
      cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
      if (errorText || !cleanedResult || cleanedResult.trim() === '') {
        cleanedResult = reqInfo.originalText || '';
        isRollback = true;
      } else if (reqInfo.originalText && reqInfo.originalText.trim() !== '') {
        try {
          const pad = (n) => String(n).padStart(2, '0');
          const now = new Date();
          const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
          const archive = window.FileAnchor && window.FileAnchor.archivePaths({
            tabPath: reqInfo.tabPath,
            tabTitle: reqInfo.tabTitle,
            scrapDir: reqInfo.scrapDir,
            dirName: S.config.general && S.config.general.rewriteHistoryDir,
            stamp: stamp
          });
          if (!archive) {
            showMessage(t('historyArchiveFailed', { error: 'no folder' }), 5000, { important: true });
          } else if (window.backend && typeof window.backend.saveFile === 'function') {
            const histHeader = `# History: ${reqInfo.tabTitle || archive.fileName}\n- Archived: ${now.toLocaleString()}\n- Source: ${reqInfo.tabPath || '(Unsaved Note)'}\n\n---\n\n`;
            Promise.resolve(window.backend.saveFile(archive.fullPath, histHeader + reqInfo.originalText, reqInfo.tabEncoding || 'UTF-8'))
              .then((res) => { if (res && res.Success === false) throw new Error('not saved'); })
              .catch((err) => showMessage(t('historyArchiveFailed', { error: String((err && err.message) || err) }), 6000, { important: true }));
            const shouldInsertLink = S.config.general ? (S.config.general.rewriteHistoryLink !== false) : true;
            const isMultiLineBlock = (reqInfo.originalText && reqInfo.originalText.includes('\n')) ||
              (cleanedResult && cleanedResult.includes('\n'));
            if (shouldInsertLink) {
              if (isMultiLineBlock) {
                const linkTitle = t('historyArchiveLink', { file: archive.fileName }) || `📜 History: ${archive.fileName}`;
                cleanedResult += `\n\n[${linkTitle}](${archive.linkTarget})`;
              } else {
                const shortTitle = t('historyArchiveLinkShort') || '📜 History';
                cleanedResult += ` [${shortTitle}](${archive.linkTarget})`;
              }
            }
          }
        } catch (histErr) { console.warn('Failed to archive rewrite original text:', histErr); }
      }
    } else if (reqId.startsWith('vision_') || reqId.startsWith('ocr_')) {
      cleanedResult = stripMarkdownCodeFences(cleanedResult);
    } else if (reqInfo.isSykiDiagram && !errorText) {
      let diagramCompileOk = true;
      const sd = window.SykiDiagram;
      if (sd && typeof sd.compileOutput === 'function') {
        const fd = S.config.general && S.config.general.mermaidFlowDirection;
        const compiled = sd.finalizeDiagramResult ? sd.finalizeDiagramResult(reqInfo, cleanedResult, fd) : sd.compileOutput(cleanedResult, { flowDirection: fd });
        if (!compiled || !compiled.ok) {
          diagramCompileOk = false;
          const warnings = Array.isArray(compiled && compiled.warnings) && compiled.warnings.length > 0
            ? compiled.warnings.join(', ')
            : 'compile_failed';
          const snippet = cleanedResult
            ? (window.LlmError ? window.LlmError.oneLine(cleanedResult, 180) : String(cleanedResult).replace(/\s+/g, ' ').trim().slice(0, 180))
            : '';
          errorText = snippet
            ? `${SYKI_DIAGRAM_COMPILE_ERROR_PREFIX}syki-diagram (${warnings}): ${snippet}`
            : `${SYKI_DIAGRAM_COMPILE_ERROR_PREFIX}syki-diagram (${warnings})`;
          cleanedResult = '';
        } else cleanedResult = compiled.markdown;
      } else cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
      if (diagramCompileOk && reqInfo.openPreviewOnComplete && targetTab.id === S.activeTabId) {
        setTimeout(() => {
          if (!S.isPreviewMode && !(S.isSplitMode && S.secondaryViewMode === 'preview' && S.secondaryTabId === targetTab.id)) {
            openPreviewToSide(targetTab.id);
          } else if (S.isSplitMode && S.secondaryViewMode === 'preview') {
            updateSecondaryPane();
          } else if (S.isPreviewMode) {
            renderPreview();
          }
        }, 0);
      }
    } else if (reqId.startsWith('mermaid_') && !errorText) {
      cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
    } else cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
    if (reqInfo.isTask && !errorText && !reqInfo.isCorrection && !reqInfo.isRewrite) {
      const page = unwrapFencedHtmlDocument(cleanedResult);
      const live = page !== null ? getTabText(reqInfo.tabId) : null;
      if (live !== null && live.split(reqInfo.anchorId).join('').trim() === '') cleanedResult = page.trim();
    }
    const emptyAnswer = !errorText && !cleanedResult && !reqInfo.isCorrection && !reqInfo.isRewrite;
    if (emptyAnswer && reqInfo.isTask) errorText = t('llmEmptyAnswer');
    const reqCfg = llmConfigOf(reqId, reqInfo);
    const shouldRestoreNonTask = !reqInfo.isTask && !reqInfo.isCorrection && !reqInfo.isRewrite &&
      (emptyAnswer || (!!errorText && (!!reqInfo.restoreOnError || !!reqInfo.isSykiDiagram)));
    let replacement = reqInfo.isTask
      ? llmTaskReplacement(reqInfo, cleanedResult, errorText, reqCfg)
      : (shouldRestoreNonTask
        ? ''
        : ((errorText && !reqInfo.isCorrection && !reqInfo.isRewrite) ? `[${t('llmError')}${plainLlmError(errorText, reqCfg)}]` : cleanedResult));
    let landOn = reqInfo.anchorId;
    const liveText = getTabText(reqInfo.tabId);
    if (shouldRestoreNonTask) {
      replacement = '';
      const whole = reqInfo.persistedText || `\n\n${reqInfo.anchorId}\n\n`;
      if (liveText !== null && liveText.indexOf(whole) !== -1) landOn = whole;
    }
    const restoreOnly = isRollback || (reqInfo.isTask && !!errorText && !!reqInfo.restoreOnError) || shouldRestoreNonTask;
    if (!restoreOnly && !reqInfo.isTask && !reqInfo.isCorrection && !reqInfo.isRewrite &&
        reqInfo.persistedText && liveText !== null &&
        liveText.indexOf(reqInfo.persistedText) !== -1 &&
        reqInfo.persistedText.indexOf(reqInfo.anchorId) !== -1) {
      landOn = reqInfo.persistedText;
      replacement = reqInfo.persistedText.replace(reqInfo.anchorId, () => replacement);
    }
    const nothingToRestore = restoreOnly && liveText !== null && liveText.indexOf(landOn) === -1;
    const replaceOpts = restoreOnly
      ? { transient: true }
      : { originalText: typeof reqInfo.persistRestore === 'string' ? reqInfo.persistRestore : (reqInfo.originalText || '') };
    if (!nothingToRestore) applyAnchorReplacement(reqInfo.tabId, landOn, replacement, reqInfo.baseline, replaceOpts);
    if (!nothingToRestore && !errorText && !isRollback && !emptyAnswer && typeof reqInfo.onResultApplied === 'function') {
      try { reqInfo.onResultApplied(replacement); } catch {}
    }
    if (!nothingToRestore && window.EditLedger && S.config.general && S.config.general.editLedger === true) {
      const cfg = reqCfg;
      const edEl = reqInfo.tabId === S.activeTabId ? editorEl : (S.isSplitMode && reqInfo.tabId === S.secondaryTabId ? S.editorSecondary : null);
      const liveAfter = edEl ? edEl.value : '';
      const piiMappingsSnapshot = Array.isArray(reqInfo.piiMappings) ? reqInfo.piiMappings.slice().sort((a, b) => ((b && b.original ? b.original.length : 0) - (a && a.original ? a.original.length : 0))) : [];
      const ledgerSanitize = (s) => {
        let out = String(s || '');
        if (!out) return out;
        for (let i = 0; i < piiMappingsSnapshot.length; i++) {
          const m = piiMappingsSnapshot[i];
          if (m && m.original && (m.token || m.placeholder)) out = out.split(m.original).join(m.token || m.placeholder);
        }
        if (window.PiiMasker && typeof window.PiiMasker.maskText === 'function') {
          try {
            const customDict = typeof window.localStorage !== 'undefined' && typeof window.PiiMasker.loadDictionary === 'function'
              ? window.PiiMasker.loadDictionary(window.localStorage)
              : [];
            out = window.PiiMasker.maskText(out, { customEntries: customDict }).maskedText;
          } catch {}
        }
        return out;
      };
      window.EditLedger.trackLanding({
        enabled: true,
        reqId: reqId,
        reqInfo: reqInfo,
        aiOutput: replacement,
        isRollback: isRollback,
        landingIdx: liveAfter && replacement ? liveAfter.indexOf(replacement) : -1,
        modelId: (cfg && cfg.model) || '',
        scrapDir: (S.config.scraps && S.config.scraps.scrapDir) || '',
        editor: edEl,
        sanitize: ledgerSanitize,
        sink: (line) => window.backend && window.backend.appendEditLedger && window.backend.appendEditLedger(line),
      });
    }
    const notViewedTitle = (reqInfo.tabId !== S.activeTabId && !(S.isSplitMode && reqInfo.tabId === S.secondaryTabId)) ? (targetTab.title || '') : '';
    if (notViewedTitle && !nothingToRestore && !errorText && typeof armAutoSave === 'function') armAutoSave(targetTab);
    finishLlmTask(reqId, reqInfo, errorText ? 'failed' : 'completed', errorText ? plainLlmError(errorText, reqCfg) : undefined);
    if (errorText && typeof reqInfo.onFailure === 'function') {
      let handled = false;
      try {
        handled = reqInfo.onFailure(errorText) === true;
      } catch (e) { console.warn('LLM onFailure failed:', e); }
      if (handled) return;
    }
    if (meta && meta.suppressToast) return;
    const elsewhere = () => t('llmInsertedInOther', { title: notViewedTitle });
    const completionToastOpts = reqInfo.keepInteractiveToast ? { quiet: true } : undefined;
    if (reqInfo.isCorrection) {
      if (isRollback) {
        showMessage(t('aiCorrectionRestored'), 4000, { important: true });
      } else showMessage(notViewedTitle ? elsewhere() : t('aiCorrectionSuccess'), 3000, completionToastOpts);
    } else if (reqInfo.isRewrite) {
      if (isRollback) {
        showMessage(t('aiCorrectionRestored'), 4000, { important: true });
      } else showMessage(notViewedTitle ? elsewhere() : t('rewriteSuccess'), 3000, completionToastOpts);
    } else if (errorText) {
      showMessage(`${t('llmError')}${plainLlmError(errorText, reqCfg)}`, 5000, { important: true });
    } else if (emptyAnswer) {
      showMessage(`${t('llmError')}${t('llmEmptyAnswer')}`, 5000, { important: true });
    } else showMessage(notViewedTitle ? elsewhere() : t('llmResponseInserted'), 3000, completionToastOpts);
  };

  function resolveAskTarget(text, start, end) {
    if (end > start) {
      const selected = text.substring(start, end).trim();
      if (selected) return { kind: 'selection', text: selected, start: start, end: end };
    }
    const lineStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = text.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.substring(lineStart, lineEnd).trim();
    if (line) return { kind: 'line', text: line, start: lineStart, end: lineEnd };
    const whole = text.trim();
    if (whole) return { kind: 'note', text: whole, start: 0, end: text.length };
    return { kind: 'none', text: '', start: start, end: end };
  }

  function askInsertPos(text, target, caret) {
    let from = caret;
    if (target.kind !== 'note' && target.kind !== 'none') from = (target.end > target.start && text.charAt(target.end - 1) === '\n') ? target.end - 1 : target.end;
    const nl = text.indexOf('\n', from);
    return nl === -1 ? text.length : nl;
  }

  function askTargetLabel(target) {
    if (target.kind === 'selection') return t('askTargetSelection', { count: target.text.length });
    if (target.kind === 'line') return t('askTargetLine');
    if (target.kind === 'note') return t('askTargetNote');
    return t('askTargetNone');
  }

  function isAskBarOpen() {
    return !!S.inlinePromptBar && !S.inlinePromptBar.classList.contains('hidden');
  }

  function makeAskBarFade() {
    if (S.askBarFade || !window.PanelFade || !S.inlinePromptBar) return S.askBarFade;
    S.askBarFade = window.PanelFade.create(S.inlinePromptBar, {
      isOpen: isAskBarOpen, close: () => closeInlinePromptBar(),
      getValue: () => S.inlinePromptInput?.value || '',
      isBusy: () => askErrorShown || askConsentShown || !!S.barVoice?.busy?.('ask'),
      refocus: () => S.inlinePromptInput?.focus?.()
    });
    return S.askBarFade;
  }
  let inlinePromptBarA11y = null;
  let inlinePromptBarBound = false;
  let btnAiChoiceLocal = null;
  let btnAiChoiceCloud = null;
  let btnAiChoiceLater = null;
  let inlinePromptChoiceActions = null;
  let inlinePromptLiteProgress = null;
  let inlinePromptLiteBar = null;

  function bindBarIds(keys) {
    for (const k of keys) S[k] = document.getElementById(k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()));
  }
  function bindInlinePromptBarOnce() {
    if (inlinePromptBarBound) return;
    const bar = document.getElementById('inline-prompt-bar');
    if (!bar) return;
    inlinePromptBarBound = true;
    S.inlinePromptBar = bar;
    bindBarIds([
      'inlinePromptBadge', 'btnInlineDiagramMode', 'inlinePromptDiagramScope', 'inlinePromptDiagramSetup',
      'inlinePromptDiagramActions', 'btnInlineDiagramInstall', 'btnInlineDiagramDismiss', 'inlinePromptDiagramProgress',
      'inlinePromptDiagramStatus', 'inlinePromptDiagramBar', 'btnInlineDiagramCancel', 'inlinePromptInput',
      'inlinePromptTarget', 'inlinePromptHint', 'btnInlinePromptSend', 'inlinePromptSetup', 'btnInlinePromptSetup',
      'inlinePromptChoice', 'inlinePromptError', 'inlinePromptErrorText', 'inlinePromptErrorDetail',
      'inlinePromptErrorDetails', 'btnInlinePromptRetry', 'btnInlinePromptErrorSettings', 'btnInlinePromptClose',
      'inlinePromptDest', 'inlinePromptDestText', 'inlinePromptConsent', 'inlinePromptConsentText',
      'btnInlinePromptConsentAllow', 'btnInlinePromptConsentCancel', 'btnAiChoiceLite', 'btnAiChoiceLiteCancel',
      'inlinePromptLiteStatus'
    ]);
    const $id = (id) => document.getElementById(id);
    btnAiChoiceLocal = $id('btn-ai-choice-local');
    btnAiChoiceCloud = $id('btn-ai-choice-cloud');
    btnAiChoiceLater = $id('btn-ai-choice-later');
    inlinePromptChoiceActions = $id('inline-prompt-choice-actions');
    inlinePromptLiteProgress = $id('inline-prompt-lite-progress');
    inlinePromptLiteBar = $id('inline-prompt-lite-bar');
    makeAskBarFade();
    if (typeof bindInlinePromptListeners === 'function') bindInlinePromptListeners();
    if (typeof bindInlineDiagramListeners === 'function') bindInlineDiagramListeners();
    if (S.barVoice && S.inlinePromptInput && S.inlinePromptBar) {
      S.barVoice.attach('ask', {
        input: S.inlinePromptInput, row: S.inlinePromptBar.querySelector('.inline-prompt-row'), send: S.btnInlinePromptSend,
        onText: () => { S.lastInlineBarVoiceAt = Date.now(); S.askBarFade?.markTyped?.(); }
      });
    }
  }

  async function ensureInlinePromptBarHydrated() {
    if (inlinePromptBarBound && S.inlinePromptBar) return S.inlinePromptBar;
    await ensureModalHydrated('inline-prompt-bar', 'partials/inline-prompt-bar.html', bindInlinePromptBarOnce, {
      container: 'workspace'
    });
    return S.inlinePromptBar;
  }

  function offsetAfterEdit(oldText, newText, off) {
    if (oldText === newText) return off;
    const max = Math.min(oldText.length, newText.length);
    let head = 0;
    while (head < max && oldText.charCodeAt(head) === newText.charCodeAt(head)) head++;
    let tail = 0;
    while (tail < max - head && oldText.charCodeAt(oldText.length - 1 - tail) === newText.charCodeAt(newText.length - 1 - tail)) tail++;
    if (off <= head) return off;
    if (off >= oldText.length - tail) return off + (newText.length - oldText.length);
    return -1;
  }

  function nearestOccurrence(text, piece, near) {
    if (!piece) return -1;
    let best = -1;
    for (let at = text.indexOf(piece); at !== -1; at = text.indexOf(piece, at + 1)) {
      if (best === -1 || Math.abs(at - near) < Math.abs(best - near)) best = at;
      else if (at > near) break;
    }
    return best;
  }

  function trimmedSpan(text, start, end) {
    const raw = text.substring(start, end);
    const lead = raw.length - raw.trimStart().length;
    const tail = raw.length - raw.trimEnd().length;
    if (lead + tail >= raw.length) return { start: start, end: start };
    return { start: start + lead, end: end - tail };
  }

  function refreshAskContext(ctx, tab) {
    if (ctx.diagramEdit) return true;
    const editor = editorForTab(tab.id);
    const current = editor ? editor.value : (tab.content || '');
    const old = ctx.textAtOpen;
    if (typeof old !== 'string' || old === current) return true;
    const target = ctx.target;
    let caret = offsetAfterEdit(old, current, ctx.caret);
    if (caret < 0) caret = Math.min(ctx.caret, current.length);
    if (target.kind === 'note') {
      target.start = 0;
      target.end = current.length;
    } else if (target.kind === 'none') {
      target.start = caret;
      target.end = caret;
    } else {
      const raw = ctx.targetRaw || '';
      let near = offsetAfterEdit(old, current, target.start);
      if (near < 0) near = Math.min(target.start, current.length);
      const at = raw ? nearestOccurrence(current, raw, near) : near;
      if (at === -1) return false;
      target.start = at;
      target.end = at + raw.length;
    }
    ctx.caret = caret;
    ctx.insertPos = askInsertPos(current, target, caret);
    ctx.textAtOpen = current;
    return true;
  }

  const INLINE_REWRITE_PRESETS = [
    {
      value: '/chat',
      labelKey: 'askPresetChat',
      instruction: {
        en: 'Rewrite for business chat (such as Slack or Teams): lead with the main point, keep it concise, and use a natural conversational tone.',
        ja: 'SlackやTeamsなどのビジネスチャット向けに、結論ファースト・簡潔・自然な口語調で書き直してください。'
      }
    },
    {
      value: '/email',
      labelKey: 'askPresetEmail',
      instruction: {
        en: 'Rewrite as a polite, professional business email with an appropriate greeting, clear main point, and closing.',
        ja: '社外・社内向けの丁寧なビジネスメールの文体として、適切な敬語・挨拶・用件・締めの構成で書き直してください。'
      }
    },
    {
      value: '/summary',
      labelKey: 'askPresetSummary',
      instruction: {
        en: 'Summarize the key points concisely in at most 3 bullet points.',
        ja: '内容の最重要ポイントを3点以内の簡潔な箇条書きで要約してください。'
      }
    },
    {
      value: '/proofread',
      labelKey: 'askPresetProofread',
      instruction: {
        en: 'Proofread and fix typos, awkward phrasing, and grammatical errors into natural English while fully preserving the original meaning and nuance.',
        ja: '元の文意やニュアンスを完全に保ったまま、誤字脱字・不自然な表現・助詞の重複を整えて自然な日本語に校正してください。'
      }
    },
    {
      value: '/polite',
      labelKey: 'askPresetPolite',
      instruction: {
        en: 'Rewrite in a polite, respectful, and courteous tone.',
        ja: '相手に敬意と配慮が伝わる丁寧で柔らかな敬語表現に書き直してください。'
      }
    },
    {
      value: '/casual',
      labelKey: 'askPresetCasual',
      instruction: {
        en: 'Rewrite in a friendly, natural, and casual conversational tone.',
        ja: '親しみやすく自然でフランクな口語表現に書き直してください。'
      }
    },
    {
      value: '/markdown',
      labelKey: 'askPresetMarkdown',
      instruction: {
        en: 'Organize into a clear, logical Markdown structure using headings, bullet lists, and tables where helpful.',
        ja: 'Markdownの見出し、箇条書き、必要に応じて表形式を用いて論理的で読みやすい構造に整理してください。'
      }
    },
    {
      value: '/translate-en',
      labelKey: 'askPresetTranslateEn',
      instruction: {
        en: 'Translate into natural, idiomatic English suitable for business contexts. Output only the translation with no explanations.',
        ja: '自然でこなれた英語（ビジネスシーンでも通用する表現）に翻訳してください。解説は不要です。'
      }
    },
    {
      value: '/translate-ja',
      labelKey: 'askPresetTranslateJa',
      instruction: {
        en: 'Translate into natural, easy-to-read Japanese. Output only the translation with no explanations.',
        ja: '自然で読みやすい日本語に翻訳してください。解説は不要です。'
      }
    },
  ];

  function isJapanesePromptContext(text) {
    const hasJapanese = /[一-龠ぁ-んァ-ヶ]/.test(text || '');
    return hasJapanese || Boolean(S.config && S.config.general && S.config.general.language === 'ja');
  }

  function resolveInlineRewritePresetInstruction(preset, isJa) {
    if (!preset) return '';
    if (typeof preset.instruction === 'string') return preset.instruction;
    if (preset.instruction && typeof preset.instruction === 'object') {
      return isJa
        ? (preset.instruction.ja || preset.instruction.en || '')
        : (preset.instruction.en || preset.instruction.ja || '');
    }
    return '';
  }

  async function refreshInlinePromptSuggestions(filePath) {
    const datalist = document.getElementById('inline-prompt-suggestions');
    if (!datalist) return;
    datalist.innerHTML = '';
    INLINE_REWRITE_PRESETS.forEach(p => {
      const opt = document.createElement('option');
      opt.value = p.value;
      opt.setAttribute('data-i18n', p.labelKey);
      opt.textContent = t(p.labelKey);
      datalist.appendChild(opt);
    });
    if (window.backend && typeof window.backend.getAvailableSkillsJSON === 'function') {
      try {
        const raw = await window.backend.getAvailableSkillsJSON(filePath || '');
        const skills = raw ? JSON.parse(raw) : [];
        if (Array.isArray(skills)) {
          const skillPrefix = t('askSkillPrefix');
          skills.forEach(s => {
            if (s && s.name && !INLINE_REWRITE_PRESETS.some(p => p.value === '/' + s.name)) {
              const opt = document.createElement('option');
              opt.value = '/' + s.name;
              opt.textContent = `${skillPrefix} ${s.name}${s.description ? ' (' + s.description + ')' : ''}`;
              datalist.appendChild(opt);
            }
          });
        }
      } catch (err) { console.warn('Failed to load available skills for datalist:', err); }
    }
  }

  function openInlinePromptBar(opts) {
    if (typeof window !== 'undefined' && window.backend && !window.backend.queryLLMAsync) {
      showMessage(t('aiBackendUnavailable'), 4000, { important: true });
      return;
    }
    ensureFeature('ai').catch(() => {});
    clearGhostText();
    if (!inlinePromptBarBound || !S.inlinePromptBar) return ensureInlinePromptBarHydrated().then(() => openInlinePromptBarSync(opts));
    return openInlinePromptBarSync(opts);
  }

  function openInlinePromptBarSync(opts) {
    syncInlineDiagramToggleUi();
    if (!S.inlinePromptBar) return;
    const o = opts || {}, isRewrite = o.mode === 'rewrite';
    const coord = typeof floatingBarCoordinator !== 'undefined' ? floatingBarCoordinator : null;
    if (coord) {
      const pre = coord.beforeOpenAsk();
      if (pre.action === 'block') {
        showMessage(t('commandBarHasText'), 4000);
        if (!pre.suspended && S.cliFilterInput && !S.cliFilterInput.disabled) S.cliFilterInput.focus?.();
        return;
      }
      if (pre.action === 'restore-self') {
        if (S.findReplaceBar && !S.findReplaceBar.classList.contains('hidden')) closeFindBar();
        else if (coord.isSuspended('ask')) coord.onFindClosed();
      }
    }
    let keptText = null;
    if (isAskBarOpen() && !o.tabId && !o.target && !o.onSubmit && !o.diagramEdit) {
      const held = S.currentInlinePromptContext;
      if (!held || held.onSubmit || !askBarOutdated(held, isRewrite ? 'rewrite' : 'ask')) { S.inlinePromptInput.focus(); return; }
      keptText = S.inlinePromptInput.value;
    }
    const curTab = o.tabId ? getTab(o.tabId) : getActiveTab();
    if (!curTab) return;
    if (!coord && cliBarHoldsText()) {
      showMessage(t('commandBarHasText'), 4000);
      if (S.cliFilterInput && !S.cliFilterInput.disabled) S.cliFilterInput.focus();
      return;
    }
    if (!isLlmConfigured(false) && o.onSubmit) { isLlmConfigured(true); return; }
    const editor = editorForTab(curTab.id), text = editor ? editor.value : (curTab.content || '');
    const start = editor ? editor.selectionStart : 0, end = editor ? editor.selectionEnd : 0;
    const target = (o.target && typeof o.target.text === 'string')
      ? { kind: o.target.kind || 'selection', text: o.target.text, start: Number.isFinite(o.target.start) ? o.target.start : start, end: Number.isFinite(o.target.end) ? o.target.end : end }
      : resolveAskTarget(text, start, end);
    if (isRewrite && (target.kind === 'note' || target.kind === 'none')) { showMessage(t('aiCorrectionNoText'), 3000); return; }
    const diagramEdit = !isRewrite && !o.onSubmit && o.diagramEdit?.dsl ? o.diagramEdit : null;
    S.currentInlinePromptContext = {
      tabId: curTab.id, target, insertPos: askInsertPos(text, target, end), textAtOpen: text,
      targetRaw: text.substring(target.start, target.end), caret: end, seenStart: start, seenEnd: end,
      recordInstruction: !!o.recordInstruction, onSubmit: typeof o.onSubmit === 'function' ? o.onSubmit : null,
      mode: isRewrite ? 'rewrite' : 'ask', diagramMode: !isRewrite && !o.onSubmit && (!!o.diagramMode || !!diagramEdit), diagramEdit
    };
    if (S.cliFilterBar && !S.cliFilterBar.classList.contains('hidden') && !isCliFilterRunning && !isAiCliGenerating) closeCliFilterBar();
    if (S.findReplaceBar && !S.findReplaceBar.classList.contains('hidden')) {
      if (coord) coord.clearSuspended('ask');
      S.suspendedAskBarForFind = false;
      closeFindBar();
    }
    S.askBarFade?.reset?.();
    if (!isAskBarOpen() && inlinePromptBarA11y) inlinePromptBarA11y.rememberOpener();
    S.inlinePromptBar.classList.remove('hidden');
    coord?.markActive('ask');
    S.barVoice?.refresh?.();
    S.inlinePromptBar.classList.toggle('inline-prompt-rewrite', isRewrite);
    syncInlinePromptBadgeA11y();
    if (!S.liteDownloading) setInlineLiteInstallUi({ active: false, statusText: '' });
    setInlinePromptError(null);
    setInlinePromptConsent(false);
    const draft = askDraft; askDraft = null;
    const draftFits = !!draft && !o.onSubmit && !o.target && !diagramEdit && draft.tabId === curTab.id && draft.mode === (isRewrite ? 'rewrite' : 'ask') && Date.now() - draft.at < ASK_DRAFT_MS;
    S.inlinePromptInput.value = keptText !== null ? keptText : (draftFits ? draft.text : '');
    if (S.inlinePromptInput.value) S.askBarFade?.markTyped?.();
    if (S.inlinePromptTarget) {
      const tip = diagramEdit ? diagramEdit.dsl : target.text;
      S.inlinePromptTarget.textContent = diagramEdit ? (diagramEdit.title ? t('sykiDiagramEditTargetNamed', { title: diagramEdit.title }) : t('sykiDiagramEditTarget')) : askTargetLabel(target);
      S.inlinePromptTarget.title = tip.length > 300 ? tip.substring(0, 300) + '...' : tip;
    }
    if (S.inlinePromptHint) S.inlinePromptHint.textContent = t(isRewrite ? 'rewriteKeysHint' : (o.recordInstruction ? 'askRecordHint' : 'askKeysHint'));
    syncInlinePromptDiagramState();
    if (S.currentInlinePromptContext.diagramMode && S.diagramModelInstalled === null && typeof checkDiagramModelInstalled === 'function') {
      const openedCtx = S.currentInlinePromptContext;
      checkDiagramModelInstalled().then(() => { if (S.currentInlinePromptContext === openedCtx && openedCtx.diagramMode) syncInlinePromptDiagramState(); }).catch(() => {});
    }
    dockPanelBar(S.inlinePromptBar, editor, (target.kind === 'selection' || o.target) ? target.end : start);
    refreshInlinePromptSuggestions(curTab ? curTab.path : '');
    if (!o.quiet) S.inlinePromptInput.focus();
  }

  function syncInlinePromptBadgeA11y() {
    if (!S.inlinePromptBadge) return;
    const held = S.currentInlinePromptContext;
    const isRewrite = !!(held && held.mode === 'rewrite');
    const locked = !!(held && held.onSubmit);
    const label = t(isRewrite ? 'badgeRewrite' : 'badgeAsk');
    S.inlinePromptBadge.textContent = label;
    S.inlinePromptBadge.disabled = locked;
    S.inlinePromptBadge.setAttribute('aria-pressed', isRewrite ? 'true' : 'false');
    if (locked) {
      S.inlinePromptBadge.removeAttribute('title');
      S.inlinePromptBadge.setAttribute('aria-label', label);
    } else {
      const hint = t('inlinePromptBadgeHint');
      S.inlinePromptBadge.title = hint;
      S.inlinePromptBadge.setAttribute('aria-label', label + ', ' + hint);
    }
  }

  function toggleInlinePromptMode() {
    const held = S.currentInlinePromptContext;
    if (!isAskBarOpen() || !held || held.onSubmit) return;
    const newMode = held.mode === 'rewrite' ? 'ask' : 'rewrite';
    const curTab = getTab(held.tabId);
    if (!curTab) return;
    const editor = editorForTab(curTab.id);
    const text = editor ? editor.value : (curTab.content || '');
    let target = held.target;
    if (newMode === 'rewrite') {
      if (target.kind === 'note' || target.kind === 'none') {
        const start = editor ? editor.selectionStart : 0;
        const end = editor ? editor.selectionEnd : 0;
        const resolved = resolveAskTarget(text, start, end);
        if (resolved.kind === 'note' || resolved.kind === 'none') {
          showMessage(t('aiCorrectionNoText'), 3000);
          return;
        }
        target = resolved;
      }
    }
    held.mode = newMode;
    held.target = target;
    const isRewrite = newMode === 'rewrite';
    if (isRewrite) held.diagramMode = false;
    S.inlinePromptBar.classList.toggle('inline-prompt-rewrite', isRewrite);
    syncInlinePromptBadgeA11y();
    if (S.inlinePromptTarget) { S.inlinePromptTarget.textContent = askTargetLabel(target); S.inlinePromptTarget.title = target.text.length > 300 ? target.text.substring(0, 300) + '...' : target.text; }
    if (S.inlinePromptHint) S.inlinePromptHint.textContent = t(isRewrite ? 'rewriteKeysHint' : (held.recordInstruction ? 'askRecordHint' : 'askKeysHint'));
    syncInlinePromptDiagramState();
  }

  function askBarOutdated(held, mode) {
    const tab = getActiveTab();
    if (!tab || held.tabId !== tab.id || held.mode !== mode) return true;
    const editor = editorForTab(tab.id);
    return !!editor && (editor.selectionStart !== held.seenStart || editor.selectionEnd !== held.seenEnd);
  }

  function followAskBarToActiveTab() {
    const held = S.currentInlinePromptContext;
    if (!isAskBarOpen() || !held || held.onSubmit) return;
    const tab = getActiveTab();
    if (!tab || tab.id === held.tabId) return;
    const finish = () => {
      if (S.currentInlinePromptContext === held) closeInlinePromptBar();
    };
    const res = openInlinePromptBar({ mode: held.mode === 'rewrite' ? 'rewrite' : undefined, quiet: true });
    if (res && typeof res.then === 'function') res.then(finish);
    else finish();
  }

  const ASK_DRAFT_MS = 10 * 60 * 1000;
  let askDraft = null;
  function closeAskBarForSettings() {
    const held = S.currentInlinePromptContext;
    const typed = S.inlinePromptInput ? S.inlinePromptInput.value : '';
    closeInlinePromptBar();
    askDraft = (held && !held.onSubmit && typed.trim()) ? { tabId: held.tabId, mode: held.mode, text: typed, at: Date.now() } : null;
  }

  function openAskBarWithPreset(text) {
    const apply = () => {
      if (!S.inlinePromptInput || !isAskBarOpen()) return;
      S.inlinePromptInput.value = text;
      S.askBarFade?.markTyped?.();
    };
    const res = openInlinePromptBar();
    if (res && typeof res.then === 'function') res.then(apply);
    else apply();
  }

  function cliBarHasActiveWork() {
    if (!S.cliFilterBar) return false;
    return !!((typeof isCliFilterRunning !== 'undefined' && isCliFilterRunning) ||
      (typeof isAiCliGenerating !== 'undefined' && isAiCliGenerating) ||
      S.barVoice?.busy?.('cmd') || S.cliBarFade?.isTyped?.() || String(S.cliFilterInput?.value || '').trim());
  }
  function cliBarHoldsText() { return !!(S.cliFilterBar && !S.cliFilterBar.classList.contains('hidden') && cliBarHasActiveWork()); }
  function askBarHasActiveWork() {
    if (!S.inlinePromptBar) return false;
    return !!((typeof askErrorShown !== 'undefined' && askErrorShown) ||
      (typeof askConsentShown !== 'undefined' && askConsentShown) ||
      S.barVoice?.busy?.('ask') || S.askBarFade?.isTyped?.() || String(S.inlinePromptInput?.value || '').trim());
  }
  function askBarHoldsText() { return isAskBarOpen() && askBarHasActiveWork(); }
  const suspendBar = (bar, fade, domId) => {
    if (!bar) return false;
    fade?.cancel?.();
    bar.classList.add('hidden');
    typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout?.notifyClose?.(domId);
    return true;
  };
  const focusEnabled = (el) => { if (el && !el.disabled) el.focus?.(); };
  function suspendAskBar() { if (!suspendBar(S.inlinePromptBar, S.askBarFade, 'inline-prompt-bar')) return false; S.suspendedAskBarForFind = true; return true; }
  function restoreAskBar() {
    S.suspendedAskBarForFind = false;
    if (!S.inlinePromptBar?.classList.contains('hidden') || !S.currentInlinePromptContext) return false;
    S.inlinePromptBar.classList.remove('hidden');
    if (typeof followAskBarToActiveTab === 'function') followAskBarToActiveTab();
    typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout?.recalculate?.();
    focusEnabled(S.inlinePromptInput);
    return true;
  }
  function suspendCliFilterBar() { return suspendBar(S.cliFilterBar, S.cliBarFade, 'cli-filter-bar'); }
  function restoreCliFilterBar() {
    if (!S.cliFilterBar?.classList.contains('hidden')) return false;
    S.cliFilterBar.classList.remove('hidden');
    const activeEd = getActiveEditor();
    if (activeEd) positionCliBar(activeEd);
    else typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout?.recalculate?.();
    focusEnabled(S.cliFilterInput);
    return true;
  }

  function askDestination(modelCfg) {
    const cfg = (modelCfg && typeof modelCfg === 'object') ? modelCfg : (S.config.text || {});
    const baseUrl = String(cfg.baseUrl || '').trim();
    const model = String(cfg.model || '').trim();
    if (!baseUrl || !model || !window.LlmError) return null;
    const host = window.LlmError.hostOf(baseUrl);
    const local = window.LlmError.isLocal(baseUrl);
    const consentKey = /^http:\/\//i.test(baseUrl) ? 'http://' + host : host;
    return { kind: local ? 'local' : 'cloud', host: host, model: model, ollama: local && /:11434$/.test(host), consentKey: consentKey };
  }

  function cloudConsentMap() {
    const c = S.config.general && S.config.general.cloudConsent;
    return (c && typeof c === 'object' && !Array.isArray(c)) ? c : {};
  }

  function cloudConsentGiven(host) {
    const c = cloudConsentMap();
    return Object.prototype.hasOwnProperty.call(c, host) && !!c[host];
  }

  function cloudConsentHosts() {
    const c = cloudConsentMap();
    return Object.keys(c).filter((h) => !!c[h] && h.indexOf('@') === -1).sort();
  }

  function rememberCloudConsent(host) {
    if (!S.config.general) S.config.general = {};
    const old = cloudConsentMap();
    const c = {};
    Object.keys(old).forEach((h) => { if (h.indexOf('@') === -1) c[h] = old[h]; });
    c[host] = new Date().toISOString().slice(0, 10);
    S.config.general.cloudConsent = c;
    return savePersistentConfig(); // a caller that goes on to send (Deep search) waits for the answer to be on disk
  }

  function needsCloudConsent(modelCfg) {
    const dest = askDestination(modelCfg);
    return !!dest && dest.kind === 'cloud' && !cloudConsentGiven(dest.consentKey);
  }

  function updateAskDestination(show) {
    const isPerRequestDiagram = Boolean(
      S.currentInlinePromptContext &&
      S.currentInlinePromptContext.diagramMode &&
      S.currentInlinePromptContext.mode !== 'rewrite' &&
      !S.currentInlinePromptContext.onSubmit
    );
    if (show && isPerRequestDiagram) {
      if (S.inlinePromptDest) {
        S.inlinePromptDest.classList.remove('hidden');
        S.inlinePromptDest.setAttribute('data-kind', 'local');
        if (S.inlinePromptDestText) S.inlinePromptDestText.textContent = t('sykiDiagramDestLocal');
        S.inlinePromptDest.title = t('sykiDiagramDestTitle');
      }
      return;
    }
    const dest = show ? askDestination() : null;
    if (S.inlinePromptDest) S.inlinePromptDest.classList.toggle('hidden', !dest);
    if (!dest || !S.inlinePromptDest) return;
    S.inlinePromptDest.setAttribute('data-kind', dest.kind);
    if (S.inlinePromptDestText) {
      S.inlinePromptDestText.textContent = t(dest.kind === 'cloud' ? 'askDestCloud' : (dest.ollama ? 'askDestLocalOllama' : 'askDestLocalServer'), { model: dest.model });
    }
    S.inlinePromptDest.title = t(dest.kind === 'cloud' ? 'askDestTitleCloud' : 'askDestTitleLocal', { host: dest.host });
  }

  let askConsentShown = false;
  let askConsentShownAt = 0;

  function setInlinePromptConsent(on) {
    askConsentShown = !!on;
    if (S.inlinePromptConsent) S.inlinePromptConsent.classList.toggle('hidden', !on);
    if (on) {
      const dest = askDestination();
      if (S.inlinePromptConsentText) S.inlinePromptConsentText.textContent = t('askConsentText', { host: dest ? dest.host : '' });
      askConsentShownAt = Date.now();
    }
  }

  function allowCloudConsent(evt) {
    if (evt && evt.detail === 0 && Date.now() - askConsentShownAt < 350) return;
    const dest = askDestination();
    if (dest && dest.kind === 'cloud') rememberCloudConsent(dest.consentKey);
    setInlinePromptConsent(false);
    executeInlinePromptQuery();
  }

  function declineCloudConsent() {
    setInlinePromptConsent(false);
    S.inlinePromptInput?.focus();
  }

  function renderCloudConsentRow() {
    const row = document.getElementById('cfg-cloud-consent-row');
    const list = document.getElementById('cfg-cloud-consent-hosts');
    if (!row || !list) return;
    const hosts = cloudConsentHosts();
    row.classList.toggle('hidden', hosts.length === 0);
    list.textContent = hosts.join(', ');
  }

  function setInlinePromptSetupState(needed) {
    if (S.inlinePromptSetup) S.inlinePromptSetup.classList.toggle('hidden', !needed);
    if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = !!needed;
  }

  function aiChoiceNeeded() {
    if (S.aiChoiceDismissedForSession) return false;
    if (window.FirstRun) return !!window.FirstRun.shouldOfferAiChoice(S.config.general, S.config.text);
    if (S.config.general && S.config.general.aiChoiceMade) return false;
    const tcfg = S.config.text || {};
    return !String(tcfg.baseUrl || '').trim() && !String(tcfg.model || '').trim() && !String(tcfg.apiKey || '').trim();
  }

  function setInlinePromptChoiceState(on) {
    if (S.inlinePromptChoice) S.inlinePromptChoice.classList.toggle('hidden', !on);
  }

  function markAiChoiceMade() {
    S.aiChoiceDismissedForSession = true;
    setInlinePromptChoiceState(false);
    if (!S.config.general || S.config.general.aiChoiceMade === true) return;
    S.config.general.aiChoiceMade = true;
    savePersistentConfig();
  }

  const LOCAL_OR_UNSET_TEXT_PROVIDERS = new Set(['', 'custom', 'syki-lite', 'ollama', 'lmstudio']);

  function isTextModelUnset() {
    const textCfg = S.config && S.config.text;
    if (window.FirstRun && typeof window.FirstRun.isDefaultTextModel === 'function') return window.FirstRun.isDefaultTextModel(textCfg);
    if (!textCfg || typeof textCfg !== 'object') return true;
    return !String(textCfg.baseUrl || '').trim()
      && !String(textCfg.model || '').trim()
      && !String(textCfg.apiKey || '').trim();
  }

  function syncCloudQuickPickChips(providerValue) {
    const strip = document.getElementById('ai-cloud-quick-picks');
    if (!strip) return;
    const activeProv = String(providerValue || '').trim();
    strip.querySelectorAll('.ai-cloud-chip[data-provider]').forEach((chip) => {
      const matched = chip.getAttribute('data-provider') === activeProv;
      chip.classList.toggle('active', matched);
      chip.setAttribute('aria-pressed', matched ? 'true' : 'false');
    });
  }

  function setAiSetupIntentUi(intent) {
    const banner = document.getElementById('ai-setup-intent-banner');
    const strip = document.getElementById('ai-cloud-quick-picks');
    if (banner) {
      if (intent === 'local' || intent === 'cloud') {
        const key = intent === 'local' ? 'aiSetupBannerLocal' : 'aiSetupBannerCloud';
        banner.setAttribute('data-i18n', key);
        banner.textContent = t(key);
        banner.classList.remove('hidden');
      } else {
        banner.removeAttribute('data-i18n');
        banner.textContent = '';
        banner.classList.add('hidden');
      }
    }
    if (strip) {
      const showCloud = intent === 'cloud';
      strip.classList.toggle('hidden', !showCloud);
      if (showCloud) {
        const provSel = document.getElementById('cfg-text-provider');
        syncCloudQuickPickChips(provSel ? provSel.value : '');
      } else syncCloudQuickPickChips('');
    }
  }

  async function openAiModelsSettings(part) {
    closeAskBarForSettings();
    const unset = isTextModelUnset();
    const openOpts = (unset && part === 'local')
      ? {
          beforeBaseline: () => {
            const provSel = document.getElementById('cfg-text-provider');
            if (provSel) {
              provSel.value = 'ollama';
              provSel.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
        }
      : undefined;
    await openSettings('model', openOpts);
    const provSel = document.getElementById('cfg-text-provider');
    if (part === 'local' && typeof refreshLiteLocalUi === 'function') refreshLiteLocalUi();
    if (unset && part === 'local') {
      setAiSetupIntentUi('local');
    } else if (unset && part === 'cloud') {
      setAiSetupIntentUi('cloud');
    } else setAiSetupIntentUi(null);
    const anchor = (part === 'local' || part === 'cloud')
      ? ((provSel && provSel.closest && provSel.closest('.ai-frame-card')) || provSel || document.getElementById('cfg-base-url'))
      : document.getElementById('cfg-base-url');
    if (anchor) {
      for (let n = anchor; n; n = n.parentElement) if (n.tagName === 'DETAILS') n.open = true;
      const block = (anchor.classList && anchor.classList.contains('ai-frame-card'))
        ? anchor
        : (anchor.parentElement ? anchor.parentElement : anchor);
      if (typeof block.scrollIntoView === 'function') block.scrollIntoView({ block: 'start' });
    }
    setTimeout(() => {
      if (unset && part === 'local') {
        const fetchBtn = document.getElementById('btn-fetch-models');
        if (fetchBtn) {
          fetchBtn.focus({ preventScroll: true });
          return;
        }
      }
      if (unset && part === 'cloud') {
        const firstChip = document.querySelector('#ai-cloud-quick-picks .ai-cloud-chip');
        if (firstChip) {
          firstChip.focus({ preventScroll: true });
          return;
        }
      }
      let targetId = 'cfg-base-url';
      if (part === 'local') targetId = 'cfg-text-provider'; else if (part === 'cloud') {
        const curProv = provSel ? String(provSel.value || '').trim() : '';
        targetId = LOCAL_OR_UNSET_TEXT_PROVIDERS.has(curProv) ? 'cfg-text-provider' : 'cfg-api-key';
      }
      const field = document.getElementById(targetId);
      if (field) field.focus({ preventScroll: true });
    }, 80);
  }

  function describeLlmFailure(errorText, cfg) {
    const rawErr = String(errorText == null ? '' : errorText);
    if (rawErr.startsWith(SYKI_DIAGRAM_COMPILE_ERROR_PREFIX)) {
      const rawDetail = rawErr.slice(SYKI_DIAGRAM_COMPILE_ERROR_PREFIX.length);
      return {
        kind: 'diagram_compile',
        summary: t('sykiDiagramErrCompile'),
        detail: window.LlmError ? window.LlmError.oneLine(redactLlmSecrets(rawDetail), 300) : rawDetail
      };
    }
    if (isSykiDiagramConfig(cfg)) {
      if (errorText === t('llmEmptyAnswer')) {
        return {
          kind: 'diagram_compile',
          summary: t('sykiDiagramErrCompile'),
          detail: errorText
        };
      }
      const info = window.LlmError ? window.LlmError.classify(errorText) : { kind: 'other', status: null };
      return {
        kind: info.kind === 'other' ? 'diagram_runtime' : info.kind,
        summary: t('sykiDiagramErrRuntime'),
        detail: window.LlmError ? window.LlmError.oneLine(redactLlmSecrets(errorText), 300) : rawErr
      };
    }
    if (errorText === t('llmEmptyAnswer')) return { kind: 'empty', summary: errorText, detail: errorText };
    const info = window.LlmError ? window.LlmError.classify(errorText) : { kind: 'other', status: null };
    const model = cfg || S.config.text;
    const baseUrl = (model && model.baseUrl) || '';
    const local = window.LlmError ? window.LlmError.isLocal(baseUrl) : true;
    const keys = {
      conn: local ? 'llmErrConnLocal' : 'llmErrConnCloud',
      auth: 'llmErrAuth',
      model: 'llmErrModel',
      timeout: 'llmErrTimeout',
      rate: 'llmErrRate',
      server: 'llmErrServer',
      other: 'llmErrOther'
    };
    const target = (window.LlmError ? window.LlmError.hostOf(baseUrl) : baseUrl) || 'localhost:11434';
    return {
      kind: info.kind,
      summary: t(keys[info.kind] || 'llmErrOther', { target: target, model: (model && model.model) || '', status: info.status || '' }),
      detail: window.LlmError ? window.LlmError.oneLine(redactLlmSecrets(errorText), 300) : String(errorText || '')
    };
  }

  let askErrorShown = false;
  let askErrorPiiFailClosed = false;
  function setInlinePromptError(failure) {
    askErrorShown = !!failure;
    askErrorPiiFailClosed = !!(failure && failure.isPiiFailClosed);
    if (!S.inlinePromptError) return;
    S.inlinePromptError.classList.toggle('hidden', !failure);
    if (failure) {
      setInlinePromptChoiceState(false); // a failure is shown alone, never next to the one-time choice
      if (S.inlinePromptErrorText) S.inlinePromptErrorText.textContent = failure.summary;
      const detailText = failure.detail || '';
      if (S.inlinePromptErrorDetail) S.inlinePromptErrorDetail.textContent = detailText;
      if (S.inlinePromptErrorDetails) {
        S.inlinePromptErrorDetails.open = false;
        S.inlinePromptErrorDetails.classList.toggle('hidden', !detailText);
      }
      if (S.btnInlinePromptErrorSettings) {
        S.btnInlinePromptErrorSettings.textContent = askErrorPiiFailClosed
          ? t('piiOpenPrivacyDetectorBtn')
          : t('askErrSettings');
      }
    } else {
      if (S.inlinePromptErrorDetails) S.inlinePromptErrorDetails.classList.remove('hidden');
      if (S.btnInlinePromptErrorSettings) S.btnInlinePromptErrorSettings.textContent = t('askErrSettings');
    }
  }

  function askFailureToast(f, failure) {
    const what = String(f.instruction || (f.target && f.target.text) || '').replace(/\s+/g, ' ').trim();
    if (!what) return failure.summary;
    return t('askFailedNamed', { request: what.length > 40 ? what.substring(0, 40) + '...' : what, summary: failure.summary });
  }

  function showAskFailure(f) {
    const failure = describeLlmFailure(f.errorText, f.llmCfg);
    if (f.tabId !== getTabIdForEditor(getActiveEditor()) || isAskBarOpen()) {
      showMessage(askFailureToast(f, failure), 7000, { important: true });
      return true;
    }
    const editor = editorForTab(f.tabId);
    let target = f.target;
    if (editor && target && editor.value.substring(target.start, target.end).trim() !== target.text) {
      const at = target.text ? nearestOccurrence(editor.value, target.text, target.start) : -1;
      target = at === -1 ? null : { kind: target.kind, text: target.text, start: at, end: at + target.text.length };
    }
    const sameText = !!(editor && target);
    const reopenOpts = sameText
      ? { tabId: f.tabId, target: target, mode: f.mode === 'rewrite' ? 'rewrite' : undefined }
      : {};
    if ((f.diagramMode || f.diagramEdit) && f.mode !== 'rewrite') { reopenOpts.diagramMode = true; if (f.diagramEdit) reopenOpts.diagramEdit = f.diagramEdit; }
    const applyFailure = () => {
      if (!isAskBarOpen()) {
        showMessage(askFailureToast(f, failure), 7000, { important: true });
        return;
      }
      S.inlinePromptInput.value = f.instruction || '';
      setInlinePromptError(failure);
      S.inlinePromptInput.focus();
      const end = S.inlinePromptInput.value.length;
      try { S.inlinePromptInput.setSelectionRange(end, end); } catch (e) { /* not a text field in some tests */ }
    };
    const res = openInlinePromptBar(reopenOpts);
    if (res && typeof res.then === 'function') res.then(applyFailure);
    else applyFailure();
    return true;
  }

  function closeInlinePromptBar() {
    S.suspendedAskBarForFind = false;
    typeof floatingBarCoordinator !== 'undefined' && floatingBarCoordinator?.markClosed('ask');
    S.barVoice?.cancel('ask'); // Esc / closing: the recording and an answer on its way are thrown away
    S.askBarFade?.cancel();
    setInlinePromptConsent(false);
    if (S.inlinePromptDiagramSetup) S.inlinePromptDiagramSetup.classList.add('hidden');
    if (S.inlinePromptDiagramScope) S.inlinePromptDiagramScope.classList.add('hidden');
    if (S.inlinePromptBar) S.inlinePromptBar.classList.add('hidden');
    typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout?.notifyClose?.('inline-prompt-bar');
    S.currentInlinePromptContext = null;
    syncInlineDiagramToggleUi();
    if (inlinePromptBarA11y) inlinePromptBarA11y.restoreFocus(() => getActiveEditor()); else {
      const editor = getActiveEditor();
      if (editor) editor.focus();
    }
  }

  async function executeInlinePromptQuery(overrideOpts) {
    if (!S.currentInlinePromptContext) return;
    if (S.isInlinePromptSubmitting) return;
    S.isInlinePromptSubmitting = true;
    const _prevSendDisabled = S.btnInlinePromptSend ? !!S.btnInlinePromptSend.disabled : false;
    const _prevRetryDisabled = S.btnInlinePromptRetry ? !!S.btnInlinePromptRetry.disabled : false;
    let _keepSendDisabled = false;
    if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = true;
    if (S.btnInlinePromptRetry) S.btnInlinePromptRetry.disabled = true;
    try {
    await ensureFeature('ai');
    const ctx = S.currentInlinePromptContext;
    const bypassIntentRouter = !!(overrideOpts && typeof overrideOpts === 'object' && overrideOpts.bypassIntentRouter === true) || !!ctx.bypassIntentRouter;
    const rawInstruction = S.inlinePromptInput.value.trim();
    let instruction = rawInstruction;
    let isDiagramRoute = false;
    let routedIntentMeta = null;
    const originalCtxSnapshot = {
      tabId: ctx.tabId,
      target: ctx.target ? Object.assign({}, ctx.target) : null,
      insertPos: ctx.insertPos,
      textAtOpen: ctx.textAtOpen,
      targetRaw: ctx.targetRaw,
      caret: ctx.caret,
      seenStart: ctx.seenStart,
      seenEnd: ctx.seenEnd,
      recordInstruction: !!ctx.recordInstruction,
      onSubmit: ctx.onSubmit || null,
      mode: 'ask',
      diagramMode: false,
      bypassIntentRouter: true
    };
    const runIntentOverride = (historyId, routedFrom, undoFn) => {
      if (typeof undoFn === 'function') {
        try { undoFn(); } catch (e) { console.warn('Intent override undo failed:', e); }
      }
      if (window.IntentRouter && typeof window.IntentRouter.recordCorrection === 'function') {
        window.IntentRouter.recordCorrection(historyId, 'ask_ai', {
          text: rawInstruction,
          route: routedFrom
        });
      }
      S.currentInlinePromptContext = Object.assign({}, originalCtxSnapshot, {
        target: originalCtxSnapshot.target ? Object.assign({}, originalCtxSnapshot.target) : null
      });
      if (S.inlinePromptInput) S.inlinePromptInput.value = rawInstruction;
      executeInlinePromptQuery({ bypassIntentRouter: true });
    };
    const forceSykiDiagram = !ctx.onSubmit && ctx.mode !== 'rewrite' && Boolean(ctx.diagramMode);
    if (forceSykiDiagram) isDiagramRoute = true;
    const curTab = getTab(ctx.tabId);
    if (!curTab) {
      closeInlinePromptBar();
      return;
    }
    const skillMatch = instruction.match(/^[/@]([a-zA-Z0-9_\-]+)(?:\s+([\s\S]*))?$/);
    if (skillMatch) {
      const commandPrefix = skillMatch[0].charAt(0);
      const skillName = skillMatch[1];
      const userPrompt = (skillMatch[2] || '').trim();
      const targetHint = (ctx.target && ctx.target.text) || '';
      const isJaCommand = isJapanesePromptContext(`${targetHint}\n${userPrompt}`);
      const preset = INLINE_REWRITE_PRESETS.find(p => p.value === '/' + skillName);
      if (preset) {
        const presetInstruction = resolveInlineRewritePresetInstruction(preset, isJaCommand);
        instruction = userPrompt
          ? (isJaCommand
            ? `${presetInstruction}\n\n【追加指示】: ${userPrompt}`
            : `${presetInstruction}\n\n[Additional Instruction]: ${userPrompt}`)
          : presetInstruction;
      } else {
        let skillInstruction = '';
        if (window.backend && typeof window.backend.getSkillInstruction === 'function') {
          try {
            skillInstruction = await window.backend.getSkillInstruction(curTab.path || '', skillName);
          } catch (e) { console.warn('Skill instruction load failed:', e); }
        }
        if (skillInstruction) {
          if (userPrompt) {
            instruction = isJaCommand
              ? `【スキル: ${skillName}】\n${skillInstruction}\n\n【指示】:\n${userPrompt}`
              : `[Skill: ${skillName}]\n${skillInstruction}\n\n[Instruction]:\n${userPrompt}`;
          } else {
            instruction = isJaCommand
              ? `【スキル: ${skillName}】\n${skillInstruction}`
              : `[Skill: ${skillName}]\n${skillInstruction}`;
          }
        } else {
          showMessage(t('askUnknownCommand', { command: `${commandPrefix}${skillName}` }), 4000, { important: true });
          if (S.inlinePromptInput && typeof S.inlinePromptInput.focus === 'function') S.inlinePromptInput.focus();
          return;
        }
      }
    }
    if (!bypassIntentRouter && !forceSykiDiagram && !ctx.onSubmit && ctx.mode !== 'rewrite' && !skillMatch && rawInstruction && window.IntentRouter) {
      const routerEnabled = !!(S.config && S.config.action && S.config.action.enabled !== false && S.config.action.intentRouter !== false);
      if (routerEnabled) {
        const uiState = {
          source: (Date.now() - S.lastInlineBarVoiceAt < 8000) ? 'bar_voice' : 'bar_text',
          hasSelection: !!(ctx.target && ctx.target.kind === 'selection'),
          selectionChars: (ctx.target && ctx.target.text) ? ctx.target.text.length : 0,
          selectionPreview: (ctx.target && ctx.target.kind === 'selection') ? ctx.target.text.slice(0, 60) : '',
          activeFile: curTab.title || '',
          hasEditorContent: !!((typeof syncTabContent === 'function' ? syncTabContent(curTab) : (curTab.content || '')).trim()),
          rightPane: S.isSplitMode ? S.secondaryViewMode : 'closed',
          agentRunning: !!(btnAgentSide && btnAgentSide.classList.contains('has-running'))
        };
        const routed = await window.IntentRouter.routeIntent({
          input: rawInstruction,
          uiState,
          enabled: true,
          queryDecision: queryDecisionModel,
          timeoutMs: 2500,
          stripSecrets: window.SecretStrip ? window.SecretStrip.stripURLSecrets : undefined
        });
        if (routed.route === 'search_semantic' || routed.route === 'search_grep') {
          closeInlinePromptBar();
          const wb = ensureSearchWorkbench();
          const canMeaning = routed.route === 'search_semantic' && !!(S.config && S.config.semantic && S.config.semantic.enabled);
          if (wb) wb.openForRpc({ mode: canMeaning ? 'meaning' : 'exact', query: routed.query || rawInstruction });
          showMessage(t(canMeaning ? 'intentRoutedSearchSemantic' : 'intentRoutedSearchGrep'), 0, {
            tag: 'search-route-override',
            action: {
              label: t('intentOverrideAskAi'),
              onClick: () => runIntentOverride(routed.historyId, routed.route, () => {
                if (wb && typeof wb.close === 'function') wb.close();
              })
            }
          });
          return;
        }
        if (routed.route === 'send_agent') {
          const wasAgentOpen = S.isSplitMode && S.secondaryViewMode === 'agent';
          closeInlinePromptBar();
          await openAgentPane({ pendingPrompt: rawInstruction });
          const ctrl = ensureAgentController();
          const activeSession = ctrl && typeof ctrl.getActiveSession === 'function' ? ctrl.getActiveSession() : null;
          const hasActiveSession = !!(activeSession && activeSession.running);
          const undoAgent = () => {
            if (ctrl && typeof ctrl.clearPendingPrompt === 'function') ctrl.clearPendingPrompt();
            if (!wasAgentOpen && S.isSplitMode && S.secondaryViewMode === 'agent' && typeof closeSecondaryPane === 'function') closeSecondaryPane();
          };
          if (hasActiveSession) {
            showMessage(t('intentRoutedSendAgent'), 0, {
              actions: [
                {
                  label: t('intentSendToAgentConfirm'),
                  onClick: () => {
                    if (ctrl && typeof ctrl.sendTextToActive === 'function') ctrl.sendTextToActive(rawInstruction);
                  }
                },
                {
                  label: t('intentOverrideAskAi'),
                  secondary: true,
                  onClick: () => runIntentOverride(routed.historyId, routed.route, undoAgent)
                }
              ]
            });
          } else {
            showMessage(t('intentRoutedSendAgentNoSession'), 0, {
              actions: [
                {
                  label: t('intentCopyPrompt'),
                  onClick: () => {
                    if (typeof copyTextToClipboard === 'function') copyTextToClipboard(rawInstruction); else if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                      navigator.clipboard.writeText(rawInstruction).catch(() => {});
                    }
                  }
                },
                {
                  label: t('intentOverrideAskAi'),
                  secondary: true,
                  onClick: () => runIntentOverride(routed.historyId, routed.route, undoAgent)
                }
              ]
            });
          }
          return;
        }
        if (routed.route === 'run_cli') {
          closeInlinePromptBar();
          await openCommandBar('ai');
          if (S.cliFilterInput) {
            S.cliFilterInput.value = rawInstruction;
            S.cliBarFade?.markTyped?.();
            if (typeof S.cliFilterInput.focus === 'function') S.cliFilterInput.focus();
          }
          showMessage(t('intentRoutedRunCli'), 0, {
            action: {
              label: t('intentOverrideAskAi'),
              onClick: () => runIntentOverride(routed.historyId, routed.route, () => {
                if (typeof closeCliFilterBar === 'function') closeCliFilterBar();
              })
            }
          });
          return;
        }
        if (routed.route === 'infographic') {
          closeInlinePromptBar();
          const imgReqId = await generateImageFromMermaid();
          if (!imgReqId) return;
          showMessage(t('intentRoutedInfographic'), 0, {
            action: {
              label: t('intentOverrideAskAi'),
              onClick: () => runIntentOverride(routed.historyId, routed.route, () => {
                if (imgReqId && typeof cancelImageRead === 'function') {
                  cancelImageRead(imgReqId, { silent: true });
                }
              })
            }
          });
          return;
        }
        if (routed.route === 'edit_note' && ctx.target && ctx.target.kind !== 'note' && ctx.target.kind !== 'none' && ctx.target.text) {
          ctx.mode = 'rewrite';
          routedIntentMeta = { route: 'edit_note', historyId: routed.historyId };
        } else if (routed.route === 'diagram') {
          isDiagramRoute = true;
          routedIntentMeta = { route: 'diagram', historyId: routed.historyId };
          const targetHint = (ctx.target && ctx.target.text) || '';
          const isJaDiagram = isJapanesePromptContext(`${targetHint}\n${rawInstruction}`);
          instruction = isJaDiagram
            ? `Mermaid図（flowchart / sequenceDiagram / erDiagram 等）で簡潔に図解してください。コードブロック \`\`\`mermaid ... \`\`\` を含めてください。\n\n${rawInstruction}`
            : `Create a concise Mermaid diagram (such as flowchart, sequenceDiagram, or erDiagram) illustrating the request. Include a \`\`\`mermaid ... \`\`\` code block.\n\n${rawInstruction}`;
        }
      }
    }
    if (forceSykiDiagram) {
      if (S.diagramDownloading) return;
      const diagramReady = await checkDiagramModelInstalled();
      if (!diagramReady) {
        syncInlinePromptDiagramState();
        if (S.btnInlineDiagramInstall && !S.btnInlineDiagramInstall.classList.contains('hidden')) S.btnInlineDiagramInstall.focus();
        return;
      }
    }
    if (!ctx.onSubmit && !forceSykiDiagram && !isLlmConfigured(false)) {
      if (S.liteDownloading) return;
      if (bypassIntentRouter && typeof S.inlinePromptBar !== 'undefined' && S.inlinePromptBar) S.inlinePromptBar.classList.remove('hidden');
      setInlinePromptChoiceState(false);
      setInlinePromptSetupState(true);
      _keepSendDisabled = true;
      if (S.btnInlinePromptSetup) S.btnInlinePromptSetup.focus();
      return;
    }
    if (!ctx.onSubmit && !refreshAskContext(ctx, curTab)) {
      closeInlinePromptBar();
      showMessage(t('askTargetMoved'), 5000);
      return;
    }
    if ((instruction || ctx.target.text) && S.config.general && S.config.general.aiChoiceMade !== true) markAiChoiceMade();
    if (ctx.onSubmit) {
      if (!instruction) {
        S.inlinePromptInput.focus();
        return;
      }
      closeInlinePromptBar();
      try {
        ctx.onSubmit(instruction, {
          tabId: ctx.tabId,
          target: ctx.target,
          insertPos: ctx.insertPos,
          recordInstruction: ctx.recordInstruction
        });
      } catch (e) { console.warn('Ask bar onSubmit failed:', e); }
      return;
    }
    const targetText = ctx.target.text;
    if (!instruction && !targetText) {
      closeInlinePromptBar();
      return;
    }
    if (!forceSykiDiagram && needsCloudConsent()) {
      if (bypassIntentRouter && typeof S.inlinePromptBar !== 'undefined' && S.inlinePromptBar) S.inlinePromptBar.classList.remove('hidden');
      setInlinePromptConsent(true);
      S.btnInlinePromptConsentAllow?.focus();
      return;
    }
    if (ctx.mode === 'rewrite') {
      let rewriteScrapDir = '';
      if (!curTab.path && window.backend && typeof window.backend.getScrapDir === 'function') {
        try { rewriteScrapDir = (await window.backend.getScrapDir()) || ''; } catch (e) { /* no folder: reported when the answer arrives */ }
      }
      const editor = editorForTab(curTab.id);
      if (!editor) { // the tab isn't on screen: nothing to replace in place - and the person is told, not left with a bar that just closed
        closeInlinePromptBar();
        showMessage(t('askTargetMoved'), 5000);
        return;
      }
      const isJa = isJapanesePromptContext(targetText);
      const effectiveInstruction = instruction || t('rewriteDefaultInstruction');
      const rawPromptPayload = isJa
        ? `以下のテキストを、次の指示に沿って自然に書き直し、書き直した後のテキストのみを出力してください。挨拶・解説・前置き・引用符などは一切含めず、書き直した本文のみを直接出力してください。\n\n【指示】:\n${effectiveInstruction}\n\n【対象テキスト】:\n${targetText}`
        : `Rewrite the following text according to the instruction below. Output ONLY the rewritten text, with no greetings, explanations, or conversational filler.\n\n[Instruction]:\n${effectiveInstruction}\n\n[Text]:\n${targetText}`;
      const routedRewrite = await resolveRoutedTextModelAsync({
        inputText: targetText,
        instruction: effectiveInstruction,
        opKind: 'rewrite',
        promptPayload: rawPromptPayload
      });
      const rewriteSlot = resolveSlotForCfg(routedRewrite.cfg);
      const nerveApplied = await applyNerveRoutingToPrompt({
        op: 'rewrite',
        tabPath: curTab.path || '',
        instruction: effectiveInstruction,
        targetText,
        promptPayload: routedRewrite.prompt,
        explicitSlot: routedRewrite.by === 'syki-decision' ? rewriteSlot : undefined,
        defaultSlot: rewriteSlot,
      });
      const piiRewrite = await preparePromptWithPiiMaskAsync(nerveApplied.promptPayload, routedRewrite.cfg, {
        suppressFailClosedToast: true
      });
      if (piiRewrite.cancelled) {
        if (piiRewrite.failClosed) {
          setInlinePromptError({
            summary: piiRewrite.noticeMsg || t('piiFailClosedNotice', { reason: piiRewrite.error || t('errCodePiiInferenceFailed') }),
            detail: piiRewrite.detail || '',
            isPiiFailClosed: true
          });
        }
        return;
      }
      closeInlinePromptBar();
      const promptPayload = piiRewrite.prompt;
      const reqId = genReqId('rewrite_');
      const anchorId = `[${uniqueAnchorLabel(curTab.id, t('aiCorrectingAnchor'))}]`;
      const span = trimmedSpan(editor.value, ctx.target.start, ctx.target.end);
      const originalText = editor.value.substring(span.start, span.end);
      if (holdsWaitingAnchor(curTab.id, originalText)) { showMessage(t('rewriteOverWaiting'), 5000); return; }
      const baseline = { content: editor.value, dirty: !!curTab.isDirty };
      const preRewriteTitle = (curTab.isAutoTitle && !curTab.path && window.NoteTitle ? window.NoteTitle.deriveTitle(baseline.content) : '') || curTab.title || 'untitled';
      insertTransientLlmAnchor(editor, curTab, span.start, span.end, anchorId);
      let landedRewriteText = null;
      const isRoutedEditNote = !!(routedIntentMeta && routedIntentMeta.route === 'edit_note');
      registerPendingLLMRequest(reqId, {
        tabId: curTab.id,
        tabPath: curTab.path || '',
        tabTitle: preRewriteTitle,
        tabEncoding: curTab.encoding || 'UTF-8',
        scrapDir: rewriteScrapDir,
        anchorId: anchorId,
        originalText: originalText,
        instruction: instruction,
        prompt: promptPayload,
        piiMappings: piiRewrite.mappings,
        piiSummary: piiRewrite.piiSummary || null,
        targetKind: ctx.target.kind,
        baseline: baseline,
        persistRestore: originalText,
        isRewrite: true,
        keepInteractiveToast: isRoutedEditNote,
        onResultApplied: isRoutedEditNote ? (text) => { landedRewriteText = text; } : undefined,
        injectedNerves: nerveApplied.injectedNerves,
        nerveVersion: nerveApplied.nerveVersion,
        slot: nerveApplied.slot,
        onFailure: (errorText) => showAskFailure({
          tabId: curTab.id, mode: 'rewrite', target: { kind: ctx.target.kind, text: originalText, start: span.start, end: span.end }, instruction: instruction, errorText: errorText
        })
      });
      updateLLMIndicator();
      if (isRoutedEditNote) {
        const editHistoryId = routedIntentMeta.historyId;
        showMessage(t('intentRoutedEditNote'), 0, {
          action: {
            label: t('intentOverrideAskAi'),
            onClick: () => runIntentOverride(editHistoryId, 'edit_note', () => {
              const cancelled = typeof cancelRewriteRequest === 'function' ? cancelRewriteRequest(reqId, { silent: true }) : false;
              if (!cancelled && typeof landedRewriteText === 'string' && landedRewriteText && typeof applyAnchorReplacement === 'function') applyAnchorReplacement(curTab.id, landedRewriteText, originalText, baseline);
              const ed = editorForTab(curTab.id);
              if (ed && typeof ed.setSelectionRange === 'function') {
                const restoreStart = span.start;
                const restoreEnd = span.start + originalText.length;
                if (ed.value.substring(restoreStart, restoreEnd) === originalText) ed.setSelectionRange(restoreStart, restoreEnd);
              }
            })
          }
        });
      } else showMessage(t('rewriteInProgress'), 3000);
      if (window.backend && window.backend.queryLLMAsync) window.backend.queryLLMAsync(reqId, promptPayload, JSON.stringify(routedRewrite.cfg)); else {
        setTimeout(() => {
          window.__onLLMResult(reqId, targetText, '');
        }, 1500);
      }
      return;
    }
    let finalPrompt = targetText;
    if (instruction && targetText) {
      const isJaAsk = isJapanesePromptContext(`${targetText}\n${instruction}`);
      finalPrompt = isJaAsk
        ? `【指示】:\n${instruction}\n\n【対象テキスト】:\n${targetText}`
        : `[Instruction]:\n${instruction}\n\n[Text]:\n${targetText}`;
    } else if (instruction) {
      finalPrompt = instruction;
    }
    const displayInstruction = rawInstruction || instruction;
    const shortInstruction = displayInstruction ? displayInstruction.substring(0, 20) : (S.config.general && S.config.general.language === 'ja' ? '処理中' : 'Processing');
    const anchorLabel = `[${uniqueAnchorLabel(curTab.id, t('aiGeneratingAnchor', { instruction: shortInstruction }))}]`;
    const onOwnLine = ctx.target.kind === 'note' || ctx.target.kind === 'none';
    let anchorText = onOwnLine ? `${anchorLabel}\n` : `\n\n${anchorLabel}\n`;
    let wrapResult = onOwnLine ? (answer) => `${answer}\n` : (answer) => `\n\n${answer}\n`;
    const wrapError = (message) => wrapResult(`[${t('llmError')}${message}]`);
    const wantsSykiDiagram = forceSykiDiagram || (isDiagramRoute && Boolean(S.config && S.config.general && S.config.general.sykiDiagramEnabled === true));
    if (wantsSykiDiagram && S.diagramModelInstalled === null && typeof checkDiagramModelInstalled === 'function') await checkDiagramModelInstalled();
    const useSykiDiagram = wantsSykiDiagram && S.diagramModelInstalled === true;
    const editor = editorForTab(curTab.id), liveBeforeEdit = editor ? editor.value : (curTab.content || '');
    let askPromptToSend = finalPrompt, askCfgToSend = null, askPiiMappings = [], askPiiSummary = null, askInjectedNerves = [], askNerveVersion = null, askSlotName = '', diagTask = null;
    if (useSykiDiagram && window.SykiDiagram) {
      diagTask = window.SykiDiagram.prepareDiagramTask({ tabId: curTab.id, ctx, rawInstruction, targetText, liveText: liveBeforeEdit, flowDirection: S.config.general?.mermaidFlowDirection, forceSykiDiagram });
      if (!diagTask.ok) { if (diagTask.reason === 'diagram_not_found') showMessage(t('sykiDiagramErrCompile'), 4000); S.inlinePromptInput?.focus?.(); return; }
      askPromptToSend = diagTask.prompt; askCfgToSend = diagTask.cfg; askSlotName = 'syki-diagram';
    } else {
      const routedAsk = await resolveRoutedTextModelAsync({
        inputText: targetText,
        instruction,
        opKind: isDiagramRoute ? 'mermaid' : 'ask',
        promptPayload: finalPrompt
      });
      const askSlot = resolveSlotForCfg(routedAsk.cfg);
      const nerveAppliedAsk = await applyNerveRoutingToPrompt({
        op: isDiagramRoute ? 'mermaid' : 'ask',
        tabPath: curTab.path || '',
        instruction,
        targetText,
        promptPayload: routedAsk.prompt,
        explicitSlot: routedAsk.by === 'syki-decision' ? askSlot : undefined,
        defaultSlot: askSlot,
      });
      const piiAsk = await preparePromptWithPiiMaskAsync(nerveAppliedAsk.promptPayload, routedAsk.cfg, {
        suppressFailClosedToast: true
      });
      if (piiAsk.cancelled) {
        if (piiAsk.failClosed) {
          setInlinePromptError({
            summary: piiAsk.noticeMsg || t('piiFailClosedNotice', { reason: piiAsk.error || t('errCodePiiInferenceFailed') }),
            detail: piiAsk.detail || '',
            isPiiFailClosed: true
          });
        }
        return;
      }
      askPromptToSend = piiAsk.prompt;
      askCfgToSend = routedAsk.cfg;
      askPiiMappings = piiAsk.mappings;
      askPiiSummary = piiAsk.piiSummary || null;
      askInjectedNerves = nerveAppliedAsk.injectedNerves;
      askNerveVersion = nerveAppliedAsk.nerveVersion;
      askSlotName = nerveAppliedAsk.slot;
    }
    const baseline = { content: liveBeforeEdit, dirty: !!curTab.isDirty };
    const editRange = diagTask?.replaceRange, cancelReplacement = diagTask?.cancelReplacement || '';
    if (editRange) { anchorText = anchorLabel; wrapResult = (a) => a; }
    if (editor) {
      if (editRange) insertTransientLlmAnchor(editor, curTab, editRange.start, editRange.end, anchorText);
      else { const p = Math.min(ctx.insertPos, editor.value.length); editor.setSelectionRange(p, p); insertTextWithUndo(anchorText, editor, { transient: true }); curTab.content = editor.value; }
    } else {
      const s = editRange ? editRange.start : Math.min(ctx.insertPos, liveBeforeEdit.length), e = editRange ? editRange.end : s;
      curTab.content = liveBeforeEdit.substring(0, s) + anchorText + liveBeforeEdit.substring(e);
      if (tabUndoHistory?.applyTransientEdit) { if (tabUndoHistory.getLastText(curTab.id) === undefined) tabUndoHistory.syncBaseline(curTab.id, liveBeforeEdit); tabUndoHistory.applyTransientEdit(curTab.id, s, e - s, anchorText); }
    }
    curTab.isDirty = true;
    renderTabs();
    if (editor === S.editorSecondary) updateSecondaryLineNumbers(); else if (editor) updateLineNumbers();
    updateStatusBar();
    closeInlinePromptBar();
    let landedDiagramText = null;
    const isRoutedDiagram = !!(routedIntentMeta && routedIntentMeta.route === 'diagram');
    const diagEdit = diagTask?.isEdit ? diagTask.editEntry : null;
    const askReqId = await startLlmTask({
      tabId: curTab.id, prompt: askPromptToSend, piiMappings: askPiiMappings, piiSummary: askPiiSummary, llmCfg: askCfgToSend,
      isSykiDiagram: useSykiDiagram,
      diagramMeta: diagTask ? { isEdit: diagTask.isEdit, entryId: diagEdit?.id, previousDsl: diagEdit?.dsl, sourceText: diagTask.sourceText } : null,
      anchorText, label: instruction || targetText, injectedNerves: askInjectedNerves, nerveVersion: askNerveVersion, slot: askSlotName,
      wrapResult, wrapError, cancelReplacement, restoreOnError: true, keepInteractiveToast: isRoutedDiagram,
      onResultApplied: isRoutedDiagram ? (text) => { landedDiagramText = text; } : undefined,
      baseline, persistRestore: cancelReplacement,
      onFailure: (errorText) => showAskFailure({ tabId: curTab.id, mode: 'ask', target: ctx.target, instruction: rawInstruction, errorText, diagramMode: useSykiDiagram, diagramEdit: diagEdit, llmCfg: askCfgToSend }),
      onFinish: isDiagramRoute ? (status) => {
        if (status === 'completed' && curTab.id === S.activeTabId) {
          if (!S.isPreviewMode && !(S.isSplitMode && S.secondaryViewMode === 'preview' && S.secondaryTabId === curTab.id)) {
            openPreviewToSide(curTab.id);
          } else if (S.isSplitMode && S.secondaryViewMode === 'preview') {
            updateSecondaryPane();
          } else if (S.isPreviewMode) {
            renderPreview();
          }
        }
      } : undefined
    });
    if (isRoutedDiagram) {
      const diagramHistoryId = routedIntentMeta.historyId;
      showMessage(t('intentRoutedDiagram'), 0, {
        action: {
          label: t('intentOverrideAskAi'),
          onClick: () => runIntentOverride(diagramHistoryId, 'diagram', () => {
            const cancelled = askReqId && typeof cancelLlmTask === 'function' ? cancelLlmTask(askReqId, { silent: true }) : false;
            if (!cancelled && typeof landedDiagramText === 'string' && landedDiagramText && typeof applyAnchorReplacement === 'function') applyAnchorReplacement(curTab.id, landedDiagramText, diagEdit ? cancelReplacement : '', baseline);
          })
        }
      });
    }
    } finally {
      S.isInlinePromptSubmitting = false;
      if (S.btnInlinePromptSend && !_keepSendDisabled && S.btnInlinePromptSend.disabled === true) S.btnInlinePromptSend.disabled = _prevSendDisabled;
      if (S.btnInlinePromptRetry && S.btnInlinePromptRetry.disabled === true) S.btnInlinePromptRetry.disabled = _prevRetryDisabled;
    }
  }

  async function triggerAICorrection() {
    if (typeof window !== 'undefined' && window.backend && !window.backend.queryLLMAsync) {
      showMessage(t('aiBackendUnavailable'), 4000, { important: true });
      return;
    }
    await ensureFeature('ai');
    clearGhostText();
    const { editor, tab: curTab } = getActivePaneTarget();
    if (!curTab || !editor) return;
    let targetText = '';
    let start = editor.selectionStart;
    let end = editor.selectionEnd;
    if (end > start) targetText = editor.value.substring(start, end).trim(); else {
      const text = editor.value;
      const prevNewline = text.lastIndexOf('\n', start - 1);
      const nextNewline = text.indexOf('\n', end);
      start = prevNewline === -1 ? 0 : prevNewline + 1;
      end = nextNewline === -1 ? text.length : nextNewline;
      targetText = text.substring(start, end).trim();
    }
    if (!targetText) {
      showMessage(t('aiCorrectionNoText'), 3000);
      return;
    }
    const span = trimmedSpan(editor.value, start, end);
    const originalText = editor.value.substring(span.start, span.end);
    if (holdsWaitingAnchor(curTab.id, originalText)) { showMessage(t('rewriteOverWaiting'), 5000); return; }
    if (typeof ensureAiReadyAndConsented === 'function') {
      const preflight = await ensureAiReadyAndConsented({ modelCfg: S.config && S.config.text });
      if (!preflight || !preflight.ok) return;
    }
    const reqId = genReqId('correct_');
    const anchorId = `[${uniqueAnchorLabel(curTab.id, t('aiCorrectingAnchor'))}]`;
    const baseline = { content: editor.value, dirty: !!curTab.isDirty };
    insertTransientLlmAnchor(editor, curTab, span.start, span.end, anchorId);
    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      originalText: originalText,
      baseline: baseline,
      persistRestore: originalText,
      isCorrection: true
    });
    updateLLMIndicator();
    showMessage(t('aiCorrecting'), 3000);
    const hasJapanese = /[一-龠ぁ-んァ-ヶ]/.test(targetText);
    const isJa = hasJapanese || (S.config.general && S.config.general.language === 'ja');
    let promptPayload = '';
    if (isJa) {
      promptPayload = `以下のテキストの誤字・脱字・打ち間違い・変換ミス・文脈エラーを自然に修正し、修正後のテキストのみを出力してください。挨拶・解説・前置き・引用符などは一切含めず、修正後の本文のみを直接出力してください。\n\n【対象テキスト】:\n${targetText}`;
    } else {
      promptPayload = `Fix all typos, spelling errors, grammar mistakes, and accidental keystrokes in the following text. Output ONLY the corrected text without any greetings, explanations, markdown quotes, or conversational filler.\n\n[Text]:\n${targetText}`;
    }
    if (window.backend && window.backend.queryLLMAsync) {
      resolveRoutedTextModelAsync({ inputText: targetText, instruction: '', opKind: 'correction', promptPayload })
        .then((routed) => dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg))
        .catch(() => dispatchProtectedQueryLLM(reqId, promptPayload, S.config.text));
    } else {
      setTimeout(() => { window.__onLLMResult(reqId, targetText, ''); }, 1500);
    }
  }

  function bindInlinePromptListeners() {
  inlinePromptBarA11y = (window.A11y && typeof window.A11y.bindFloatingBar === 'function' && S.inlinePromptBar)
    ? window.A11y.bindFloatingBar(S.inlinePromptBar, {
        isOpen: isAskBarOpen,
        onToggleMode: toggleInlinePromptMode,
        onClose: closeInlinePromptBar
      })
    : null;

  if (S.inlinePromptBadge) {
    S.inlinePromptBadge.addEventListener('click', () => {
      toggleInlinePromptMode();
    });
  }

  if (S.inlinePromptInput) {
    S.inlinePromptInput.addEventListener('input', () => { if (askErrorShown) setInlinePromptError(null); });
    S.inlinePromptInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        executeInlinePromptQuery();
      } else if (!inlinePromptBarA11y && e.key === 'Escape') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        e.stopPropagation();
        closeInlinePromptBar();
      }
    });
  }
  if (S.btnInlinePromptSend) S.btnInlinePromptSend.onclick = executeInlinePromptQuery;
  if (S.btnInlinePromptSetup) {
    S.btnInlinePromptSetup.onclick = () => {
      S.aiChoiceDismissedForSession = false;
      if (aiChoiceNeeded() || isTextModelUnset()) {
        setInlinePromptSetupState(false);
        setInlinePromptChoiceState(true);
        if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = !isLlmConfigured(false);
        const liteBtn = document.getElementById('btn-ai-choice-lite');
        if (liteBtn) liteBtn.focus();
        return;
      }
      openAiModelsSettings('text');
    };
  }
  if (S.btnInlinePromptRetry) S.btnInlinePromptRetry.onclick = executeInlinePromptQuery;
  if (S.btnInlinePromptConsentAllow) {
    S.btnInlinePromptConsentAllow.onclick = allowCloudConsent;
    S.btnInlinePromptConsentAllow.addEventListener('keydown', (e) => { if (e.repeat) e.preventDefault(); });
  }
  if (S.btnInlinePromptConsentCancel) S.btnInlinePromptConsentCancel.onclick = declineCloudConsent;
  if (S.btnInlinePromptErrorSettings) {
    S.btnInlinePromptErrorSettings.onclick = () => {
      if (askErrorPiiFailClosed) {
        openSettings('model', { scrollTo: 'pii-filter-status' });
      } else {
        closeAskBarForSettings();
        openSettings('model');
      }
    };
  }
  if (S.btnInlinePromptClose) S.btnInlinePromptClose.onclick = closeInlinePromptBar;
  if (typeof bindAiChoiceButtons === 'function') bindAiChoiceButtons();
  }
  bindInlinePromptListeners();

  function setInlineLiteInstallUi(opts) {
    const o = opts || {};
    const active = !!o.active;
    if (inlinePromptChoiceActions) inlinePromptChoiceActions.classList.toggle('hidden', active);
    if (inlinePromptLiteProgress) inlinePromptLiteProgress.classList.toggle('hidden', !active && !o.statusText);
    if (S.inlinePromptLiteStatus && typeof o.statusText === 'string') S.inlinePromptLiteStatus.textContent = o.statusText;
    if (inlinePromptLiteBar) {
      inlinePromptLiteBar.classList.toggle('hidden', !active);
      if (typeof o.pct === 'number') inlinePromptLiteBar.value = o.pct;
    }
    if (S.btnAiChoiceLiteCancel) S.btnAiChoiceLiteCancel.classList.toggle('hidden', !active);
  }

  function commitSykiLiteConfig() {
    const preset = TEXT_PROVIDER_PRESETS['syki-lite'];
    if (!S.config.text) S.config.text = {};
    S.config.text.baseUrl = (preset && preset.baseUrl) || 'syki-lite://local';
    S.config.text.model = (preset && preset.defaultModel) || 'syki-lite-v8.4';
    S.config.text.apiKey = '';
    if (!S.config.general) S.config.general = {};
    S.config.general.aiChoiceMade = true;
    S.aiChoiceDismissedForSession = true;
    savePersistentConfig();
  }

  function bindAiChoiceButtons() {
  if (S.btnAiChoiceLite) {
    S.btnAiChoiceLite.onclick = async () => {
      if (S.liteDownloading) return;
      const preset = TEXT_PROVIDER_PRESETS['syki-lite'];
      const model = (preset && preset.defaultModel) || 'syki-lite-v8.4';
      if (window.backend && window.backend.installLiteAsync) {
        if (!window.LocalModelController && typeof ensureFeature === 'function') await ensureFeature('settings');
        S.liteInstallReqId = 'lite_' + Date.now();
        S.liteDownloading = true;
        S.liteDownloadPct = 0;
        S.liteInstallFromAskBar = true;
        S.btnAiChoiceLite.disabled = true;
        const settingsLiteBtn = document.getElementById('btn-lite-install');
        if (settingsLiteBtn) settingsLiteBtn.disabled = true;
        setInlinePromptSetupState(false);
        setInlinePromptChoiceState(true);
        if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = true;
        setInlineLiteInstallUi({ active: true, pct: 0, statusText: t('aiChoiceLitePreparing', { model }) });
        refreshStatusAI();
        if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
        try {
          await window.backend.installLiteAsync(S.liteInstallReqId, model, '');
        } catch (err) {
          S.liteDownloading = false;
          S.liteDownloadPct = 0;
          S.liteInstallReqId = '';
          S.liteInstallFromAskBar = false;
          S.btnAiChoiceLite.disabled = false;
          const settingsBtn = document.getElementById('btn-lite-install');
          if (settingsBtn) settingsBtn.disabled = false;
          const formatted = formatStructuredBackendError(err);
          setInlinePromptChoiceState(true);
          setInlineLiteInstallUi({ active: false, statusText: t('aiChoiceLiteFailed', { err: formatted.message }) });
          if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = !isLlmConfigured(false);
          refreshStatusAI();
          if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
        }
      } else {
        commitSykiLiteConfig();
        setInlinePromptChoiceState(false);
        setInlinePromptSetupState(false);
        refreshStatusAI();
        updateAskDestination(true);
        if (S.btnInlinePromptSend) S.btnInlinePromptSend.disabled = false;
        S.inlinePromptInput?.focus();
      }
    };
  }
  if (S.btnAiChoiceLiteCancel) {
    S.btnAiChoiceLiteCancel.onclick = async () => {
      if (window.backend && window.backend.cancelLiteInstall) await window.backend.cancelLiteInstall();
    };
  }
  if (btnAiChoiceLocal) btnAiChoiceLocal.onclick = () => { openAiModelsSettings('local'); };
  if (btnAiChoiceCloud) btnAiChoiceCloud.onclick = () => { openAiModelsSettings('cloud'); };
  if (btnAiChoiceLater) {
    btnAiChoiceLater.onclick = () => {
      S.aiChoiceDismissedForSession = true;
      setInlinePromptChoiceState(false);
      setInlinePromptSetupState(true);
      S.btnInlinePromptSetup?.focus();
    };
  }
  }
  bindAiChoiceButtons();

  const CLI_PRESET_SNIPPETS = [
    { value: 'sort', labelKey: 'cliPresetSortAsc' },
    { value: 'sort -r', labelKey: 'cliPresetSortDesc' },
    { value: 'sort -u', labelKey: 'cliPresetSortUnique' },
    { value: 'uniq', labelKey: 'cliPresetUniq' },
    { value: 'jq .', labelKey: 'cliPresetJqPretty' },
    { value: 'jq -c .', labelKey: 'cliPresetJqMinify' },
    { value: 'tr a-z A-Z', labelKey: 'cliPresetUpper' },
    { value: 'tr A-Z a-z', labelKey: 'cliPresetLower' },
    { value: 'wc -l', labelKey: 'cliPresetCountLines' },
    { value: 'wc -w', labelKey: 'cliPresetCountWords' },
    { value: 'base64 -d', labelKey: 'cliPresetBase64Decode' },
    { value: 'base64', labelKey: 'cliPresetBase64Encode' },
    { value: 'npx prettier --parser markdown', labelKey: 'cliPresetPrettierMd' },
    { value: 'duckdb -box', labelKey: 'cliPresetDuckdb' },
    { value: 'sqlite3 -header -column', labelKey: 'cliPresetSqlite' },
    { value: 'psql -f -', labelKey: 'cliPresetPsql' },
    { value: 'mysql -t', labelKey: 'cliPresetMysql' }
  ];

  function cliPresetLabel(preset) {
    return t(preset.labelKey);
  }

  function cliPresetSnippets() {
    return CLI_PRESET_SNIPPETS.map((p) => ({ value: p.value, label: cliPresetLabel(p) }));
  }

  function commandPresetItems() {
    return cliPresetSnippets();
  }

  function refreshCliSnippetsDatalist() {
    const datalist = document.getElementById('cli-snippets');
    if (!datalist) return;
    datalist.innerHTML = '';
    let history = [];
    try {
      const saved = localStorage.getItem('syki_cli_history');
      if (saved) history = JSON.parse(saved);
    } catch {}
    const seen = new Set();
    if (Array.isArray(history)) {
      history.forEach(cmd => {
        if (!cmd || seen.has(cmd)) return;
        seen.add(cmd);
        const opt = document.createElement('option');
        opt.value = cmd;
        opt.label = `${t('cliHistoryPrefix')} ${cmd}`;
        datalist.appendChild(opt);
      });
    }
    commandPresetItems().forEach(snip => {
      if (seen.has(snip.value)) return;
      seen.add(snip.value);
      const opt = document.createElement('option');
      opt.value = snip.value;
      opt.label = snip.label;
      datalist.appendChild(opt);
    });
  }

  let isAiCliGenerating = false;
  let activeAiCliGenReqId = null;
  window.__aiCliGenCallbacks = new Map();

  window.__onCliCommandGenerated = function(reqID, cleanCmd, errStr, valResult) {
    if (window.__aiCliGenCallbacks && window.__aiCliGenCallbacks.has(reqID)) {
      const cb = window.__aiCliGenCallbacks.get(reqID);
      window.__aiCliGenCallbacks.delete(reqID);
      cb(cleanCmd, errStr, valResult);
    }
  };

  function updateCliFilterBarModeUI() {
    if (S.cliFilterBadge) {
      const busy = !!(isAiCliGenerating || isCliFilterRunning);
      let visibleLabel = '';
      if (isAiCliGenerating) {
        visibleLabel = t('aiCliThinking') || 'Thinking...';
        S.cliFilterBadge.innerHTML = '<span class="cli-spinner cli-spinner-sm"></span>' + visibleLabel;
        S.cliFilterBadge.style.color = 'var(--accent-label)';
      } else if (isCliFilterRunning) {
        visibleLabel = t('cliRunningShort') || 'Running...';
        S.cliFilterBadge.innerHTML = '<span class="cli-spinner cli-spinner-sm"></span>' + visibleLabel;
        S.cliFilterBadge.style.color = 'var(--text-warn-orange)';
      } else if (S.cliBadgeVerdict) {
        visibleLabel = t({ blocked: 'cliBadgeBlocked', warn: 'cliBadgeWarn', error: 'cliBadgeError' }[S.cliBadgeVerdict]);
        S.cliFilterBadge.textContent = visibleLabel;
        S.cliFilterBadge.style.color = S.cliBadgeVerdict === 'warn' ? 'var(--text-warn-orange)' : 'var(--text-danger-badge)';
      } else if (S.isAiCliMode) {
        visibleLabel = t('aiCliFilterBadge') || 'AI CLI';
        S.cliFilterBadge.textContent = visibleLabel;
        S.cliFilterBadge.style.color = 'var(--accent-label)';
      } else {
        visibleLabel = t('cliFilterBadge') || 'CLI';
        S.cliFilterBadge.textContent = visibleLabel;
        S.cliFilterBadge.style.color = 'var(--accent-label)';
      }
      S.cliFilterBadge.disabled = busy;
      S.cliFilterBadge.setAttribute('aria-pressed', S.isAiCliMode ? 'true' : 'false');
      const badgeHint = t('commandBarBadgeHint');
      S.cliFilterBadge.title = badgeHint;
      S.cliFilterBadge.setAttribute('aria-label', busy ? visibleLabel : (visibleLabel + ', ' + badgeHint));
    }
    if (S.cliFilterInput) {
      if (S.isAiCliMode) {
        S.cliFilterInput.placeholder = t('aiCliFilterPlaceholder');
        S.cliFilterInput.removeAttribute('list');
      } else {
        S.cliFilterInput.placeholder = t('cliFilterPlaceholder');
        S.cliFilterInput.setAttribute('list', 'cli-snippets');
      }
    }
    if (S.btnCliFilterSend) {
      if (isAiCliGenerating) {
        S.btnCliFilterSend.innerHTML = '<span class="cli-spinner"></span>';
        S.btnCliFilterSend.title = t('aiCliThinking') || 'Thinking...';
        S.btnCliFilterSend.disabled = true;
      } else if (isCliFilterRunning) {
        S.btnCliFilterSend.innerHTML = '<span class="cli-spinner"></span>';
        S.btnCliFilterSend.title = t('cliRunningShort') || 'Running...';
        S.btnCliFilterSend.disabled = true;
      } else if (S.isAiCliMode) {
        S.btnCliFilterSend.textContent = t('btnGenCli') || 'Generate';
        S.btnCliFilterSend.title = t('tipGenerateEnter');
        S.btnCliFilterSend.disabled = false;
      } else {
        S.btnCliFilterSend.textContent = t('btnRunCli') || 'Run';
        S.btnCliFilterSend.title = t('tipRunEnter');
        S.btnCliFilterSend.disabled = false;
      }
    }
  }

  const COMMAND_BAR_MODE_KEY = 'syki_cmdbar_mode';

  function readCommandBarMode() {
    try {
      return localStorage.getItem(COMMAND_BAR_MODE_KEY) === 'ai' ? 'ai' : 'cli';
    } catch (e) { return 'cli'; }
  }

  function setCliMode(aiMode, remember) {
    S.isAiCliMode = !!aiMode;
    if (S.barVoice) { if (!S.isAiCliMode) S.barVoice.cancel('cmd'); S.barVoice.refresh(); }
    updateCliFilterBarModeUI();
    if (remember) {
      try { localStorage.setItem(COMMAND_BAR_MODE_KEY, S.isAiCliMode ? 'ai' : 'cli'); } catch {}
    }
  }

  function refreshCommandPresets() {
    refreshCliSnippetsDatalist();
  }

  function toggleCommandBarMode(e) {
    if (isCliFilterRunning || isAiCliGenerating) return;
    S.cliBadgeVerdict = '';
    setCliMode(!S.isAiCliMode, true);
    if (!S.isAiCliMode) refreshCommandPresets();
    if (e && e.type === 'click' && e.detail > 0 && S.cliFilterInput) S.cliFilterInput.focus();
  }

  let cliFilterBarBound = false;
  function makeCliBarFade() {
    if (S.cliBarFade || !window.PanelFade || !S.cliFilterBar) return S.cliBarFade;
    S.cliBarFade = window.PanelFade.create(S.cliFilterBar, {
      isOpen: () => !S.cliFilterBar.classList.contains('hidden'), close: () => closeCliFilterBar(),
      getValue: () => S.cliFilterInput?.value || '',
      isBusy: () => isCliFilterRunning || isAiCliGenerating || !!S.barVoice?.busy?.('cmd'),
      refocus: () => { if (S.cliFilterInput && !S.cliFilterInput.disabled) S.cliFilterInput.focus(); }
    });
    return S.cliBarFade;
  }
  let cliFilterBarA11y = null;

  function bindCliFilterBarOnce() {
    if (cliFilterBarBound) return;
    const bar = document.getElementById('cli-filter-bar');
    if (!bar) return;
    cliFilterBarBound = true;
    S.cliFilterBar = bar;
    bindBarIds(['cliFilterBadge', 'cliFilterInput', 'btnCliFilterSend', 'btnCliFilterClose', 'btnCliFilterExpand', 'cliFilterPreview']);
    S.cliFilterBadge?.addEventListener('click', toggleCommandBarMode);
    makeCliBarFade();
    if (typeof bindCliFilterInputListeners === 'function') bindCliFilterInputListeners();
    if (S.barVoice && S.cliFilterInput && S.cliFilterBar) {
      S.barVoice.attach('cmd', {
        input: S.cliFilterInput, row: S.cliFilterBar.querySelector('.inline-prompt-row'), send: S.btnCliFilterSend,
        available: () => S.isAiCliMode, // the manual mode takes a command: exact input, typed
        onText: () => { S.cliBarFade?.markTyped?.(); }
      });
    }
  }

  async function ensureCliFilterBarHydrated() {
    if (cliFilterBarBound && S.cliFilterBar) return S.cliFilterBar;
    await ensureModalHydrated('cli-filter-bar', 'partials/cli-filter-bar.html', bindCliFilterBarOnce, {
      container: 'workspace'
    });
    return S.cliFilterBar;
  }

  function updateCliFilterPreview(cmdText) {
    if (!S.cliFilterPreview) return;
    const text = (cmdText !== undefined ? cmdText : (S.cliFilterInput ? S.cliFilterInput.value : '')).trim();
    if (text) {
      S.cliFilterPreview.textContent = text;
      if (S.cliFilterInput) S.cliFilterInput.title = text;
    } else {
      S.cliFilterPreview.textContent = '';
      S.cliFilterInput?.removeAttribute('title');
    }
  }

  function syncCliFilterPreviewExpanded() {
    if (!S.btnCliFilterExpand || !S.cliFilterPreview) return;
    S.btnCliFilterExpand.setAttribute('aria-expanded', S.cliFilterPreview.classList.contains('hidden') ? 'false' : 'true');
  }

  function toggleCliFilterPreview() {
    if (!S.cliFilterPreview) return;
    const isHidden = S.cliFilterPreview.classList.contains('hidden');
    if (isHidden) {
      updateCliFilterPreview();
      S.cliFilterPreview.classList.remove('hidden');
    } else S.cliFilterPreview.classList.add('hidden');
    syncCliFilterPreviewExpanded();
    const ed = getActiveEditor();
    if (ed) positionCliBar(ed);
  }

  function positionCliBar(editor) {
    dockPanelBar(S.cliFilterBar, editor, editor ? editor.selectionEnd : 0);
  }

  function openCommandBar(mode) {
    clearGhostText();
    if (!cliFilterBarBound || !S.cliFilterBar) return ensureCliFilterBarHydrated().then(() => openCommandBarSync(mode));
    return openCommandBarSync(mode);
  }

  function openCommandBarSync(mode) {
    if (!S.cliFilterBar) return;
    const editor = getActiveEditor();
    if (!editor) return;
    const wantAi = (mode === 'ai' || mode === 'cli') ? mode === 'ai' : readCommandBarMode() === 'ai';
    if (!S.cliFilterBar.classList.contains('hidden')) {
      if ((mode === 'ai' || mode === 'cli') && wantAi !== S.isAiCliMode && !isCliFilterRunning && !isAiCliGenerating) setCliMode(wantAi, true);
      if (!S.isAiCliMode) refreshCommandPresets();
      S.cliFilterInput?.focus();
      return;
    }
    const coord = typeof floatingBarCoordinator !== 'undefined' ? floatingBarCoordinator : null;
    if (coord) {
      const pre = coord.beforeOpenCommand();
      if (pre.action === 'restore-self') {
        if (S.findReplaceBar && !S.findReplaceBar.classList.contains('hidden')) closeFindBar();
        else if (coord.isSuspended('cmd')) coord.onFindClosed();
        if ((mode === 'ai' || mode === 'cli') && wantAi !== S.isAiCliMode && !isCliFilterRunning && !isAiCliGenerating) {
          setCliMode(wantAi, true);
          if (!wantAi) refreshCommandPresets();
        }
        if (S.cliFilterInput && !S.cliFilterInput.disabled) S.cliFilterInput.focus?.();
        return;
      }
      if (pre.action === 'block') {
        showMessage(t('askBarHasText'), 4000);
        if (!pre.suspended && S.inlinePromptInput && !S.inlinePromptInput.disabled) S.inlinePromptInput.focus?.();
        return;
      }
    }
    if (isAskBarOpen()) {
      if (!coord && askBarHoldsText()) { showMessage(t('askBarHasText'), 4000); S.inlinePromptInput.focus(); return; }
      closeInlinePromptBar();
    }
    if (S.findReplaceBar && !S.findReplaceBar.classList.contains('hidden')) {
      if (!coord) S.suspendedAskBarForFind = false;
      closeFindBar();
    }
    S.cliBadgeVerdict = '';
    setCliMode(wantAi, true);
    if (S.cliFilterPreview) { S.cliFilterPreview.classList.add('hidden'); S.cliFilterPreview.textContent = ''; }
    syncCliFilterPreviewExpanded();
    S.cliBarFade?.reset?.();
    cliFilterBarA11y?.rememberOpener();
    S.cliFilterBar.classList.remove('hidden');
    coord?.markActive('cmd');
    S.barVoice?.refresh?.();
    if (S.cliFilterInput) { S.cliFilterInput.removeAttribute('title'); S.cliFilterInput.value = ''; }
    let selected = '';
    if (wantAi) {
      const start = editor.selectionStart, end = editor.selectionEnd;
      selected = (start !== end) ? editor.value.substring(start, end).trim() : '';
      if (S.cliFilterInput) S.cliFilterInput.value = selected;
    } else refreshCommandPresets();
    positionCliBar(editor);
    if (S.cliFilterInput) { S.cliFilterInput.focus(); if (selected) S.cliFilterInput.select(); }
  }

  let activeCliReqId = null;
  let isCliFilterRunning = false;
  window.__cliCallbacks = new Map();

  window.__onCliFilterResult = function(reqID, result, errStr) {
    const cb = window.__cliCallbacks?.get(reqID);
    if (!cb) return;
    window.__cliCallbacks.delete(reqID);
    cb(result, errStr);
  };

  function resetCliFilterUI() {
    isCliFilterRunning = false; isAiCliGenerating = false; activeCliReqId = null; activeAiCliGenReqId = null;
    updateCliFilterBarModeUI();
    if (S.cliFilterInput) S.cliFilterInput.disabled = false;
  }

  function cancelActiveCliFilter() {
    if (isCliFilterRunning && activeCliReqId) {
      window.__cliCallbacks?.delete(activeCliReqId);
      try { window.backend?.cancelCommandFilter?.(activeCliReqId); } catch {}
      showMessage(t('cliCancelled'), 2000);
    }
    resetCliFilterUI();
  }

  makeCliBarFade();

  function closeCliFilterBar() {
    typeof floatingBarCoordinator !== 'undefined' && floatingBarCoordinator?.markClosed('cmd');
    S.cliBarFade?.cancel();
    if (isCliFilterRunning) cancelActiveCliFilter();
    if (isAiCliGenerating) {
      if (activeAiCliGenReqId && window.__aiCliGenCallbacks) window.__aiCliGenCallbacks.delete(activeAiCliGenReqId);
      resetCliFilterUI();
    }
    S.barVoice?.cancel('cmd');
    if (S.cliFilterBar) S.cliFilterBar.classList.add('hidden');
    typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout?.notifyClose?.('cli-filter-bar');
    if (S.cliFilterPreview) {
      S.cliFilterPreview.classList.add('hidden');
      S.cliFilterPreview.textContent = '';
    }
    syncCliFilterPreviewExpanded();
    if (cliFilterBarA11y) cliFilterBarA11y.restoreFocus(() => getActiveEditor()); else {
      const editor = getActiveEditor();
      if (editor) editor.focus();
    }
  }

  // An API key belongs to the provider that issued it. A settings group with no key of its own may borrow another group's only
  function borrowedApiKey(baseUrl, groups) {
    const hostOf = (u) => (window.LlmError ? window.LlmError.hostOf(u) : String(u || '').trim().toLowerCase());
    const host = hostOf(baseUrl);
    for (const g of groups) if (g && g.apiKey && hostOf(g.baseUrl) === host) return g.apiKey;
    return '';
  }

  async function generateAiCliCommand() {
    if (isAiCliGenerating) return;
    if (!S.cliFilterInput) return;
    const promptText = (S.cliFilterInput.value || '').trim();
    if (!promptText) {
      closeCliFilterBar();
      return;
    }

    const textCfg = (S.config && S.config.text) || {};
    const cliCfg = (S.config && S.config.cli) || {};
    const cliBaseUrl = String(cliCfg.baseUrl || '').trim() || String(textCfg.baseUrl || '').trim();
    const cliModel = String(cliCfg.model || '').trim() || String(textCfg.model || '').trim();
    const cliProvider = String(cliCfg.provider || '').trim() || (String(cliCfg.baseUrl || '').trim() ? '' : String(textCfg.provider || '').trim());
    const effectiveCliConfig = {
      baseUrl: cliBaseUrl,
      model: cliModel,
      apiKey: String(cliCfg.apiKey || '').trim() || borrowedApiKey(cliBaseUrl, [{ baseUrl: textCfg.baseUrl || '', apiKey: textCfg.apiKey }]),
      systemPrompt: cliCfg.systemPrompt || ''
    };
    if (cliProvider) effectiveCliConfig.provider = cliProvider;

    if (typeof isLlmConfigured === 'function' && !isLlmConfigured(false, effectiveCliConfig)) {
      if (typeof ensureAiReadyAndConsented === 'function') {
        await ensureAiReadyAndConsented({ modelCfg: effectiveCliConfig });
      }
      return;
    }

    isAiCliGenerating = true;
    updateCliFilterBarModeUI();

    try {
    if (typeof ensureAiReadyAndConsented === 'function') {
      const preflight = await ensureAiReadyAndConsented({
        modelCfg: effectiveCliConfig,
        onConsentDeclined: () => {
          if (S.cliFilterInput) S.cliFilterInput.focus();
        }
      });
      if (!preflight || !preflight.ok) return;
    }

    if (S.cliFilterInput) S.cliFilterInput.disabled = true;
    const reqID = genReqId('aicli_');
    activeAiCliGenReqId = reqID;
    showMessage(t('aiCliGenerating'), 4000);
    try {
      if (!window.backend || !window.backend.generateCliCommandAsync) throw new Error("AI CLI generation is only available in native desktop mode.");
      const activeTab = getActiveTab();
      const activeFilePath = (activeTab && activeTab.path) || '';
      let activeFileDir = '';
      let activeFileName = '';
      if (activeFilePath) {
        const lastSlash = Math.max(activeFilePath.lastIndexOf('/'), activeFilePath.lastIndexOf('\\'));
        if (lastSlash !== -1) {
          activeFileDir = activeFilePath.substring(0, lastSlash);
          activeFileName = activeFilePath.substring(lastSlash + 1);
        } else activeFileName = activeFilePath;
      }
      const contextMeta = {
        filePath: activeFilePath,
        fileDir: activeFileDir,
        fileName: activeFileName
      };
      const genRes = await new Promise((resolve, reject) => {
        window.__aiCliGenCallbacks.set(reqID, (cmd, errStr, valResult) => {
          if (errStr && !cmd) reject(new Error(errStr)); else {
            resolve({ cmd, valResult });
          }
        });

        const isCloudCli = typeof isCloudEndpoint === 'function' ? isCloudEndpoint(effectiveCliConfig) : false;
        const sanitizedFileName = activeFileName ? activeFileName.replace(/[\r\n]+/g, ' ') : '';
        const ctxMarker = '\n\nContext (fileName): ';
        const includeCloudFileName = isCloudCli && Boolean(sanitizedFileName);
        const piiInput = includeCloudFileName ? (promptText + ctxMarker + sanitizedFileName) : promptText;
        preparePromptWithPiiMaskAsync(piiInput, effectiveCliConfig).then((piiCli) => {
          if (piiCli && piiCli.cancelled) {
            window.__aiCliGenCallbacks.delete(reqID);
            const cancelErr = new Error(piiCli.error || t('piiSendCancelled'));
            cancelErr.alreadyNotified = Boolean(piiCli.alreadyNotified);
            reject(cancelErr);
            return;
          }
          let outboundPrompt = (piiCli && typeof piiCli.prompt === 'string') ? piiCli.prompt : piiInput;
          let outboundContextMeta = contextMeta;
          if (isCloudCli) {
            let maskedFileName = '';
            if (includeCloudFileName) {
              const splitIdx = outboundPrompt.lastIndexOf(ctxMarker);
              if (splitIdx !== -1) {
                maskedFileName = outboundPrompt.slice(splitIdx + ctxMarker.length);
                outboundPrompt = outboundPrompt.slice(0, splitIdx);
              }
            }
            outboundContextMeta = {
              filePath: '',
              fileDir: '',
              fileName: maskedFileName
            };
          }
          const origCb = window.__aiCliGenCallbacks.get(reqID);
          if (origCb && piiCli && piiCli.mappings && piiCli.mappings.length > 0 && window.PiiMasker) {
            const promptMappings = includeCloudFileName
              ? piiCli.mappings.filter((m) => m && m.token && outboundPrompt.includes(m.token))
              : piiCli.mappings;
            if (promptMappings.length > 0) {
              window.__aiCliGenCallbacks.set(reqID, (cmd, errStr, valResult) => {
                const restoredCmd = cmd ? window.PiiMasker.unmaskText(cmd, promptMappings) : cmd;
                origCb(restoredCmd, errStr, valResult);
              });
            }
          }
          window.backend.generateCliCommandAsync(reqID, outboundPrompt, JSON.stringify(effectiveCliConfig), JSON.stringify(outboundContextMeta));
        }).catch((err) => {
          window.__aiCliGenCallbacks.delete(reqID);
          reject(err);
        });
      });
      let cleanCmd = (genRes.cmd || '').trim();
      cleanCmd = cleanCmd.replace(/^(?:powershell|pwsh|cmd|bash|sh|zsh|shell|terminal):?\r?\n+/i, '');
      cleanCmd = cleanCmd.replace(/^(?:powershell|pwsh|bash|sh)\s+([^-/].*)$/i, '$1');
      const valResult = genRes.valResult || { isSafe: true };
      const singleLineCmd = cleanCmd.includes('\n')
        ? cleanCmd.split(/\r?\n/).map(s => s.trim()).filter(Boolean).join('; ')
        : cleanCmd;
      const isCliSuspended = () => typeof floatingBarCoordinator !== 'undefined' && !!floatingBarCoordinator?.isSuspended('cmd');
      isAiCliGenerating = false;
      if (S.cliFilterInput) {
        S.cliFilterInput.disabled = false;
        S.cliFilterInput.value = singleLineCmd;
        S.cliFilterInput.title = cleanCmd;
      }
      updateCliFilterPreview(cleanCmd);
      if (valResult.isBlocked) {
        S.cliBadgeVerdict = 'blocked';
        setCliMode(false);
        showMessage(t('cliBlockedError', { reason: goErr(valResult.reason) }), 6000, { important: true });
        if (!isCliSuspended() && S.cliFilterInput) { S.cliFilterInput.focus(); S.cliFilterInput.scrollLeft = 0; }
        return;
      }
      S.cliBadgeVerdict = valResult.isWarning ? 'warn' : '';
      setCliMode(false);
      if (valResult.isWarning) {
        showMessage(goErr(valResult.reason), 5000, { important: true });
      } else showMessage(t('aiCliGenerated'), 4000);
      if (S.cliFilterPreview && (cleanCmd.includes('\n') || cleanCmd.length > 70)) {
        S.cliFilterPreview.classList.remove('hidden');
        syncCliFilterPreviewExpanded();
      }
      if (!isCliSuspended()) {
        const activeEd = getActiveEditor();
        if (activeEd) positionCliBar(activeEd);
        if (S.cliFilterInput) {
          S.cliFilterInput.focus();
          S.cliFilterInput.scrollLeft = 0;
          S.cliFilterInput.setSelectionRange(0, cleanCmd.length, 'backward');
        }
      }
    } catch (e) {
      const cliSuspendedOnErr = typeof floatingBarCoordinator !== 'undefined' && !!floatingBarCoordinator?.isSuspended('cmd');
      resetCliFilterUI();
      if (!(e && e.alreadyNotified)) {
        const rawErr = (e && e.message) || String(e);
        const safeErr = typeof redactLlmSecrets === 'function' ? redactLlmSecrets(rawErr) : rawErr;
        const friendlyErr = typeof plainLlmError === 'function' ? plainLlmError(safeErr, effectiveCliConfig) : safeErr;
        showMessage(t('cliError', { err: friendlyErr }), 5000, { important: true });
      }
      if (!cliSuspendedOnErr && S.cliFilterInput) S.cliFilterInput.focus();
    }
    } finally {
      if (isAiCliGenerating) {
        isAiCliGenerating = false;
        updateCliFilterBarModeUI();
      }
    }
  }

  function cliResultPlacement() {
    return (S.config.cli && S.config.cli.resultPlacement === 'replace') ? 'replace' : 'below';
  }

  function isCliOutputSameAsInput(input, output) {
    const norm = (s) => String(s || '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
    const text = norm(input);
    return text !== '' && text === norm(output);
  }

  function insertCliOutputBelow(editor, endOfInput, output, skipFocus) {
    const body = String(output || '').replace(/[\r\n]+$/, '');
    if (!body) return false;
    const text = editor.value;
    let from = Math.min(endOfInput, text.length);
    if (from > 0 && text.charAt(from - 1) === '\n') from -= 1; // a selection that took its last line break with it
    const nl = text.indexOf('\n', from);
    const pos = nl === -1 ? text.length : nl;
    if (!skipFocus) editor.focus();
    editor.setSelectionRange(pos, pos);
    insertTextWithUndo('\n' + body, editor);
    flashGhostDiff(editor, pos, pos + Math.max(0, editor.value.length - text.length));
    return true;
  }

  function replaceWithCliOutput(editor, start, end, output) {
    const before = editor.value.length;
    editor.setSelectionRange(start, end);
    insertTextWithUndo(output, editor);
    flashGhostDiff(editor, start, start + Math.max(0, editor.value.length - before + (end - start)));
  }

  async function executeCliFilter() {
    if (S.isAiCliMode) return generateAiCliCommand();
    if (isCliFilterRunning) return; // Prevent double-triggering
    if (!S.cliFilterInput) return;
    const cmdStr = (S.cliFilterInput.value || '').trim();
    if (!cmdStr) {
      closeCliFilterBar();
      return;
    }
    S.cliBadgeVerdict = '';
    isCliFilterRunning = true;
    updateCliFilterBarModeUI();
    let editor = getActiveEditor();
    if (!editor) {
      resetCliFilterUI();
      return;
    }
    const originTabId = getTabIdForEditor(editor);
    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const isSelection = start !== end;
    const inputContent = isSelection ? val.substring(start, end) : val;
    isCliFilterRunning = true;
    updateCliFilterBarModeUI();
    if (S.cliFilterInput) S.cliFilterInput.disabled = true;
    const reqID = genReqId('cli_');
    activeCliReqId = reqID;
    showMessage(t('cliRunning', { cmd: cmdStr }), 4000);
    const openCliTab = (title, content) => { const tab = createTab(title, content); tab.isAutoTitle = false; selectTab(tab.id); };
    try {
      if (!window.backend || (!window.backend.runCommandFilterAsync && !window.backend.runCommandFilter)) throw new Error("CLI execution is only available in native desktop mode.");
      const invokeCliFilterOnce = async (id) => {
        if (window.backend.runCommandFilterAsync) {
          let resolveWait;
          const waitPromise = new Promise((resolve) => { resolveWait = resolve; });
          window.__cliCallbacks.set(id, (result, errStr) => {
            if (errStr && !result) {
              resolveWait({ exitCode: 1, error: errStr, output: '' });
            } else resolveWait(result);
          });
          const dispatchRes = await window.backend.runCommandFilterAsync(id, cmdStr, inputContent);
          if (dispatchRes && dispatchRes.allowed === false) {
            window.__cliCallbacks.delete(id);
            return dispatchRes;
          }
          return waitPromise;
        }
        return window.backend.runCommandFilter(cmdStr, inputContent);
      };
      let res = await invokeCliFilterOnce(reqID);
      if (res && res.allowed === false) {
        const decision = res.decision || null;
        const verdict = decision && decision.verdict ? String(decision.verdict).toLowerCase() : 'deny';
        const subject = (decision && decision.subject) || '';
        const reason = goErr((decision && decision.reason) || res.error || 'Blocked by security policy');

        if (verdict === 'ask' && subject && typeof window.backend.approveProgram === 'function' && typeof customConfirm === 'function') {
          const promptMsg = t('cliApproveProgramPrompt', { subject, reason, cmd: cmdStr });
          if (await customConfirm(promptMsg, { okLabel: t('cliApproveProgramOk'), multiline: true, safeDefault: true })) {
            await window.backend.approveProgram(subject);
            const retryReqId = genReqId('cli_');
            activeCliReqId = retryReqId;
            res = await invokeCliFilterOnce(retryReqId);
          } else {
            showMessage(t('cliBlockedError', { reason }), 6000, { important: true });
            reopenCliFilterAfterError('warn', cmdStr);
            return;
          }
        }
      }

      if (res && res.allowed === false) {
        const decision = res.decision || null;
        const verdict = decision && decision.verdict ? String(decision.verdict).toLowerCase() : 'deny';
        const reason = goErr((decision && decision.reason) || res.error || 'Blocked by security policy');
        showMessage(t('cliBlockedError', { reason }), 6000, { important: true });
        reopenCliFilterAfterError(verdict === 'ask' ? 'warn' : 'blocked', cmdStr);
        return;
      }

      if (!res) throw new Error("No response from CLI command.");
      if (res.exitCode !== 0) {
        const errDetail = res.error || `Exit code ${res.exitCode}`;
        const openErrorInNewTab = !S.config.cli || S.config.cli.openErrorInNewTab !== false;
        if (openErrorInNewTab) {
          const cleanCmdPreview = cmdStr.length > 20 ? cmdStr.substring(0, 20) + '...' : cmdStr;
          const errContent = `# ${t('cliErrorTabHeading')}\n\n- **${t('cliErrorTabCommand')}**: \`${cmdStr}\`\n- **${t('cliErrorTabExitCode')}**: \`${res.exitCode}\`\n- **${t('cliErrorTabTimestamp')}**: ${getFormattedDateTime('header').trim()}\n\n## ${t('cliErrorTabStderrHeading')}\n\`\`\`\n${res.error || t('cliErrorTabNoErrorOutput')}\n\`\`\`\n${res.output ? `\n## ${t('cliErrorTabStdoutHeading')}\n\`\`\`\n${res.output}\n\`\`\`\n` : ''}\n---\n${t('cliErrorTabTip')}\n`;
          openCliTab(t('cliErrorTabTitle', { cmd: cleanCmdPreview }), errContent);
          showMessage(t('cliErrorTabOpened'), 6000, { important: true });
        } else {
          showMessage(t('cliError', { err: errDetail }), 5000, { important: true });
        }
        reopenCliFilterAfterError('error', cmdStr);
        return;
      }
      try {
        let history = [];
        const saved = localStorage.getItem('syki_cli_history');
        if (saved) history = JSON.parse(saved);
        if (!Array.isArray(history)) history = [];
        history = [cmdStr, ...history.filter(c => c !== cmdStr)].slice(0, 15);
        localStorage.setItem('syki_cli_history', JSON.stringify(history));
      } catch {}
      editor = editorForTab(originTabId);
      const noteLeft = !editor;
      const openResultInNewTab = noteLeft || !S.config.cli || S.config.cli.openResultInNewTab !== false;
      const wasSuspended = typeof floatingBarCoordinator !== 'undefined' && !!floatingBarCoordinator?.isSuspended('cmd');
      const prevFocused = wasSuspended && typeof document !== 'undefined' ? document.activeElement : null;
      if (openResultInNewTab) {
        if (isSelection && editor) {
          if (cliResultPlacement() === 'replace') {
            if (!wasSuspended) editor.focus();
            replaceWithCliOutput(editor, start, end, res.output);
            onEditorInput(editor);
          } else if (!isCliOutputSameAsInput(inputContent, res.output) && insertCliOutputBelow(editor, end, res.output, wasSuspended)) {
            onEditorInput(editor);
          }
        }
        const cleanCmdPreview = cmdStr.length > 20 ? cmdStr.substring(0, 20) + '...' : cmdStr;
        openCliTab(`[CLI] ${cleanCmdPreview}.md`, `# CLI Execution Result\n\n- **Command**: \`${cmdStr}\`\n- **Timestamp**: ${getFormattedDateTime('header').trim()}\n- **Exit Code**: 0\n\n## Output\n\`\`\`\n${res.output || '(no output)'}\n\`\`\`\n`);
        showMessage(t(noteLeft ? 'cliNoteLeft' : 'cliSuccessTabOpened'), noteLeft ? 6000 : 3500);
      } else {
        if (!wasSuspended) editor.focus();
        let unchanged = false; // below the input, a copy of that same text is not added
        if (cliResultPlacement() === 'below' && val.trim() !== '') {
          unchanged = isCliOutputSameAsInput(inputContent, res.output);
          if (!unchanged) insertCliOutputBelow(editor, isSelection ? end : val.length, res.output, wasSuspended);
        } else if (isSelection) {
          replaceWithCliOutput(editor, start, end, res.output);
        } else {
          if (val.trim() === '') replaceWithCliOutput(editor, editor.selectionStart, editor.selectionEnd, res.output); else replaceWithCliOutput(editor, 0, editor.value.length, res.output);
        }
        if (unchanged) {
          showMessage(t('cliNoChange', { cmd: cmdStr }), 3500);
        } else {
          onEditorInput(editor);
          showMessage(t('cliSuccess', { cmd: cmdStr }), 2500);
        }
      }
      resetCliFilterUI();
      if (S.cliFilterBar) S.cliFilterBar.classList.add('hidden');
      typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout?.notifyClose?.('cli-filter-bar');
      typeof floatingBarCoordinator !== 'undefined' && floatingBarCoordinator?.markClosed('cmd');
      if (wasSuspended && S.findReplaceBar && !S.findReplaceBar.classList.contains('hidden')) {
        if (prevFocused?.focus && (!S.findReplaceBar.contains || S.findReplaceBar.contains(prevFocused))) prevFocused.focus();
        else typeof floatingBarCoordinator !== 'undefined' && floatingBarCoordinator?.focus('find');
      }
    } catch (e) {
      if (!S.config.cli || S.config.cli.openErrorInNewTab !== false) {
        openCliTab(t('cliErrorTabTitle', { cmd: 'cli-exception' }), `# ${t('cliErrorTabExceptionHeading')}\n\n- **${t('cliErrorTabCommand')}**: \`${cmdStr}\`\n- **${t('cliErrorTabError')}**: \`${e.message || String(e)}\`\n- **${t('cliErrorTabTimestamp')}**: ${getFormattedDateTime('header').trim()}\n\n## ${t('cliErrorTabExceptionDetails')}\n\`\`\`\n${e.stack || e.message || String(e)}\n\`\`\`\n---\n${t('cliErrorTabTip')}\n`);
        showMessage(t('cliErrorTabOpened'), 6000, { important: true });
      } else {
        showMessage(t('cliError', { err: e.message || String(e) }), 5000, { important: true });
      }
      reopenCliFilterAfterError('error', cmdStr);
    }
  }

  function bindCliFilterInputListeners() {
  cliFilterBarA11y = (window.A11y && typeof window.A11y.bindFloatingBar === 'function' && S.cliFilterBar)
    ? window.A11y.bindFloatingBar(S.cliFilterBar, {
        isOpen: () => !S.cliFilterBar.classList.contains('hidden'),
        onToggleMode: () => toggleCommandBarMode(),
        onClose: closeCliFilterBar
      })
    : null;

  if (S.cliFilterInput) {
    S.cliFilterInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        executeCliFilter();
      } else if (!cliFilterBarA11y && e.key === 'Escape') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        e.stopPropagation(); // one Esc closes one panel (see the ask bar)
        closeCliFilterBar();
      }
    });
    S.cliFilterInput.addEventListener('input', () => {
      updateCliFilterPreview();
      if (S.cliBadgeVerdict) {
        S.cliBadgeVerdict = '';
        updateCliFilterBarModeUI();
      }
    });
  }
  if (S.btnCliFilterExpand) S.btnCliFilterExpand.onclick = toggleCliFilterPreview;
  if (S.btnCliFilterSend) S.btnCliFilterSend.onclick = executeCliFilter;
  if (S.btnCliFilterClose) S.btnCliFilterClose.onclick = closeCliFilterBar;
  }
  bindCliFilterInputListeners();

  function createFloatingBarCoordinator() {
    const bars = Object.create(null);
    let activeId = null, suspendedId = null;
    const setSusp = (id) => { suspendedId = id; S.suspendedAskBarForFind = id === 'ask'; };
    const isOpen = (id) => !!(id && bars[id]?.isOpen?.());
    const hasActiveWork = (id) => !!(id && bars[id]?.hasActiveWork?.());
    return {
      register(id, h) { if (id && h) bars[id] = Object.assign({ id }, h); },
      getActiveId() { return (activeId && isOpen(activeId)) ? activeId : (activeId = ['ask', 'cmd', 'find'].find(isOpen) || null); },
      getSuspendedId: () => suspendedId,
      isSuspended: (id) => !!id && suspendedId === id,
      isOpen, hasActiveWork,
      markActive(id) { activeId = id || null; if (id && suspendedId === id) setSusp(null); },
      markClosed(id) { if (!id) return; if (activeId === id) activeId = null; if (suspendedId === id) setSusp(null); },
      clearSuspended(id) { if (!id || suspendedId === id) setSusp(null); },
      focus(id) { id && bars[id]?.focus?.(); },
      prepareOpenFind() {
        for (const s of ['ask', 'cmd']) {
          if (!isOpen(s)) continue;
          if (hasActiveWork(s) && bars[s]?.suspend?.()) setSusp(s);
          else bars[s]?.close?.();
        }
        activeId = 'find';
        return { suspendedId };
      },
      onFindClosed(opts) {
        if (activeId === 'find') activeId = null;
        if (!suspendedId) return { restored: false, restoredId: null };
        const id = suspendedId; setSusp(null);
        const restored = !!bars[id]?.restore?.(opts);
        if (restored) activeId = id;
        return { restored, restoredId: restored ? id : null };
      },
      beforeOpenAsk() {
        if ((isOpen('cmd') || suspendedId === 'cmd') && hasActiveWork('cmd')) return { action: 'block', by: 'cmd', suspended: suspendedId === 'cmd' };
        return suspendedId === 'ask' ? { action: 'restore-self', id: 'ask' } : { action: 'proceed' };
      },
      beforeOpenCommand() {
        if (suspendedId === 'cmd') return { action: 'restore-self', id: 'cmd' };
        if ((isOpen('ask') || suspendedId === 'ask') && hasActiveWork('ask')) return { action: 'block', by: 'ask', suspended: suspendedId === 'ask' };
        return { action: 'proceed' };
      }
    };
  }
  const floatingBarCoordinator = createFloatingBarCoordinator();
  S.floatingBarCoordinator = floatingBarCoordinator;
  floatingBarCoordinator.register('find', {
    isOpen: () => !!(S.findReplaceBar && !S.findReplaceBar.classList.contains('hidden')),
    hasActiveWork: () => false, suspend: () => false, restore: () => false, close: () => closeFindBar(),
    focus: () => { S.findInput?.focus?.(); }
  });
  floatingBarCoordinator.register('ask', {
    isOpen: isAskBarOpen, hasActiveWork: askBarHasActiveWork, suspend: suspendAskBar, restore: restoreAskBar, close: closeInlinePromptBar,
    focus: () => focusEnabled(S.inlinePromptInput)
  });
  floatingBarCoordinator.register('cmd', {
    isOpen: () => !!(S.cliFilterBar && !S.cliFilterBar.classList.contains('hidden')),
    hasActiveWork: cliBarHasActiveWork, suspend: suspendCliFilterBar, restore: restoreCliFilterBar, close: closeCliFilterBar,
    focus: () => focusEnabled(S.cliFilterInput)
  });

  return {
      finishLlmTask, extractLayer2PiiSpansAsync, formatStructuredBackendError, showPiiFailClosedNotice, preparePromptWithPiiMaskAsync, invalidateLocalAiCapabilitiesCache, resolveRoutedTextModelAsync, ensureAiReadyAndConsented, dispatchProtectedQueryLLM, startLlmTask, cancelLlmTask, triggerClipboardImageOCR, insertCancellableLLMAnchor, clearPendingLLMTimer, openAiActivityLogModal, updateLLMIndicator, redactLlmSecrets, plainLlmError, isAskBarOpen, makeAskBarFade, refreshInlinePromptSuggestions, openInlinePromptBar, syncInlinePromptBadgeA11y, followAskBarToActiveTab, openAskBarWithPreset, rememberCloudConsent, updateAskDestination, renderCloudConsentRow, setInlinePromptSetupState, aiChoiceNeeded, setInlinePromptChoiceState, syncCloudQuickPickChips, setAiSetupIntentUi, openAiModelsSettings, describeLlmFailure, closeInlinePromptBar, triggerAICorrection, setInlineLiteInstallUi, commitSykiLiteConfig, updateCliFilterBarModeUI, refreshCliSnippetsDatalist, makeCliBarFade, positionCliBar, openCommandBar, resetCliFilterUI, closeCliFilterBar, borrowedApiKey, cliResultPlacement
    };
  }

  if (global.__sykiDeferredHost && typeof global.__sykiDeferredHost.register === 'function') {
    global.__sykiDeferredHost.register('llm', initDeferredLlmBars);
  } else {
    (global.__sykiDeferredQueue = global.__sykiDeferredQueue || []).push(['llm', initDeferredLlmBars]);
  }
})(typeof window !== 'undefined' ? window : globalThis);
