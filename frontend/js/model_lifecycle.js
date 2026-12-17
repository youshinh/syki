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

  let uidSeq = 0;

  function nextId(prefix) {
    uidSeq += 1;
    return String(prefix || 'model-lifecycle') + '-' + uidSeq;
  }

  function isImeComposingKey(e) {
    return !!(e && (e.isComposing || e.keyCode === 229));
  }

  function isVisible(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return true;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function canFocusNode(node, doc) {
    if (!node || node === (doc && doc.body)) return false;
    if (node.disabled || node.isConnected === false || typeof node.focus !== 'function') return false;
    if (node.classList && typeof node.classList.contains === 'function' && node.classList.contains('hidden')) return false;
    if (typeof node.getBoundingClientRect === 'function' && !isVisible(node)) return false;
    return true;
  }

  function collectFocusCandidates(input, out) {
    if (!input) return;
    if (typeof input === 'function') {
      collectFocusCandidates(input(), out);
      return;
    }
    if (Array.isArray(input)) {
      for (let i = 0; i < input.length; i++) {
        collectFocusCandidates(input[i], out);
      }
      return;
    }
    out.push(input);
  }

  function containsNode(parent, node) {
    return !!(parent && node && typeof parent.contains === 'function' && parent.contains(node));
  }

  function captureOpener(doc, explicitReturn, container) {
    const explicitList = [];
    collectFocusCandidates(explicitReturn, explicitList);
    if (explicitList.length > 0) return explicitList[0];
    const active = doc && doc.activeElement ? doc.activeElement : null;
    if (!active || active === (doc && doc.body) || containsNode(container, active)) return null;
    return active;
  }

  function findNearbyFocusable(container, doc) {
    let scope = container && container.parentElement ? container.parentElement : null;
    while (scope && scope !== (doc && doc.body)) {
      if (typeof scope.querySelectorAll === 'function') {
        const list = scope.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])');
        for (let i = 0; i < list.length; i++) {
          const el = list[i];
          if (!containsNode(container, el) && canFocusNode(el, doc)) return el;
        }
      }
      scope = scope.parentElement;
    }
    return null;
  }

  function restoreFocus(doc, candidates, container) {
    const list = [];
    collectFocusCandidates(candidates, list);
    for (let i = 0; i < list.length; i++) {
      const target = list[i];
      if (!containsNode(container, target) && canFocusNode(target, doc)) {
        target.focus();
        return target;
      }
    }
    const nearby = findNearbyFocusable(container, doc);
    if (nearby) {
      nearby.focus();
      return nearby;
    }
    return null;
  }

  function restoreAfterAsync(result, doc, candidates, container) {
    if (!result || typeof result.then !== 'function') return;
    const recheck = () => {
      const active = doc && doc.activeElement ? doc.activeElement : null;
      if (!active || active === (doc && doc.body) || !canFocusNode(active, doc)) {
        restoreFocus(doc, candidates, container);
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

  function renderInlineError(container, opts) {
    if (!container) return null;
    const o = opts || {};
    const doc = o.doc || container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createElement !== 'function') return null;
    const tr = typeof o.t === 'function' ? o.t : defaultTranslate;
    const opener = captureOpener(doc, o.returnFocusEl, container);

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
        restoreFocus(doc, targets, container);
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
    if (!container) return null;
    const o = opts || {};
    const doc = o.doc || container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createElement !== 'function') return null;
    const tr = typeof o.t === 'function' ? o.t : defaultTranslate;
    const opener = captureOpener(doc, o.returnFocusEl, container);

    clearContainer(container);
    showContainer(container);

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
      restoreFocus(doc, [opener, o.fallbackFocusEl], container);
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
      restoreFocus(doc, [o.fallbackFocusEl, opener], container);
      restoreAfterAsync(res, doc, [o.fallbackFocusEl, opener], container);
    });

    if (typeof strip.addEventListener === 'function') {
      strip.addEventListener('keydown', (e) => {
        if (!e || isImeComposingKey(e) || e.key !== 'Escape') return;
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        dismissCancel();
      });
    }

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    strip.appendChild(actions);
    container.appendChild(strip);

    const a11y = o.a11y || (global && global.A11y) || null;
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
    clearContainer
  };

  global.ModelLifecycle = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
