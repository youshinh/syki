// Shared model lifecycle controller for local AI models (syki-decision, syki-lite, syki-filter, speech parts).
// Provides:
//   1. try/catch/finally wrappers for status, install, cancel, and remove RPCs so downloading/removing flags never freeze.
//   2. Inline localized error recovery strips (plain localized reason, optional Details toggle, Retry button).
//   3. Inline two-step removal confirmation strips (model name + approximate size, Confirm Remove / Cancel; no window.confirm).
(function (global) {
  'use strict';

  function defaultTranslate(key, params) {
    let s = String(key || '');
    if (params && typeof params === 'object') {
      Object.keys(params).forEach((k) => {
        s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
      });
    }
    return s;
  }

  function formatErr(err, lang, tr) {
    if (global.GoText && typeof global.GoText.formatError === 'function') {
      return global.GoText.formatError(err, lang || 'en', tr);
    }
    const msg = err && typeof err === 'object' ? String(err.message || err) : String(err == null ? '' : err);
    return { message: msg || 'Error', code: (err && err.code) || '', detail: '' };
  }

  function clearContainer(container) {
    if (!container) return;
    if (typeof container.replaceChildren === 'function') {
      container.replaceChildren();
    } else {
      container.innerHTML = '';
    }
    if (container.classList && typeof container.classList.add === 'function') {
      container.classList.add('hidden');
    }
  }

  function showContainer(container) {
    if (!container) return;
    if (container.classList && typeof container.classList.remove === 'function') {
      container.classList.remove('hidden');
    }
  }

  function renderInlineError(container, opts) {
    if (!container) return null;
    const o = opts || {};
    const doc = o.doc || container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createElement !== 'function') return null;
    const tr = typeof o.t === 'function' ? o.t : defaultTranslate;

    clearContainer(container);
    showContainer(container);

    const strip = doc.createElement('div');
    strip.className = 'model-error-strip';
    strip.setAttribute('role', 'alert');

    const row = doc.createElement('div');
    row.className = 'model-error-strip-row';

    const msgEl = doc.createElement('span');
    msgEl.className = 'model-error-strip-msg';
    msgEl.textContent = String(o.message || tr('errCodeUnknown'));
    row.appendChild(msgEl);

    const actions = doc.createElement('div');
    actions.className = 'model-error-strip-actions';

    let detailsPre = null;
    if (o.detail) {
      const detailsBtn = doc.createElement('button');
      detailsBtn.type = 'button';
      detailsBtn.className = 'btn-secondary btn-sm model-error-details-btn';
      detailsBtn.textContent = tr('modelDetailsBtn');
      detailsBtn.setAttribute('aria-expanded', 'false');

      detailsPre = doc.createElement('pre');
      detailsPre.className = 'model-error-details hidden';
      detailsPre.textContent = String(o.detail);

      detailsBtn.addEventListener('click', () => {
        const isHidden = detailsPre.classList.contains('hidden');
        detailsPre.classList.toggle('hidden', !isHidden);
        detailsBtn.setAttribute('aria-expanded', isHidden ? 'true' : 'false');
        detailsBtn.textContent = isHidden ? tr('modelHideDetailsBtn') : tr('modelDetailsBtn');
      });
      actions.appendChild(detailsBtn);
    }

    if (typeof o.onRetry === 'function') {
      const retryBtn = doc.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn-primary btn-sm model-error-retry-btn';
      retryBtn.textContent = o.retryLabel || tr('modelRetryBtn');
      retryBtn.addEventListener('click', () => {
        clearContainer(container);
        o.onRetry();
      });
      actions.appendChild(retryBtn);
    }

    if (actions.childNodes && actions.childNodes.length > 0) {
      row.appendChild(actions);
    }
    strip.appendChild(row);
    if (detailsPre) strip.appendChild(detailsPre);
    container.appendChild(strip);
    return strip;
  }

  function renderRemoveConfirm(container, opts) {
    if (!container) return null;
    const o = opts || {};
    const doc = o.doc || container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createElement !== 'function') return null;
    const tr = typeof o.t === 'function' ? o.t : defaultTranslate;

    clearContainer(container);
    showContainer(container);

    const strip = doc.createElement('div');
    strip.className = 'model-remove-confirm-strip';
    strip.setAttribute('role', 'region');

    const prompt = doc.createElement('span');
    prompt.className = 'model-remove-confirm-msg';
    prompt.textContent = tr('modelRemoveConfirmPrompt', {
      name: o.name || '',
      size: o.sizeLabel || '?'
    });
    strip.appendChild(prompt);

    const actions = doc.createElement('div');
    actions.className = 'model-remove-confirm-actions';

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-secondary btn-sm model-confirm-cancel-btn';
    cancelBtn.textContent = tr('modelCancelBtn');
    cancelBtn.addEventListener('click', () => {
      clearContainer(container);
      if (typeof o.onCancel === 'function') o.onCancel();
    });

    const confirmBtn = doc.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'btn-danger btn-sm model-confirm-remove-btn';
    confirmBtn.textContent = tr('modelConfirmRemoveBtn');
    confirmBtn.addEventListener('click', () => {
      clearContainer(container);
      if (typeof o.onConfirm === 'function') o.onConfirm();
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    strip.appendChild(actions);
    container.appendChild(strip);
    return strip;
  }

  function createController(options) {
    const opts = options || {};
    const getLang = typeof opts.getLang === 'function' ? opts.getLang : () => 'en';
    const tr = typeof opts.t === 'function' ? opts.t : defaultTranslate;
    const getFeedbackEl = typeof opts.getFeedbackEl === 'function' ? opts.getFeedbackEl : () => opts.feedbackEl || null;
    const onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : () => {};

    const state = {
      phase: 'idle', // 'idle' | 'checking' | 'downloading' | 'removing' | 'confirming' | 'error'
      downloading: false,
      removing: false,
      confirmingRemove: false,
      lastError: null
    };

    function notify() {
      onStateChange({
        phase: state.phase,
        downloading: state.downloading,
        removing: state.removing,
        confirmingRemove: state.confirmingRemove,
        lastError: state.lastError
      });
    }

    function clearFeedback() {
      state.confirmingRemove = false;
      state.lastError = null;
      if (!state.downloading && !state.removing) state.phase = 'idle';
      clearContainer(getFeedbackEl());
      notify();
    }

    function showError(err, errOpts) {
      const eo = errOpts || {};
      const formatted = formatErr(err, getLang(), tr);
      const primaryMsg = eo.prefixKey
        ? tr(eo.prefixKey, { err: formatted.message })
        : formatted.message;
      state.downloading = false;
      state.removing = false;
      state.confirmingRemove = false;
      state.phase = 'error';
      state.lastError = {
        message: primaryMsg,
        code: formatted.code,
        detail: formatted.detail
      };
      const el = getFeedbackEl();
      if (el) {
        renderInlineError(el, {
          message: primaryMsg,
          detail: formatted.detail,
          onRetry: eo.onRetry,
          retryLabel: eo.retryLabel,
          t: tr,
          doc: opts.doc
        });
      }
      notify();
      return state.lastError;
    }

    async function runStatus(fetchFn, onRetry) {
      state.phase = state.downloading ? 'downloading' : 'checking';
      notify();
      try {
        const result = await fetchFn();
        state.lastError = null;
        if (!state.downloading && !state.removing && !state.confirmingRemove) {
          state.phase = 'idle';
          clearContainer(getFeedbackEl());
        }
        notify();
        return { ok: true, value: result };
      } catch (err) {
        const errorInfo = showError(err, {
          prefixKey: 'modelStatusFailed',
          onRetry: onRetry || (() => runStatus(fetchFn, onRetry))
        });
        return { ok: false, error: errorInfo };
      }
    }

    async function runInstall(installFn, installOpts) {
      const io = installOpts || {};
      if (state.downloading) return { ok: false, busy: true };
      clearFeedback();
      state.downloading = true;
      state.phase = 'downloading';
      notify();
      try {
        const result = await installFn();
        return { ok: true, value: result };
      } catch (err) {
        const errorInfo = showError(err, {
          prefixKey: io.prefixKey || 'modelInstallFailed',
          retryLabel: io.retryLabel || tr('modelRetryInstallBtn'),
          onRetry: io.onRetry || (() => runInstall(installFn, io))
        });
        return { ok: false, error: errorInfo };
      } finally {
        if (state.phase === 'error') {
          state.downloading = false;
          notify();
        }
      }
    }

    function finishInstall(outcome, finishOpts) {
      const fo = finishOpts || {};
      state.downloading = false;
      if (outcome === 'error') {
        showError(fo.error || fo.message || 'Install failed', {
          prefixKey: fo.prefixKey,
          retryLabel: fo.retryLabel || tr('modelRetryInstallBtn'),
          onRetry: fo.onRetry
        });
        return;
      }
      state.phase = 'idle';
      state.lastError = null;
      clearContainer(getFeedbackEl());
      notify();
    }

    async function runCancel(cancelFn) {
      try {
        if (typeof cancelFn === 'function') await cancelFn();
        return { ok: true };
      } catch (err) {
        const errorInfo = showError(err, {});
        return { ok: false, error: errorInfo };
      }
    }

    function requestRemove(removeOpts) {
      const ro = removeOpts || {};
      if (state.downloading || state.removing) return false;
      state.confirmingRemove = true;
      state.phase = 'confirming';
      state.lastError = null;
      notify();
      const el = getFeedbackEl();
      if (!el) return false;
      renderRemoveConfirm(el, {
        name: ro.name,
        sizeLabel: ro.sizeLabel,
        t: tr,
        doc: opts.doc,
        onCancel: () => {
          state.confirmingRemove = false;
          state.phase = 'idle';
          notify();
          if (typeof ro.onCancel === 'function') ro.onCancel();
        },
        onConfirm: () => {
          runRemove(ro.removeFn, ro);
        }
      });
      return true;
    }

    async function runRemove(removeFn, removeOpts) {
      const ro = removeOpts || {};
      state.confirmingRemove = false;
      state.removing = true;
      state.phase = 'removing';
      notify();
      try {
        const result = await removeFn();
        if (typeof result === 'string' && result.trim() !== '') {
          throw new Error(result.trim());
        }
        state.lastError = null;
        state.phase = 'idle';
        clearContainer(getFeedbackEl());
        if (typeof ro.onSuccess === 'function') ro.onSuccess(result);
        return { ok: true, value: result };
      } catch (err) {
        const errorInfo = showError(err, {
          prefixKey: 'modelRemoveFailed',
          onRetry: () => runRemove(removeFn, ro)
        });
        if (typeof ro.onError === 'function') ro.onError(errorInfo);
        return { ok: false, error: errorInfo };
      } finally {
        state.removing = false;
        if (state.phase === 'removing') state.phase = 'idle';
        notify();
      }
    }

    return {
      state,
      clearFeedback,
      showError,
      runStatus,
      runInstall,
      finishInstall,
      runCancel,
      requestRemove,
      runRemove
    };
  }

  const api = {
    createController,
    renderInlineError,
    renderRemoveConfirm,
    clearContainer,
    formatError: formatErr
  };

  global.ModelLifecycle = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
