// Shared DOM helpers for local AI model lifecycle feedback (syki-decision, syki-lite, syki-filter, speech parts).
// Provides:
//   1. Container clearing helper (clearContainer).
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

  const api = {
    renderInlineError,
    renderRemoveConfirm,
    clearContainer
  };

  global.ModelLifecycle = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
