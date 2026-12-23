// Shared local AI model lifecycle controller for Settings and Ask Bar (Ghost, Decision, Lite, Diagram, PII Filter).
// Encapsulates status polling, install start/progress/cancel/error/completion handling, request-ID filtering,
// two-step removal confirmation, and control visibility across `.hidden` and `.classList` modes.
(function (global) {
  'use strict';

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }

  function defaultTranslate(key, params) {
    let s = String(key || '');
    if (params && typeof params === 'object') {
      Object.keys(params).forEach((k) => {
        s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
      });
    }
    return s;
  }

  function createLocalModelController(spec, deps) {
    const cfg = spec || {};
    const d = deps || {};
    const ids = cfg.elements || {};
    const rpc = cfg.rpc || {};
    const visibilityMode = cfg.visibilityMode === 'classList' ? 'classList' : 'hidden';
    const doneState = cfg.doneState || 'done';
    const hideInstallWhileDownloading = cfg.hideInstallWhileDownloading !== false;
    const reqIdPrefix = cfg.reqIdPrefix || 'model_';
    const adapter = cfg.stateAdapter || null;

    const internalState = {
      downloading: false,
      removing: false,
      installReqId: '',
      lastStatus: null,
      downloadPct: 0,
    };

    function getDownloading() {
      return adapter && typeof adapter.getDownloading === 'function'
        ? Boolean(adapter.getDownloading())
        : internalState.downloading;
    }

    function setDownloading(v) {
      const next = Boolean(v);
      internalState.downloading = next;
      if (adapter && typeof adapter.setDownloading === 'function') {
        adapter.setDownloading(next);
      }
    }

    function getInstallReqId() {
      return adapter && typeof adapter.getInstallReqId === 'function'
        ? String(adapter.getInstallReqId() || '')
        : internalState.installReqId;
    }

    function setInstallReqId(v) {
      const next = String(v || '');
      internalState.installReqId = next;
      if (adapter && typeof adapter.setInstallReqId === 'function') {
        adapter.setInstallReqId(next);
      }
    }

    function getDownloadPct() {
      return adapter && typeof adapter.getDownloadPct === 'function'
        ? Number(adapter.getDownloadPct() || 0)
        : internalState.downloadPct;
    }

    function setDownloadPct(v) {
      const next = Number(v || 0);
      internalState.downloadPct = next;
      if (adapter && typeof adapter.setDownloadPct === 'function') {
        adapter.setDownloadPct(next);
      }
    }

    function getState() {
      return {
        downloading: getDownloading(),
        removing: internalState.removing,
        installReqId: getInstallReqId(),
        lastStatus: internalState.lastStatus,
        downloadPct: getDownloadPct(),
      };
    }

    function getDoc() {
      if (typeof d.getDocument === 'function') return d.getDocument();
      if (d.doc) return d.doc;
      return typeof document !== 'undefined' ? document : null;
    }

    function getEl(id) {
      if (!id) return null;
      if (typeof d.getElementById === 'function') return d.getElementById(id);
      const doc = getDoc();
      return doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
    }

    function getElements() {
      return {
        box: getEl(ids.box),
        statusEl: getEl(ids.status),
        installBtn: getEl(ids.installBtn),
        useBtn: getEl(ids.useBtn),
        cancelBtn: getEl(ids.cancelBtn),
        removeBtn: getEl(ids.removeBtn),
        progEl: getEl(ids.progress),
        feedbackEl: getEl(ids.feedback),
        busyNote: getEl(ids.busyNote),
      };
    }

    function getBackend() {
      if (typeof d.getBackend === 'function') return d.getBackend();
      if (d.backend) return d.backend;
      return global && global.backend ? global.backend : null;
    }

    function getModelLifecycle() {
      if (typeof d.getModelLifecycle === 'function') return d.getModelLifecycle();
      if (d.modelLifecycle) return d.modelLifecycle;
      return global && global.ModelLifecycle ? global.ModelLifecycle : null;
    }

    function tr(key, params) {
      if (typeof d.t === 'function') return d.t(key, params);
      return defaultTranslate(key, params);
    }

    function setVisible(el, visible) {
      if (!el) return;
      if (visibilityMode === 'classList') {
        if (el.classList && typeof el.classList.toggle === 'function') {
          el.classList.toggle('hidden', !visible);
        }
      } else {
        el.hidden = !visible;
      }
    }

    function formatError(err) {
      if (typeof d.formatError === 'function') return d.formatError(err);
      const raw = err && err.message ? err.message : String(err || 'unknown error');
      return { message: raw, detail: '' };
    }

    function clearFeedback() {
      if (!ids.feedback) return;
      if (typeof d.clearFeedback === 'function') {
        d.clearFeedback(ids.feedback);
        return;
      }
      const el = getEl(ids.feedback);
      if (!el) return;
      const ml = getModelLifecycle();
      if (ml && typeof ml.clearContainer === 'function') {
        ml.clearContainer(el);
      } else {
        el.textContent = '';
        if (el.classList && typeof el.classList.add === 'function') {
          el.classList.add('hidden');
        }
      }
    }

    function resolveFallbackFocus(els) {
      if (typeof cfg.getFallbackFocus === 'function') return cfg.getFallbackFocus(els);
      return [els.cancelBtn, els.installBtn, els.useBtn, els.removeBtn].filter(Boolean);
    }

    function renderFeedbackError(err, onRetry, retryLabel) {
      if (typeof d.renderFeedbackError === 'function') {
        return d.renderFeedbackError(ids.feedback, err, onRetry, retryLabel);
      }
      const el = getEl(ids.feedback);
      const formatted = formatError(err);
      let rendered = false;
      const ml = getModelLifecycle();
      if (el && ml && typeof ml.renderInlineError === 'function') {
        rendered = Boolean(ml.renderInlineError(el, {
          message: formatted.message,
          detail: formatted.detail,
          onRetry: onRetry,
          retryLabel: retryLabel,
          fallbackFocusEl: () => resolveFallbackFocus(getElements()),
          t: tr,
          doc: getDoc() || undefined,
        }));
      }
      return Object.assign({}, formatted, { rendered });
    }

    function invalidateCapabilities() {
      if (typeof d.invalidateCapabilities === 'function') d.invalidateCapabilities();
    }

    function showToast(text, duration) {
      if (text && typeof d.showMessage === 'function') d.showMessage(text, duration);
    }

    function formatFallbackStatusError(kind, formatted) {
      if (typeof cfg.formatErrorStatus === 'function') {
        return cfg.formatErrorStatus(kind, formatted, tr);
      }
      if (kind === 'status') {
        return tr(cfg.statusErrorKey || 'localStatusError', { err: formatted.message });
      }
      if (kind === 'remove') {
        return tr(cfg.removeErrorKey || 'modelRemoveFailed', { err: formatted.message });
      }
      return tr(cfg.installErrorKey || 'localInstallFailed', { err: formatted.message });
    }

    function getRetryInstallLabel() {
      return tr(cfg.retryInstallBtnKey || 'modelRetryInstallBtn');
    }

    function renderDefaultProgress(els, stage, done, total) {
      const pct = total > 0 ? Math.min(100, Math.round((done * 100) / total)) : 0;
      setDownloadPct(pct);
      if (els.progEl) {
        setVisible(els.progEl, true);
        els.progEl.value = pct;
      }
      const stageKey = stage === 'runtime'
        ? 'localStageRuntime'
        : (stage === 'metadata' ? 'localStageMetadata' : 'localStageModel');
      const label = tr(stageKey);
      const text = `${label} (${pct}% — ${formatBytes(done)} / ${formatBytes(total)})`;
      if (els.statusEl) {
        els.statusEl.textContent = text;
      }
      if (typeof cfg.onProgressRendered === 'function') {
        cfg.onProgressRendered(els, { stage, done, total, pct, label, text, tr, formatBytes, setVisible });
      }
    }

    function applyDefaultStatus(st, els, ctx) {
      const installed = Boolean(st && st.installed);
      const installing = ctx.downloading || Boolean(st && st.installing);
      const isActivePreset = typeof cfg.isActivePreset === 'function' ? Boolean(cfg.isActivePreset(st, els)) : false;
      if (els.installBtn) {
        setVisible(els.installBtn, !(installed || installing));
        els.installBtn.disabled = false;
      }
      if (els.useBtn) {
        setVisible(els.useBtn, installed && !installing && !isActivePreset);
      }
      if (els.cancelBtn) {
        setVisible(els.cancelBtn, installing);
      }
      if (els.removeBtn) {
        setVisible(els.removeBtn, installed && !installing);
        els.removeBtn.disabled = false;
      }
      if (els.progEl) {
        setVisible(els.progEl, installing);
      }
      if (!installing && !ctx.preserveStatus && els.statusEl) {
        if (installed) {
          const running = Boolean(st && st.running);
          const runText = running ? tr('localRunningPort', { port: st && st.port }) : tr(cfg.standbyKey || 'localStandby');
          els.statusEl.textContent = isActivePreset
            ? tr('localInstalledActive', { state: runText })
            : tr('localInstalledInactive', { state: runText });
        } else {
          const totalSize = (st && st.totalSize) || cfg.fallbackSizeBytes || 0;
          els.statusEl.textContent = tr('localNotInstalled', { size: formatBytes(totalSize) });
        }
      }
    }

    async function refresh(opts) {
      const preserveStatus = Boolean(opts && opts.preserveStatus);
      const els = getElements();
      if (typeof cfg.beforeRefresh === 'function') {
        const proceed = cfg.beforeRefresh(els, { preserveStatus, downloading: getDownloading(), setVisible });
        if (proceed === false) return;
      } else if (!els.statusEl) {
        return;
      }

      const backend = getBackend();
      const getStatusFn = backend && rpc.getStatus ? backend[rpc.getStatus] : null;
      if (typeof getStatusFn !== 'function') {
        if (typeof cfg.onNoBackend === 'function') {
          cfg.onNoBackend(els, { preserveStatus, downloading: getDownloading(), setVisible, tr });
        }
        return;
      }

      try {
        const st = await getStatusFn.call(backend);
        internalState.lastStatus = st || null;
        if (typeof cfg.applyStatus === 'function') {
          cfg.applyStatus(st, els, {
            preserveStatus,
            downloading: getDownloading(),
            setDownloading,
            setVisible,
            tr,
            formatBytes,
          });
        } else {
          applyDefaultStatus(st, els, { preserveStatus, downloading: getDownloading() });
        }
      } catch (err) {
        setDownloading(false);
        setDownloadPct(0);
        if (typeof cfg.onRefreshError === 'function') {
          cfg.onRefreshError(err, els, { setVisible });
        } else {
          if (els.installBtn) {
            setVisible(els.installBtn, true);
            els.installBtn.disabled = false;
          }
          if (els.cancelBtn) setVisible(els.cancelBtn, false);
          if (els.progEl) {
            setVisible(els.progEl, false);
            els.progEl.value = 0;
          }
        }
        const formatted = renderFeedbackError(err, () => refresh());
        if (els.statusEl) {
          els.statusEl.textContent = formatted.rendered ? '' : formatFallbackStatusError('status', formatted);
        }
      }
    }

    async function startInstall(startOpts) {
      const backend = getBackend();
      const installFn = backend && rpc.install ? backend[rpc.install] : null;
      if (typeof installFn !== 'function' || getDownloading()) return;

      const els = getElements();
      if (typeof cfg.canStartInstall === 'function') {
        if (cfg.canStartInstall(els, startOpts) === false) return;
      }

      const installCtx = typeof cfg.prepareInstall === 'function'
        ? (cfg.prepareInstall(els, startOpts) || {})
        : {};

      clearFeedback();
      const nowFn = typeof d.now === 'function' ? d.now : () => Date.now();
      const reqId = reqIdPrefix + nowFn();
      setInstallReqId(reqId);
      setDownloading(true);
      setDownloadPct(0);

      if (els.installBtn) {
        if (hideInstallWhileDownloading) setVisible(els.installBtn, false);
        els.installBtn.disabled = true;
      }
      if (els.useBtn) setVisible(els.useBtn, false);
      if (els.removeBtn) setVisible(els.removeBtn, false);
      if (els.cancelBtn) setVisible(els.cancelBtn, true);
      if (els.progEl) {
        setVisible(els.progEl, true);
        els.progEl.value = 0;
      }
      if (els.statusEl) {
        if (els.statusEl.classList && typeof els.statusEl.classList.remove === 'function') {
          els.statusEl.classList.remove('is-installed');
        }
        const preparingText = typeof cfg.getPreparingText === 'function'
          ? cfg.getPreparingText(installCtx, tr)
          : tr(cfg.preparingKey || 'localDownloadPreparing');
        if (preparingText !== null && preparingText !== undefined) {
          els.statusEl.textContent = preparingText;
        }
      }
      if (typeof cfg.onInstallStarted === 'function') {
        cfg.onInstallStarted(els, installCtx, startOpts, { setVisible });
      }

      try {
        const args = typeof cfg.getInstallArgs === 'function'
          ? cfg.getInstallArgs(reqId, installCtx, startOpts)
          : [reqId];
        await installFn.apply(backend, args);
      } catch (err) {
        setDownloading(false);
        setDownloadPct(0);
        setInstallReqId('');
        if (els.progEl) {
          setVisible(els.progEl, false);
          els.progEl.value = 0;
        }
        if (els.cancelBtn) setVisible(els.cancelBtn, false);
        if (els.installBtn) {
          setVisible(els.installBtn, true);
          els.installBtn.disabled = false;
        }
        let customHandled = false;
        if (typeof cfg.onInstallStartError === 'function') {
          customHandled = cfg.onInstallStartError(err, els, installCtx, startOpts, {
            setVisible,
            formatError,
            tr,
          }) === true;
        }
        if (customHandled) return;
        const formatted = renderFeedbackError(err, () => startInstall(startOpts), getRetryInstallLabel());
        if (formatted.rendered) {
          const canRefresh = typeof cfg.canRefreshAfterError === 'function'
            ? cfg.canRefreshAfterError(els, backend)
            : Boolean(backend && rpc.getStatus && typeof backend[rpc.getStatus] === 'function');
          if (canRefresh) {
            await refresh();
          } else if (els.statusEl) {
            els.statusEl.textContent = '';
          }
        } else if (els.statusEl) {
          els.statusEl.textContent = formatFallbackStatusError('install', formatted);
        }
      }
    }

    async function cancelInstall() {
      try {
        const backend = getBackend();
        const cancelFn = backend && rpc.cancel ? backend[rpc.cancel] : null;
        if (typeof cancelFn === 'function') {
          await cancelFn.call(backend);
        }
      } catch (err) {
        renderFeedbackError(err);
      }
    }

    async function remove() {
      const backend = getBackend();
      const removeFn = backend && rpc.remove ? backend[rpc.remove] : null;
      if (typeof removeFn !== 'function') return;

      const els = getElements();
      internalState.removing = true;
      if (els.removeBtn) els.removeBtn.disabled = true;
      if (els.statusEl) {
        if (els.statusEl.classList && typeof els.statusEl.classList.remove === 'function') {
          els.statusEl.classList.remove('is-installed');
        }
        els.statusEl.textContent = tr('modelRemovingStatus');
      }
      try {
        await removeFn.call(backend);
        if (typeof cfg.onRemoved === 'function') {
          await cfg.onRemoved(els);
        }
        invalidateCapabilities();
        clearFeedback();
        if (cfg.removedToastKey) {
          showToast(tr(cfg.removedToastKey), cfg.removedToastDuration || 2500);
        }
        if (typeof cfg.afterRemoveSuccess === 'function') {
          cfg.afterRemoveSuccess(els);
        }
        await refresh();
      } catch (err) {
        const formatted = renderFeedbackError(err, () => remove(), tr('modelRetryBtn'));
        if (formatted.rendered) {
          const canRefresh = typeof cfg.canRefreshAfterError === 'function'
            ? cfg.canRefreshAfterError(els, backend)
            : Boolean(backend && rpc.getStatus && typeof backend[rpc.getStatus] === 'function');
          if (canRefresh) {
            await refresh();
          } else if (els.statusEl) {
            els.statusEl.textContent = '';
          }
        } else if (els.statusEl) {
          els.statusEl.textContent = formatFallbackStatusError('remove', formatted);
        }
      } finally {
        internalState.removing = false;
        if (els.removeBtn) {
          els.removeBtn.disabled = typeof cfg.isRemoveBtnDisabled === 'function'
            ? Boolean(cfg.isRemoveBtnDisabled(els))
            : false;
        }
      }
    }

    function requestRemove() {
      const backend = getBackend();
      const removeFn = backend && rpc.remove ? backend[rpc.remove] : null;
      if (typeof removeFn !== 'function') return;

      const els = getElements();
      const ml = getModelLifecycle();
      if (els.feedbackEl && ml && typeof ml.renderRemoveConfirm === 'function') {
        const sizeLabel = typeof cfg.getRemoveSizeLabel === 'function'
          ? cfg.getRemoveSizeLabel(internalState.lastStatus, formatBytes)
          : (cfg.removeSizeLabel || formatBytes((internalState.lastStatus && (internalState.lastStatus.totalSize || internalState.lastStatus.size_bytes)) || cfg.fallbackSizeBytes || 0));
        const name = typeof cfg.getRemoveName === 'function'
          ? cfg.getRemoveName(tr)
          : (cfg.removeName || '');
        const fallbackFocusEl = typeof cfg.getRemoveFallbackFocus === 'function'
          ? cfg.getRemoveFallbackFocus(els)
          : (els.useBtn ? [els.installBtn, els.useBtn] : els.installBtn);
        ml.renderRemoveConfirm(els.feedbackEl, {
          name: name,
          sizeLabel: sizeLabel,
          t: tr,
          doc: getDoc() || undefined,
          returnFocusEl: els.removeBtn,
          fallbackFocusEl: fallbackFocusEl,
          onConfirm: () => remove(),
        });
      } else if (cfg.fallbackExecuteRemove) {
        remove();
      }
    }

    async function onInstallEvent(reqId, stage, state, done, total, message) {
      const reqStr = String(reqId || '');
      const curReqId = getInstallReqId();
      if (curReqId && reqStr && reqStr !== curReqId) return;

      const els = getElements();
      if (state === 'progress') {
        setDownloading(true);
        if (typeof cfg.onProgress === 'function') {
          cfg.onProgress(els, { stage, done, total, message, setDownloadPct, setVisible, tr, formatBytes });
        } else {
          renderDefaultProgress(els, stage, done, total);
        }
        return;
      }

      setDownloading(false);
      setDownloadPct(0);
      setInstallReqId('');
      if (els.progEl) {
        setVisible(els.progEl, false);
        els.progEl.value = 0;
      }

      const terminalCtx = typeof cfg.beforeTerminal === 'function'
        ? (cfg.beforeTerminal(els, { state, stage, done, total, message }) || {})
        : {};

      if (state === doneState) {
        clearFeedback();
        let shouldRefresh = true;
        if (typeof cfg.onDone === 'function') {
          const res = await cfg.onDone(els, { stage, message, terminalCtx, tr, showToast, invalidateCapabilities });
          if (res && res.skipRefresh) shouldRefresh = false;
        } else {
          invalidateCapabilities();
          if (cfg.doneToastKey) {
            showToast(tr(cfg.doneToastKey), cfg.doneToastDuration || 3500);
          }
        }
        if (shouldRefresh) await refresh();
        if (typeof cfg.afterTerminal === 'function') cfg.afterTerminal(els, { state, terminalCtx });
        return;
      }

      if (state === 'canceled') {
        clearFeedback();
        if (els.statusEl) {
          els.statusEl.textContent = tr(cfg.canceledStatusKey || 'localDownloadCanceled');
        }
        let shouldRefresh = true;
        if (typeof cfg.onCanceled === 'function') {
          const res = await cfg.onCanceled(els, { terminalCtx, setVisible, tr });
          if (res && res.skipRefresh) shouldRefresh = false;
        }
        if (shouldRefresh) await refresh({ preserveStatus: true });
        if (typeof cfg.afterTerminal === 'function') cfg.afterTerminal(els, { state, terminalCtx });
        return;
      }

      // Error / unknown terminal state
      const formatted = renderFeedbackError(
        message || cfg.defaultErrorMessage || 'unknown error',
        () => startInstall(),
        getRetryInstallLabel()
      );
      let preserveStatus = false;
      if (!formatted.rendered) {
        preserveStatus = true;
        if (els.statusEl) {
          els.statusEl.textContent = formatFallbackStatusError('install', formatted);
        }
      }
      let shouldRefresh = true;
      if (typeof cfg.onError === 'function') {
        const res = await cfg.onError(els, { formatted, terminalCtx, setVisible, tr });
        if (res && res.skipRefresh) shouldRefresh = false;
      }
      if (shouldRefresh) {
        await refresh(preserveStatus ? { preserveStatus: true } : undefined);
      }
      if (typeof cfg.afterTerminal === 'function') cfg.afterTerminal(els, { state, terminalCtx });
    }

    function bindButtons() {
      const els = getElements();
      if (els.installBtn) {
        els.installBtn.onclick = () => { startInstall(); };
      }
      if (els.useBtn && typeof cfg.onUse === 'function') {
        els.useBtn.onclick = async () => {
          await cfg.onUse(els, { tr, showToast, refresh });
        };
      }
      if (els.cancelBtn) {
        els.cancelBtn.onclick = () => cancelInstall();
      }
      if (els.removeBtn) {
        els.removeBtn.onclick = () => { requestRemove(); };
      }
      if (typeof cfg.onBindExtra === 'function') {
        cfg.onBindExtra(els, { refresh });
      }
    }

    return {
      refresh,
      startInstall,
      cancelInstall,
      remove,
      requestRemove,
      onInstallEvent,
      bindButtons,
      getState,
    };
  }

  const api = {
    createLocalModelController,
    formatBytes,
  };

  global.LocalModelController = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
