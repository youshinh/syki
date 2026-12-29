// Shared local AI model lifecycle controller for Settings and Ask Bar (Ghost, Decision, Lite, Diagram, PII Filter).
// Encapsulates status polling, install start/progress/cancel/error/completion handling, request-ID filtering,
// two-step removal confirmation, and control visibility across `.hidden` and `.classList` modes.
(function (global) {
  'use strict';

  function getPlatform() {
    return (global && global.SykiPlatform) || (typeof require === 'function' ? require('./platform.js') : null);
  }

  function formatBytes(bytes) {
    const p = getPlatform();
    return p && typeof p.formatBytes === 'function' ? p.formatBytes(bytes) : (Number(bytes) || 0) + ' B';
  }

  function defaultTranslate(key, params) {
    const p = getPlatform();
    return p && typeof p.defaultTranslate === 'function' ? p.defaultTranslate(key, params) : String(key || '');
  }

  let cachedNodeA11y = null;

  function resolveA11y(method) {
    if (global && global.A11y && (!method || typeof global.A11y[method] === 'function')) return global.A11y;
    if (!cachedNodeA11y && typeof require === 'function') {
      const prevA11y = global ? global.A11y : undefined;
      try {
        cachedNodeA11y = require('./a11y.js');
      } catch (_) { /* ignore */ } finally {
        if (global && prevA11y !== undefined) global.A11y = prevA11y;
      }
    }
    return cachedNodeA11y;
  }

  function collectFocusList(input, out) {
    if (!input) return;
    if (typeof input === 'function') { collectFocusList(input(), out); return; }
    if (Array.isArray(input)) {
      for (let i = 0; i < input.length; i++) collectFocusList(input[i], out);
      return;
    }
    out.push(input);
  }

  function isNodeInSources(active, sources) {
    if (!active) return false;
    const list = [];
    collectFocusList(sources, list);
    const a11y = resolveA11y('containsNode');
    return list.some((n) => n && (n === active || (a11y && a11y.containsNode && a11y.containsNode(n, active)) || (n.contains && n.contains(active))));
  }

  function canFocusTarget(node, doc) {
    const a11y = resolveA11y('canFocusNode');
    if (a11y && typeof a11y.canFocusNode === 'function') return a11y.canFocusNode(node, doc);
    return Boolean(node && (!doc || node !== doc.body) && !node.disabled && !node.hidden && node.isConnected !== false && typeof node.focus === 'function');
  }

  // Shared focus handoff helper for both local model controllers:
  // Transfers focus only when `prevActive` was inside `sources` and focus is now lost
  // (null, document.body, unfocusable, or still on a temporary `allowFrom` target).
  function handoffModelFocus(doc, prevActive, sources, candidates, opts) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d || !isNodeInSources(prevActive, sources)) return null;
    const cur = d.activeElement || null;
    const o = opts || {};
    if (cur && cur !== d.body && canFocusTarget(cur, d) && !(o.allowFrom && isNodeInSources(cur, o.allowFrom))) {
      return null;
    }
    const list = [];
    collectFocusList(candidates, list);
    for (let i = 0; i < list.length; i++) {
      if (canFocusTarget(list[i], d)) {
        list[i].focus();
        return list[i];
      }
    }
    if (o.findNearby && o.nearbyContainer) {
      const a11y = resolveA11y('restoreFocus');
      if (a11y && typeof a11y.restoreFocus === 'function') {
        return a11y.restoreFocus(d, [], o.nearbyContainer, { findNearby: true });
      }
    }
    return null;
  }

  function createSectionFocusHandoff(getDoc, getTracked, getCandidates, getNearby) {
    return {
      capture(els, opts) {
        const doc = getDoc();
        const active = opts && opts.trackedFocus !== undefined
          ? opts.trackedFocus
          : (doc && doc.activeElement ? doc.activeElement : null);
        return isNodeInSources(active, getTracked(els)) ? active : null;
      },
      handoff(intent, prev, els, allowFrom) {
        if (!prev) return null;
        const nearby = getNearby ? getNearby(els) : null;
        const o = {};
        if (nearby) { o.findNearby = true; o.nearbyContainer = nearby; }
        if (allowFrom) o.allowFrom = allowFrom;
        return handoffModelFocus(getDoc(), prev, getTracked(els), getCandidates(intent, els), o);
      },
    };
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

    const focusHandoff = createSectionFocusHandoff(
      getDoc,
      (els) => [els.installBtn, els.useBtn, els.cancelBtn, els.removeBtn, els.feedbackEl].filter(Boolean),
      (intent, els) => {
        const fb = typeof cfg.getSectionFallbackFocus === 'function'
          ? cfg.getSectionFallbackFocus(els)
          : (typeof cfg.getFallbackFocus === 'function' ? cfg.getFallbackFocus(els) : []);
        if (intent === 'start') return [els.cancelBtn, els.installBtn, fb];
        if (intent === 'cancel' || intent === 'error') return [els.installBtn, els.removeBtn, els.useBtn, fb];
        if (intent === 'complete') return [els.useBtn, els.removeBtn, els.installBtn, fb];
        if (intent === 'switch') return [els.removeBtn, els.installBtn, fb];
        return [els.cancelBtn, els.useBtn, els.removeBtn, els.installBtn, fb];
      },
      (els) => els.box || els.feedbackEl || els.statusEl || null
    );
    const captureTrackedFocus = focusHandoff.capture;
    const handoffFocusFor = focusHandoff.handoff;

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
      const prevFocus = captureTrackedFocus(els, ctx);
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
      if (!(ctx && ctx.skipHandoff)) {
        handoffFocusFor((ctx && ctx.focusIntent) || 'sync', prevFocus, els);
      }
    }

    async function refresh(opts) {
      const preserveStatus = Boolean(opts && opts.preserveStatus);
      const focusIntent = (opts && opts.focusIntent) || 'sync';
      const els = getElements();
      const trackedFocus = captureTrackedFocus(els, opts);
      let tempFocusTarget = null;
      if (typeof cfg.beforeRefresh === 'function') {
        const proceed = cfg.beforeRefresh(els, { preserveStatus, downloading: getDownloading(), setVisible });
        tempFocusTarget = handoffFocusFor(focusIntent, trackedFocus, els);
        if (proceed === false) return;
      } else if (!els.statusEl) {
        return;
      }

      const backend = getBackend();
      const getStatusFn = backend && rpc.getStatus ? backend[rpc.getStatus] : null;
      if (typeof getStatusFn !== 'function') {
        if (typeof cfg.onNoBackend === 'function') {
          cfg.onNoBackend(els, { preserveStatus, downloading: getDownloading(), setVisible, tr });
          handoffFocusFor(focusIntent, trackedFocus, els, tempFocusTarget);
        }
        return;
      }

      try {
        const st = await getStatusFn.call(backend);
        internalState.lastStatus = st || null;
        const applyPrev = trackedFocus || captureTrackedFocus(els);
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
          applyDefaultStatus(st, els, { preserveStatus, downloading: getDownloading(), skipHandoff: true });
        }
        handoffFocusFor(focusIntent, applyPrev, els, tempFocusTarget);
      } catch (err) {
        const errPrev = trackedFocus || captureTrackedFocus(els);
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
        handoffFocusFor('error', errPrev, els, tempFocusTarget);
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

      const prevFocus = captureTrackedFocus(els);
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
      handoffFocusFor('start', prevFocus, els);

      try {
        const args = typeof cfg.getInstallArgs === 'function'
          ? cfg.getInstallArgs(reqId, installCtx, startOpts)
          : [reqId];
        await installFn.apply(backend, args);
      } catch (err) {
        const errPrev = captureTrackedFocus(els);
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
        handoffFocusFor('error', errPrev, els);
        if (customHandled) return;
        await handleOperationError('install', err, els, backend, () => startInstall(startOpts), getRetryInstallLabel());
      }
    }

    async function handleOperationError(action, err, els, backend, onRetry, retryLabel) {
      const formatted = renderFeedbackError(err, onRetry, retryLabel);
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
        els.statusEl.textContent = formatFallbackStatusError(action, formatted);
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
        await handleOperationError('remove', err, els, backend, () => remove(), tr('modelRetryBtn'));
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

      const prevFocus = captureTrackedFocus(els);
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
        if (shouldRefresh) {
          await refresh({ focusIntent: 'complete', trackedFocus: prevFocus });
        } else {
          handoffFocusFor('complete', prevFocus, els);
        }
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
        if (shouldRefresh) {
          await refresh({ preserveStatus: true, focusIntent: 'cancel', trackedFocus: prevFocus });
        } else {
          handoffFocusFor('cancel', prevFocus, els);
        }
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
        await refresh(Object.assign(preserveStatus ? { preserveStatus: true } : {}, {
          focusIntent: 'error',
          trackedFocus: prevFocus,
        }));
      } else {
        handoffFocusFor('error', prevFocus, els);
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
          const currentEls = getElements();
          const prevFocus = captureTrackedFocus(currentEls);
          await cfg.onUse(currentEls, {
            tr,
            showToast,
            refresh: (refreshOpts) => refresh(Object.assign({ focusIntent: 'switch', trackedFocus: prevFocus }, refreshOpts)),
          });
          handoffFocusFor('switch', prevFocus, getElements());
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

  const CASCADE_FAST_MODEL_ID = 'syki-lite-v8-mini';
  const CASCADE_STRONG_MODEL_ID = 'syki-lite-v8.4';
  const CASCADE_SMALL_MODEL_ID = 'syki-small';

  function resolveCascadeStrongModelId(raw) {
    const trimmed = String(raw || '').trim().toLowerCase();
    return trimmed === CASCADE_SMALL_MODEL_ID ? CASCADE_SMALL_MODEL_ID : CASCADE_STRONG_MODEL_ID;
  }

  function getCascadeModelReadiness(st, strongModelIdArg) {
    const status = st || {};
    const strongModelId = resolveCascadeStrongModelId(strongModelIdArg);
    const fastInstalled = Boolean(status.v8MiniInstalled);
    const strongInstalled = strongModelId === CASCADE_SMALL_MODEL_ID
      ? Boolean(status.smallInstalled)
      : Boolean(status.v8_4Installed || status.v8_2Installed);
    const runtimeInstalled = Boolean(status.runtimeInstalled);
    const missingModels = [];
    if (!fastInstalled) missingModels.push(CASCADE_FAST_MODEL_ID);
    if (!strongInstalled) missingModels.push(strongModelId);
    if (missingModels.length === 0 && !runtimeInstalled) {
      missingModels.push(strongModelId);
    }
    const ready = fastInstalled && strongInstalled && runtimeInstalled;
    return {
      fastInstalled,
      strongInstalled,
      strongModelId,
      runtimeInstalled,
      missingModels,
      bothModelsInstalled: fastInstalled && strongInstalled,
      ready,
    };
  }

  function createCascadeModelController(spec, deps) {
    const cfg = spec || {};
    const d = deps || {};
    const ids = cfg.elements || {};
    const reqIdPrefix = cfg.reqIdPrefix || 'cascade_';
    const nextStepDelayMs = typeof cfg.nextStepDelayMs === 'number' ? cfg.nextStepDelayMs : 80;

    const state = {
      downloading: false,
      activeReqId: '',
      queue: [],
      queueIndex: 0,
      stepPct: 0,
      overallPct: 0,
      lastStatus: null,
      nextTimer: null,
      waitingNextStep: false,
      canceled: false,
      hfToken: '',
    };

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
        toggleEl: getEl(ids.toggle),
        strongSelectEl: getEl(ids.strongSelect),
        strongLabelEl: getEl(ids.strongLabel),
        fastStatusEl: getEl(ids.fastStatus),
        strongStatusEl: getEl(ids.strongStatus),
        missingGuideEl: getEl(ids.missingGuide),
        dlStatusEl: getEl(ids.dlStatus),
        progEl: getEl(ids.progress),
        actions: getEl(ids.actions),
        installBtn: getEl(ids.installBtn),
        cancelBtn: getEl(ids.cancelBtn),
        feedbackEl: getEl(ids.feedback),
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
      if (el.classList && typeof el.classList.toggle === 'function') {
        el.classList.toggle('hidden', !visible);
      } else {
        el.hidden = !visible;
      }
    }

    function isVisible(el) {
      if (!el) return false;
      if (el.classList && typeof el.classList.contains === 'function') {
        return !el.classList.contains('hidden');
      }
      return !el.hidden;
    }

    const focusHandoff = createSectionFocusHandoff(
      getDoc,
      (els) => [els.installBtn, els.cancelBtn, els.actions, els.feedbackEl].filter(Boolean),
      (intent, els) => (intent === 'start' || state.downloading
        ? [els.cancelBtn, els.installBtn, els.toggleEl]
        : [els.installBtn, els.toggleEl])
    );
    const captureTrackedFocus = focusHandoff.capture;
    const handoffFocusFor = focusHandoff.handoff;

    function syncBoxVisibility(elsArg) {
      const els = elsArg || getElements();
      if (!els.box) return;
      const showBox = Boolean((els.toggleEl && els.toggleEl.checked) || state.downloading);
      setVisible(els.box, showBox);
    }

    function syncActionsVisibility(elsArg, opts) {
      const els = elsArg || getElements();
      if (!els.actions) return;
      const prevFocus = captureTrackedFocus(els, opts);
      const showActions = Boolean(isVisible(els.installBtn) || isVisible(els.cancelBtn));
      setVisible(els.actions, showActions);
      if (!(opts && opts.skipHandoff)) {
        handoffFocusFor((opts && opts.focusIntent) || 'sync', prevFocus, els);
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
        setVisible(el, false);
      }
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
        const els = getElements();
        rendered = Boolean(ml.renderInlineError(el, {
          message: formatted.message,
          detail: formatted.detail,
          onRetry: onRetry,
          retryLabel: retryLabel,
          fallbackFocusEl: () => [els.cancelBtn, els.installBtn, els.toggleEl].filter(Boolean),
          t: tr,
          doc: getDoc() || undefined,
        }));
      }
      return Object.assign({}, formatted, { rendered });
    }

    function isOtherDownloadActive(st) {
      if (typeof cfg.isOtherDownloading === 'function' && cfg.isOtherDownloading()) {
        return true;
      }
      return Boolean(!state.downloading && st && st.installing);
    }

    function setBadgeState(el, installed) {
      if (!el) return;
      el.textContent = tr(installed ? 'cascadeModelInstalled' : 'cascadeModelMissing');
      if (el.classList && typeof el.classList.toggle === 'function') {
        el.classList.toggle('is-installed', Boolean(installed));
        el.classList.toggle('is-missing', !installed);
      }
    }

    function getSelectedStrongModelId(elsArg) {
      const els = elsArg || getElements();
      return resolveCascadeStrongModelId(els.strongSelectEl && els.strongSelectEl.value);
    }

    function getInstallButtonLabel(readiness) {
      if (!readiness.fastInstalled && !readiness.strongInstalled) {
        return tr('cascadeDownloadMissingBothBtn');
      }
      if (!readiness.fastInstalled) {
        return tr('cascadeDownloadMissingFastBtn');
      }
      if (!readiness.strongInstalled) {
        return readiness.strongModelId === CASCADE_SMALL_MODEL_ID
          ? tr('cascadeDownloadMissingSmallBtn')
          : tr('cascadeDownloadMissingStrongBtn');
      }
      return tr('cascadeDownloadRuntimeBtn');
    }

    function getModelDisplayName(modelId) {
      if (modelId === CASCADE_FAST_MODEL_ID) return tr('cascadeFastModelLabel');
      if (modelId === CASCADE_SMALL_MODEL_ID) return tr('cascadeStrongSmallLabel');
      return tr('cascadeStrongModelLabel');
    }

    function syncStrongLabel(els, strongModelId) {
      if (!els.strongLabelEl) return;
      els.strongLabelEl.textContent = strongModelId === CASCADE_SMALL_MODEL_ID
        ? tr('cascadeStrongSmallLabel')
        : tr('cascadeStrongModelLabel');
    }

    function updateGuide(elsArg, opts) {
      const els = elsArg || getElements();
      syncBoxVisibility(els);
      syncActionsVisibility(els, opts);
      if (!els.missingGuideEl) return;
      const strongModelId = getSelectedStrongModelId(els);
      const readiness = state.lastStatus ? getCascadeModelReadiness(state.lastStatus, strongModelId) : null;
      const toggleOn = Boolean(els.toggleEl && els.toggleEl.checked);
      const showGuide = Boolean(toggleOn && readiness && !readiness.ready && !state.downloading);
      if (showGuide) {
        els.missingGuideEl.textContent = readiness.bothModelsInstalled && !readiness.runtimeInstalled
          ? tr('cascadeRuntimeMissing')
          : tr('cascadeMissingBothGuide');
      }
      setVisible(els.missingGuideEl, showGuide);
    }

    function syncStatus(st, opts) {
      const preserveDlStatus = Boolean(opts && opts.preserveDlStatus);
      const focusIntent = (opts && opts.focusIntent) || (state.downloading ? 'start' : 'sync');
      state.lastStatus = st || null;
      const els = getElements();
      const prevFocus = captureTrackedFocus(els, opts);
      const strongModelId = getSelectedStrongModelId(els);
      const readiness = getCascadeModelReadiness(st, strongModelId);

      syncStrongLabel(els, strongModelId);
      setBadgeState(els.fastStatusEl, readiness.fastInstalled);
      setBadgeState(els.strongStatusEl, readiness.strongInstalled);

      const otherBusy = isOtherDownloadActive(st);
      if (state.downloading) {
        if (els.installBtn) {
          setVisible(els.installBtn, false);
          els.installBtn.disabled = true;
        }
        setVisible(els.cancelBtn, true);
        if (els.progEl) {
          setVisible(els.progEl, true);
          els.progEl.value = state.overallPct;
        }
        if (els.dlStatusEl) setVisible(els.dlStatusEl, true);
      } else {
        setVisible(els.cancelBtn, false);
        if (els.progEl) {
          setVisible(els.progEl, false);
          els.progEl.value = 0;
        }
        if (els.installBtn) {
          const needDownload = !readiness.ready;
          els.installBtn.textContent = getInstallButtonLabel(readiness);
          setVisible(els.installBtn, needDownload);
          els.installBtn.disabled = otherBusy;
        }
        if (els.dlStatusEl && !preserveDlStatus) {
          if (otherBusy) {
            els.dlStatusEl.textContent = tr('cascadeDownloadOtherBusy');
            setVisible(els.dlStatusEl, true);
          } else {
            els.dlStatusEl.textContent = '';
            setVisible(els.dlStatusEl, false);
          }
        }
      }

      syncBoxVisibility(els);
      syncActionsVisibility(els, { skipHandoff: true });
      updateGuide(els, { skipHandoff: true });
      handoffFocusFor(focusIntent, prevFocus, els);
      return readiness;
    }

    async function refresh(opts) {
      const preserveDlStatus = Boolean(opts && opts.preserveDlStatus);
      const focusIntent = (opts && opts.focusIntent) || 'sync';
      const trackedFocus = captureTrackedFocus(getElements(), opts);
      if (opts && opts.status) {
        return syncStatus(opts.status, { preserveDlStatus, focusIntent, trackedFocus });
      }
      const backend = getBackend();
      if (!backend || typeof backend.getLiteStatus !== 'function') {
        const els = getElements();
        const prevFocus = trackedFocus || captureTrackedFocus(els);
        setBadgeState(els.fastStatusEl, false);
        setBadgeState(els.strongStatusEl, false);
        setVisible(els.missingGuideEl, false);
        setVisible(els.installBtn, false);
        setVisible(els.cancelBtn, false);
        setVisible(els.progEl, false);
        syncBoxVisibility(els);
        syncActionsVisibility(els, { skipHandoff: true });
        handoffFocusFor(focusIntent, prevFocus, els);
        return null;
      }
      try {
        const st = await backend.getLiteStatus();
        const applyPrev = trackedFocus || captureTrackedFocus(getElements());
        return syncStatus(st, { preserveDlStatus, focusIntent, trackedFocus: applyPrev });
      } catch (err) {
        const els = getElements();
        const errPrev = trackedFocus || captureTrackedFocus(els);
        syncBoxVisibility(els);
        syncActionsVisibility(els, { skipHandoff: true });
        handoffFocusFor('error', errPrev, els);
        const formatted = renderFeedbackError(err, () => refresh());
        if (!formatted.rendered && els.dlStatusEl) {
          els.dlStatusEl.textContent = tr('modelStatusFailed', { err: formatted.message });
          setVisible(els.dlStatusEl, true);
        }
        return null;
      }
    }

    function clearNextTimer() {
      if (state.nextTimer !== null) {
        clearTimeout(state.nextTimer);
        state.nextTimer = null;
      }
    }

    function finishDownloadState(opts) {
      const els = getElements();
      const prevFocus = captureTrackedFocus(els, opts);
      clearNextTimer();
      state.waitingNextStep = false;
      state.canceled = false;
      state.downloading = false;
      state.activeReqId = '';
      state.queue = [];
      state.queueIndex = 0;
      state.stepPct = 0;
      state.overallPct = 0;
      if (typeof cfg.onDownloadingChanged === 'function') {
        cfg.onDownloadingChanged(false);
      }
      syncBoxVisibility(els);
      syncActionsVisibility(els, { skipHandoff: true });
      if (!(opts && opts.skipHandoff)) {
        handoffFocusFor((opts && opts.focusIntent) || 'sync', prevFocus, els);
      }
    }

    async function finalizeCanceled(opts) {
      const els = getElements();
      const prevFocus = captureTrackedFocus(els, opts);
      finishDownloadState({ trackedFocus: prevFocus, focusIntent: 'cancel' });
      clearFeedback();
      if (els.dlStatusEl) {
        els.dlStatusEl.textContent = tr('localDownloadCanceled');
        setVisible(els.dlStatusEl, true);
      }
      await refresh({ preserveDlStatus: true, trackedFocus: prevFocus, focusIntent: 'cancel' });
      if (typeof cfg.onAfterChange === 'function') cfg.onAfterChange();
    }

    async function startStep(index, opts) {
      if (!state.downloading || state.canceled) {
        if (state.downloading) await finalizeCanceled(opts);
        return;
      }
      const backend = getBackend();
      const prevFocus = captureTrackedFocus(getElements(), opts);
      if (!backend || typeof backend.installLiteAsync !== 'function') {
        finishDownloadState({ trackedFocus: prevFocus, focusIntent: 'error' });
        return;
      }
      const modelId = state.queue[index];
      if (!modelId) {
        finishDownloadState({ trackedFocus: prevFocus, focusIntent: 'complete' });
        return;
      }

      state.queueIndex = index;
      state.stepPct = 0;
      const totalSteps = state.queue.length || 1;
      state.overallPct = Math.round((index * 100) / totalSteps);

      const nowFn = typeof d.now === 'function' ? d.now : () => Date.now();
      const reqId = `${reqIdPrefix}${nowFn()}_${index}`;
      state.activeReqId = reqId;

      const els = getElements();
      if (els.installBtn) {
        setVisible(els.installBtn, false);
        els.installBtn.disabled = true;
      }
      setVisible(els.cancelBtn, true);
      if (els.progEl) {
        setVisible(els.progEl, true);
        els.progEl.value = state.overallPct;
      }
      if (els.dlStatusEl) {
        els.dlStatusEl.textContent = tr('cascadeDownloadPreparing', {
          step: index + 1,
          total: totalSteps,
          model: getModelDisplayName(modelId),
        });
        setVisible(els.dlStatusEl, true);
      }
      syncBoxVisibility(els);
      syncActionsVisibility(els, { skipHandoff: true });
      updateGuide(els, { skipHandoff: true });
      handoffFocusFor('start', prevFocus, els);

      try {
        await backend.installLiteAsync(reqId, modelId, state.hfToken);
      } catch (err) {
        const errPrev = captureTrackedFocus(getElements());
        finishDownloadState({ trackedFocus: errPrev, focusIntent: 'error', skipHandoff: true });
        const formatted = renderFeedbackError(
          err,
          () => startInstallMissing(),
          tr('modelRetryInstallBtn')
        );
        if (!formatted.rendered && els.dlStatusEl) {
          els.dlStatusEl.textContent = tr('modelInstallFailed', { err: formatted.message });
          setVisible(els.dlStatusEl, true);
        }
        await refresh({ preserveDlStatus: !formatted.rendered, trackedFocus: errPrev, focusIntent: 'error' });
        if (typeof cfg.onAfterChange === 'function') cfg.onAfterChange();
      }
    }

    async function startInstallMissing() {
      const backend = getBackend();
      if (!backend || typeof backend.installLiteAsync !== 'function' || state.downloading) return;
      if (isOtherDownloadActive(state.lastStatus)) return;

      const prevFocus = captureTrackedFocus(getElements());
      clearFeedback();
      let st = state.lastStatus;
      if (!st && typeof backend.getLiteStatus === 'function') {
        try {
          st = await backend.getLiteStatus();
          state.lastStatus = st;
        } catch (err) {
          renderFeedbackError(err, () => startInstallMissing(), tr('modelRetryInstallBtn'));
          return;
        }
      }
      const readiness = getCascadeModelReadiness(st, getSelectedStrongModelId());
      if (readiness.ready || readiness.missingModels.length === 0) {
        syncStatus(st, { trackedFocus: prevFocus, focusIntent: 'complete' });
        return;
      }

      state.downloading = true;
      state.waitingNextStep = false;
      state.canceled = false;
      state.queue = readiness.missingModels.slice();
      state.queueIndex = 0;
      state.stepPct = 0;
      state.overallPct = 0;
      state.hfToken = typeof cfg.getHfToken === 'function' ? String(cfg.getHfToken() || '') : '';
      if (typeof cfg.onDownloadingChanged === 'function') {
        cfg.onDownloadingChanged(true);
      }
      if (typeof cfg.onAfterChange === 'function') cfg.onAfterChange();

      await startStep(0, { trackedFocus: prevFocus });
    }

    async function cancelInstall() {
      const waiting = state.nextTimer !== null || state.waitingNextStep;
      state.canceled = true;
      clearNextTimer();
      state.waitingNextStep = false;
      if (waiting && state.downloading) {
        await finalizeCanceled();
        return;
      }
      try {
        const backend = getBackend();
        if (backend && typeof backend.cancelLiteInstall === 'function') {
          await backend.cancelLiteInstall();
        }
      } catch (err) {
        renderFeedbackError(err);
      }
    }

    async function onInstallEvent(reqId, stage, evState, done, total, message) {
      const reqStr = String(reqId || '');
      if (!state.downloading) return;
      if (state.activeReqId && reqStr && reqStr !== state.activeReqId) return;

      const els = getElements();
      const totalSteps = state.queue.length || 1;
      const currentModelId = state.queue[state.queueIndex] || CASCADE_STRONG_MODEL_ID;

      if (evState === 'progress') {
        const pct = total > 0 ? Math.min(100, Math.round((done * 100) / total)) : 0;
        state.stepPct = pct;
        state.overallPct = Math.min(100, Math.round(((state.queueIndex * 100) + pct) / totalSteps));
        if (els.progEl) {
          setVisible(els.progEl, true);
          els.progEl.value = state.overallPct;
        }
        const stageKey = stage === 'runtime'
          ? 'localStageRuntime'
          : (stage === 'metadata' ? 'localStageMetadata' : 'localStageModel');
        if (els.dlStatusEl) {
          els.dlStatusEl.textContent = tr('cascadeDownloadProgress', {
            step: state.queueIndex + 1,
            total: totalSteps,
            model: getModelDisplayName(currentModelId),
            stage: tr(stageKey),
            pct,
            done: formatBytes(done),
            totalBytes: formatBytes(total),
          });
          setVisible(els.dlStatusEl, true);
        }
        return;
      }

      if (evState === 'completed') {
        const nextIndex = state.queueIndex + 1;
        if (nextIndex < state.queue.length) {
          // Update optimistic badge for the just-completed model while advancing to the next step.
          const patched = Object.assign({}, state.lastStatus || {}, { runtimeInstalled: true });
          if (currentModelId === CASCADE_FAST_MODEL_ID) patched.v8MiniInstalled = true;
          if (currentModelId === CASCADE_STRONG_MODEL_ID) patched.v8_4Installed = true;
          if (currentModelId === CASCADE_SMALL_MODEL_ID) patched.smallInstalled = true;
          state.lastStatus = patched;
          const strongModelId = getSelectedStrongModelId(els);
          const readiness = getCascadeModelReadiness(patched, strongModelId);
          setBadgeState(els.fastStatusEl, readiness.fastInstalled);
          setBadgeState(els.strongStatusEl, readiness.strongInstalled);

          if (state.canceled) {
            await finalizeCanceled();
            return;
          }
          state.waitingNextStep = true;
          const runNext = () => {
            state.nextTimer = null;
            state.waitingNextStep = false;
            if (!state.downloading || state.canceled) return;
            startStep(nextIndex);
          };
          if (typeof d.scheduleNext === 'function') {
            d.scheduleNext(runNext);
          } else if (nextStepDelayMs > 0) {
            state.nextTimer = setTimeout(runNext, nextStepDelayMs);
          } else {
            runNext();
          }
          return;
        }

        const prevFocus = captureTrackedFocus(els);
        finishDownloadState({ trackedFocus: prevFocus, focusIntent: 'complete' });
        clearFeedback();
        if (typeof d.invalidateCapabilities === 'function') d.invalidateCapabilities();
        if (typeof d.showMessage === 'function') {
          d.showMessage(tr('cascadeDownloadAllDone'), 3500);
        }
        await refresh({ trackedFocus: prevFocus, focusIntent: 'complete' });
        if (typeof cfg.onAfterChange === 'function') cfg.onAfterChange();
        return;
      }

      if (evState === 'canceled') {
        await finalizeCanceled();
        return;
      }

      // Error / unknown terminal state
      const prevFocus = captureTrackedFocus(els);
      finishDownloadState({ trackedFocus: prevFocus, focusIntent: 'error' });
      const formatted = renderFeedbackError(
        message || 'unknown error',
        () => startInstallMissing(),
        tr('modelRetryInstallBtn')
      );
      if (!formatted.rendered && els.dlStatusEl) {
        els.dlStatusEl.textContent = tr('modelInstallFailed', { err: formatted.message });
        setVisible(els.dlStatusEl, true);
      }
      await refresh({ preserveDlStatus: !formatted.rendered, trackedFocus: prevFocus, focusIntent: 'error' });
      if (typeof cfg.onAfterChange === 'function') cfg.onAfterChange();
    }

    function bindButtons() {
      const els = getElements();
      if (els.installBtn) {
        els.installBtn.onclick = () => { startInstallMissing(); };
      }
      if (els.cancelBtn) {
        els.cancelBtn.onclick = () => { cancelInstall(); };
      }
      if (els.toggleEl && typeof els.toggleEl.addEventListener === 'function') {
        els.toggleEl.addEventListener('change', () => {
          const currentEls = getElements();
          syncBoxVisibility(currentEls);
          syncActionsVisibility(currentEls);
          updateGuide(currentEls);
          if (els.toggleEl.checked && !state.lastStatus) {
            refresh();
          }
        });
      }
      if (els.strongSelectEl && typeof els.strongSelectEl.addEventListener === 'function') {
        els.strongSelectEl.addEventListener('change', () => {
          if (state.lastStatus) {
            syncStatus(state.lastStatus);
          } else {
            const currentEls = getElements();
            syncStrongLabel(currentEls, getSelectedStrongModelId(currentEls));
          }
        });
      }
    }

    function getState() {
      return {
        downloading: state.downloading,
        activeReqId: state.activeReqId,
        queue: state.queue.slice(),
        queueIndex: state.queueIndex,
        stepPct: state.stepPct,
        overallPct: state.overallPct,
        lastStatus: state.lastStatus,
      };
    }

    return {
      refresh,
      syncStatus,
      updateGuide,
      startInstallMissing,
      cancelInstall,
      onInstallEvent,
      bindButtons,
      getState,
    };
  }

  const api = {
    createLocalModelController,
    createCascadeModelController,
    getCascadeModelReadiness,
    formatBytes,
  };

  global.LocalModelController = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
