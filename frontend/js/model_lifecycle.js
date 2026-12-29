// Shared DOM helpers for local AI model lifecycle feedback (syki-decision, syki-lite, syki-filter, speech parts).
// Provides:
//   1. Container clearing helper (clearContainer).
//   2. Inline localized error recovery strips (plain localized reason, optional Details toggle, Retry button).
//   3. Inline two-step removal confirmation strips (model name + approximate size, Confirm Remove / Cancel; no window.confirm).
(function (global) {
  'use strict';

  function defaultTranslate(key, params) {
    const p = (global && global.SykiPlatform) || (typeof require === 'function' ? require('./platform.js') : null);
    return p && typeof p.defaultTranslate === 'function' ? p.defaultTranslate(key, params) : String(key || '');
  }

  let uidSeq = 0;

  function nextId(prefix) {
    uidSeq += 1;
    return String(prefix || 'model-lifecycle') + '-' + uidSeq;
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

  function restoreAfterAsync(result, doc, candidates, container) {
    if (!result || typeof result.then !== 'function') return;
    const recheck = () => {
      const a11y = resolveA11y('restoreFocus');
      if (!a11y) return;
      const active = doc && doc.activeElement ? doc.activeElement : null;
      if (!active || active === (doc && doc.body) || !a11y.canFocusNode(active, doc)) {
        a11y.restoreFocus(doc, candidates, container, { findNearby: true });
      }
    };
    result.then(recheck, recheck);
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

  function prepareInlineStrip(container, opts) {
    if (!container) return null;
    const o = opts || {};
    const doc = o.doc || container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createElement !== 'function') return null;
    const tr = typeof o.t === 'function' ? o.t : defaultTranslate;
    const a11y = resolveA11y('captureOpener');
    const opener = a11y && typeof a11y.captureOpener === 'function'
      ? a11y.captureOpener(doc, o.returnFocusEl, container)
      : null;
    clearContainer(container);
    showContainer(container);
    return { o, doc, tr, opener };
  }

  function renderInlineError(container, opts) {
    const ctx = prepareInlineStrip(container, opts);
    if (!ctx) return null;
    const { o, doc, tr, opener } = ctx;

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
      const detailsId = nextId('model-error-details');
      const detailsBtn = doc.createElement('button');
      detailsBtn.type = 'button';
      detailsBtn.className = 'btn-secondary btn-sm model-error-details-btn';
      detailsBtn.textContent = tr('modelDetailsBtn');
      detailsBtn.setAttribute('aria-expanded', 'false');
      detailsBtn.setAttribute('aria-controls', detailsId);

      detailsPre = doc.createElement('pre');
      detailsPre.id = detailsId;
      if (typeof detailsPre.setAttribute === 'function') detailsPre.setAttribute('id', detailsId);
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
        const res = o.onRetry();
        const targets = [o.returnFocusEl, o.fallbackFocusEl, opener];
        const a11y = resolveA11y('restoreFocus');
        if (a11y && typeof a11y.restoreFocus === 'function') {
          a11y.restoreFocus(doc, targets, container, { findNearby: true });
        }
        restoreAfterAsync(res, doc, [o.fallbackFocusEl, o.returnFocusEl, opener], container);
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
    const ctx = prepareInlineStrip(container, opts);
    if (!ctx) return null;
    const { o, doc, tr, opener } = ctx;

    const promptId = nextId('model-remove-confirm-msg');

    const strip = doc.createElement('div');
    strip.className = 'model-remove-confirm-strip';
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-labelledby', promptId);

    const prompt = doc.createElement('span');
    prompt.id = promptId;
    if (typeof prompt.setAttribute === 'function') prompt.setAttribute('id', promptId);
    prompt.className = 'model-remove-confirm-msg';
    prompt.textContent = tr('modelRemoveConfirmPrompt', {
      name: o.name || '',
      size: o.sizeLabel || '?'
    });
    strip.appendChild(prompt);

    const actions = doc.createElement('div');
    actions.className = 'model-remove-confirm-actions';

    function dismissCancel() {
      clearContainer(container);
      if (typeof o.onCancel === 'function') o.onCancel();
      const a11y = resolveA11y('restoreFocus');
      if (a11y && typeof a11y.restoreFocus === 'function') {
        a11y.restoreFocus(doc, [opener, o.fallbackFocusEl], container, { findNearby: true });
      }
    }

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-secondary btn-sm model-confirm-cancel-btn';
    cancelBtn.textContent = tr('modelCancelBtn');
    cancelBtn.addEventListener('click', dismissCancel);

    const confirmBtn = doc.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'btn-danger btn-sm model-confirm-remove-btn';
    confirmBtn.textContent = tr('modelConfirmRemoveBtn');
    confirmBtn.addEventListener('click', () => {
      clearContainer(container);
      const res = typeof o.onConfirm === 'function' ? o.onConfirm() : undefined;
      const a11y = resolveA11y('restoreFocus');
      if (a11y && typeof a11y.restoreFocus === 'function') {
        a11y.restoreFocus(doc, [o.fallbackFocusEl, opener], container, { findNearby: true });
      }
      restoreAfterAsync(res, doc, [o.fallbackFocusEl, opener], container);
    });

    if (typeof strip.addEventListener === 'function') {
      strip.addEventListener('keydown', (e) => {
        const a11y = resolveA11y('isImeComposingKey');
        if (!e || (a11y && typeof a11y.isImeComposingKey === 'function' && a11y.isImeComposingKey(e)) || e.key !== 'Escape') return;
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        dismissCancel();
      });
    }

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    strip.appendChild(actions);
    container.appendChild(strip);

    const a11y = (o.a11y && typeof o.a11y.announce === 'function') ? o.a11y : resolveA11y('announce');
    if (a11y && typeof a11y.announce === 'function') {
      a11y.announce(prompt.textContent, 'polite', doc);
    }
    if (typeof cancelBtn.focus === 'function') {
      cancelBtn.focus();
    }
    return strip;
  }

  const api = {
    renderInlineError,
    renderRemoveConfirm,
    clearContainer,
    resolveA11y
  };

  global.ModelLifecycle = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
