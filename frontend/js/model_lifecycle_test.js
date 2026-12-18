// Unit tests for model_lifecycle.js: clearContainer, inline error strip (message, Details toggle, Retry),
// and inline two-step removal confirmation (without window.confirm).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;
const ModelLifecycle = require('./model_lifecycle.js');

const i18nCtx = {};
vm.createContext(i18nCtx);
vm.runInContext(['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n') + '; this.I18N = I18N;', i18nCtx);
const I18N = i18nCtx.I18N;
const makeT = (lang) => (key, params) => {
  let s = I18N[lang][key] !== undefined ? I18N[lang][key] : key;
  if (params && typeof params === 'object') {
    for (const k of Object.keys(params)) {
      s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
    }
  }
  return s;
};

function makeNode(tag, docRef) {
  const classes = new Set();
  const attrs = {};
  const listeners = {};
  const node = {
    tagName: String(tag || 'DIV').toUpperCase(),
    id: '',
    textContent: '',
    disabled: false,
    isConnected: true,
    ownerDocument: docRef || null,
    parentElement: null,
    childNodes: [],
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, on) { if (on === undefined ? !classes.has(c) : on) classes.add(c); else classes.delete(c); },
      contains(c) { return classes.has(c); }
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'id') node.id = String(v);
    },
    getAttribute(k) { return attrs[k]; },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    click() { (listeners.click || []).forEach((fn) => fn()); },
    dispatch(ev, evt) {
      const e = Object.assign({
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; }
      }, evt || {});
      (listeners[ev] || []).forEach((fn) => fn(e));
      return e;
    },
    focus() {
      node.focused = true;
      if (node.ownerDocument) node.ownerDocument.activeElement = node;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    appendChild(child) {
      child.parentElement = node;
      node.childNodes.push(child);
      return child;
    },
    replaceChildren(...children) {
      node.childNodes.forEach((c) => { c.parentElement = null; });
      node.childNodes = children;
      children.forEach((c) => { c.parentElement = node; });
    }
  };
  Object.defineProperty(node, 'className', {
    get() { return Array.from(classes).join(' '); },
    set(v) {
      classes.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    }
  });
  Object.defineProperty(node, 'innerHTML', {
    get() { return ''; },
    set(v) { if (v === '') node.childNodes = []; }
  });
  return node;
}

function makeFakeDoc() {
  const doc = {
    body: null,
    activeElement: null,
    createElement(tag) { return makeNode(tag, doc); }
  };
  doc.body = makeNode('body', doc);
  doc.activeElement = doc.body;
  return doc;
}

function findByClass(root, cls) {
  if (!root) return null;
  if (String(root.className || '').split(/\s+/).includes(cls)) return root;
  for (const c of root.childNodes || []) {
    const hit = findByClass(c, cls);
    if (hit) return hit;
  }
  return null;
}

const fakeDoc = { createElement: (tag) => makeNode(tag) };

(async () => {
  // Guard: window.confirm must never be called by ModelLifecycle
  global.window.confirm = () => { throw new Error('window.confirm must not be used'); };

  // 0. Public API exposes only the three DOM helpers
  {
    assert.deepStrictEqual(
      Object.keys(ModelLifecycle).sort(),
      ['clearContainer', 'renderInlineError', 'renderRemoveConfirm']
    );
    assert.strictEqual(typeof ModelLifecycle.clearContainer, 'function');
    assert.strictEqual(typeof ModelLifecycle.renderInlineError, 'function');
    assert.strictEqual(typeof ModelLifecycle.renderRemoveConfirm, 'function');
    console.log('PASS: public API exports only DOM helpers');
  }

  // 1. clearContainer clears children and hides container (with and without replaceChildren)
  {
    ModelLifecycle.clearContainer(null);
    ModelLifecycle.clearContainer(undefined);

    const elWithReplace = makeNode('div');
    elWithReplace.appendChild(makeNode('span'));
    assert.strictEqual(elWithReplace.childNodes.length, 1);
    ModelLifecycle.clearContainer(elWithReplace);
    assert.strictEqual(elWithReplace.childNodes.length, 0);
    assert.ok(elWithReplace.classList.contains('hidden'), 'container hidden after clearContainer');

    const elWithoutReplace = makeNode('div');
    delete elWithoutReplace.replaceChildren;
    elWithoutReplace.appendChild(makeNode('span'));
    ModelLifecycle.clearContainer(elWithoutReplace);
    assert.strictEqual(elWithoutReplace.childNodes.length, 0);
    assert.ok(elWithoutReplace.classList.contains('hidden'), 'fallback container hidden after clearContainer');

    const addedClasses = [];
    const plainEl = {
      innerHTML: '<span>stale</span>',
      classList: { add(c) { addedClasses.push(c); } }
    };
    ModelLifecycle.clearContainer(plainEl);
    assert.strictEqual(plainEl.innerHTML, '');
    assert.deepStrictEqual(addedClasses, ['hidden']);
    console.log('PASS: clearContainer handles replaceChildren and innerHTML fallback');
  }

  // 2. renderInlineError renders message, Details toggle, Retry callback, and handles fallbacks/guards
  {
    assert.strictEqual(ModelLifecycle.renderInlineError(null, { doc: fakeDoc }), null);
    assert.strictEqual(ModelLifecycle.renderInlineError(makeNode('div'), { doc: {} }), null);
    assert.strictEqual(ModelLifecycle.renderInlineError(makeNode('div'), {}), null);

    const feedbackEl = makeNode('div');
    feedbackEl.classList.add('hidden');
    let retried = 0;
    const strip = ModelLifecycle.renderInlineError(feedbackEl, {
      message: I18N.en.errCodePiiSha256Mismatch,
      detail: 'PII model SHA-256 mismatch: expected aaa got bbb',
      retryLabel: 'Retry install (127MB)',
      onRetry: () => { retried++; },
      t: makeT('en'),
      doc: fakeDoc
    });

    assert.ok(strip, 'strip element returned');
    assert.strictEqual(strip.getAttribute('role'), 'alert');
    assert.ok(!feedbackEl.classList.contains('hidden'), 'container visible on error');

    const msgEl = findByClass(feedbackEl, 'model-error-strip-msg');
    assert.strictEqual(msgEl.textContent, I18N.en.errCodePiiSha256Mismatch);
    assert.ok(!msgEl.textContent.includes('expected aaa'), 'raw detail kept out of primary message');

    const detailsBtn = findByClass(feedbackEl, 'model-error-details-btn');
    const detailsPre = findByClass(feedbackEl, 'model-error-details');
    assert.ok(detailsBtn && detailsPre, 'Details button and pre rendered');
    assert.strictEqual(detailsBtn.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(detailsBtn.textContent, I18N.en.modelDetailsBtn);
    assert.ok(detailsPre.classList.contains('hidden'));
    assert.ok(detailsPre.textContent.includes('expected aaa'));

    detailsBtn.click();
    assert.strictEqual(detailsBtn.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(detailsBtn.textContent, I18N.en.modelHideDetailsBtn);
    assert.ok(!detailsPre.classList.contains('hidden'));

    detailsBtn.click();
    assert.strictEqual(detailsBtn.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(detailsBtn.textContent, I18N.en.modelDetailsBtn);
    assert.ok(detailsPre.classList.contains('hidden'));

    const retryBtn = findByClass(feedbackEl, 'model-error-retry-btn');
    assert.ok(retryBtn, 'Retry button rendered');
    assert.strictEqual(retryBtn.textContent, 'Retry install (127MB)');
    retryBtn.click();
    assert.strictEqual(retried, 1, 'Retry callback invoked');
    assert.ok(feedbackEl.classList.contains('hidden'), 'container cleared and hidden on Retry click');

    // Default translate fallback when opts.t and opts.message are omitted, and no actions when detail/onRetry absent
    const fallbackEl = makeNode('div');
    ModelLifecycle.renderInlineError(fallbackEl, { doc: fakeDoc });
    assert.strictEqual(findByClass(fallbackEl, 'model-error-strip-msg').textContent, 'errCodeUnknown');
    assert.strictEqual(findByClass(fallbackEl, 'model-error-strip-actions'), null);
    console.log('PASS: renderInlineError message, Details toggle, Retry, and fallback guards');
  }

  // 3. renderRemoveConfirm renders localized prompt and wires Cancel & Confirm callbacks (without window.confirm)
  {
    assert.strictEqual(ModelLifecycle.renderRemoveConfirm(null, { doc: fakeDoc }), null);
    assert.strictEqual(ModelLifecycle.renderRemoveConfirm(makeNode('div'), { doc: {} }), null);
    assert.strictEqual(ModelLifecycle.renderRemoveConfirm(makeNode('div'), {}), null);

    const feedbackEl = makeNode('div');
    feedbackEl.classList.add('hidden');
    let cancelCalls = 0;
    let confirmCalls = 0;

    const strip = ModelLifecycle.renderRemoveConfirm(feedbackEl, {
      name: 'syki-filter',
      sizeLabel: '127MB',
      t: makeT('ja'),
      doc: fakeDoc,
      onCancel: () => { cancelCalls++; },
      onConfirm: () => { confirmCalls++; }
    });

    assert.ok(strip, 'confirm strip returned');
    assert.strictEqual(strip.getAttribute('role'), 'group');
    assert.ok(!feedbackEl.classList.contains('hidden'), 'container visible on confirm prompt');
    const promptEl = findByClass(feedbackEl, 'model-remove-confirm-msg');
    assert.ok(promptEl.id, 'prompt has unique id');
    assert.strictEqual(strip.getAttribute('aria-labelledby'), promptEl.id, 'group aria-labelledby matches prompt id');
    assert.ok(promptEl.textContent.includes('syki-filter') && promptEl.textContent.includes('127MB'));
    assert.strictEqual(cancelCalls, 0);
    assert.strictEqual(confirmCalls, 0);

    // Cancel clears container and invokes onCancel only
    findByClass(feedbackEl, 'model-confirm-cancel-btn').click();
    assert.strictEqual(cancelCalls, 1);
    assert.strictEqual(confirmCalls, 0);
    assert.ok(feedbackEl.classList.contains('hidden'));

    // Re-render and Confirm clears container and invokes onConfirm only
    ModelLifecycle.renderRemoveConfirm(feedbackEl, {
      name: 'syki-filter',
      sizeLabel: '127MB',
      t: makeT('en'),
      doc: fakeDoc,
      onCancel: () => { cancelCalls++; },
      onConfirm: () => { confirmCalls++; }
    });
    findByClass(feedbackEl, 'model-confirm-remove-btn').click();
    assert.strictEqual(cancelCalls, 1);
    assert.strictEqual(confirmCalls, 1);
    assert.ok(feedbackEl.classList.contains('hidden'));

    // Fallback to defaultTranslate when opts.t is omitted
    const fallbackEl = makeNode('div');
    ModelLifecycle.renderRemoveConfirm(fallbackEl, { name: 'syki-lite', doc: fakeDoc });
    assert.strictEqual(findByClass(fallbackEl, 'model-remove-confirm-msg').textContent, 'modelRemoveConfirmPrompt');
    assert.strictEqual(findByClass(fallbackEl, 'model-confirm-cancel-btn').textContent, 'modelCancelBtn');
    assert.strictEqual(findByClass(fallbackEl, 'model-confirm-remove-btn').textContent, 'modelConfirmRemoveBtn');
    console.log('PASS: renderRemoveConfirm prompt, Cancel, Confirm, and fallback guards');
  }

  // 4. Accessibility semantics: aria-controls, aria-labelledby, polite announce, Escape, and focus restoration
  {
    const doc = makeFakeDoc();
    const announcements = [];
    const mockA11y = {
      announce(msg, politeness) {
        announcements.push({ msg, politeness });
        return msg;
      }
    };

    const feedbackEl = makeNode('div', doc);
    feedbackEl.classList.add('hidden');
    const removeBtn = makeNode('button', doc);
    const installBtn = makeNode('button', doc);
    const cancelInstallBtn = makeNode('button', doc);
    cancelInstallBtn.classList.add('hidden');

    // 4a. renderInlineError sets unique id on detailsPre + aria-controls on detailsBtn, does not double-announce via A11y.announce, and restores focus on Retry
    installBtn.focus();
    const errStrip1 = ModelLifecycle.renderInlineError(feedbackEl, {
      message: 'Download failed',
      detail: 'HTTP 502',
      onRetry: () => {
        installBtn.disabled = true;
        installBtn.classList.add('hidden');
        cancelInstallBtn.classList.remove('hidden');
      },
      returnFocusEl: installBtn,
      fallbackFocusEl: [cancelInstallBtn, installBtn],
      a11y: mockA11y,
      t: makeT('en'),
      doc
    });
    assert.strictEqual(errStrip1.getAttribute('role'), 'alert');
    assert.strictEqual(announcements.length, 0, 'renderInlineError must not double-announce via A11y.announce');
    const detailsBtn1 = findByClass(feedbackEl, 'model-error-details-btn');
    const detailsPre1 = findByClass(feedbackEl, 'model-error-details');
    assert.ok(detailsPre1.id, 'detailsPre has non-empty id');
    assert.strictEqual(detailsBtn1.getAttribute('aria-controls'), detailsPre1.id, 'detailsBtn aria-controls matches detailsPre.id');

    const retryBtn = findByClass(feedbackEl, 'model-error-retry-btn');
    retryBtn.focus();
    retryBtn.click();
    assert.strictEqual(doc.activeElement, cancelInstallBtn, 'Retry moves focus to visible fallback when opener hides');

    // Unique IDs across repeated renders
    const feedbackEl2 = makeNode('div', doc);
    ModelLifecycle.renderInlineError(feedbackEl2, {
      message: 'Another error',
      detail: 'timeout',
      t: makeT('en'),
      doc
    });
    const detailsPre2 = findByClass(feedbackEl2, 'model-error-details');
    assert.notStrictEqual(detailsPre2.id, detailsPre1.id, 'detailsPre ids are unique across renders');

    // 4b. renderRemoveConfirm moves focus to cancelBtn, announces politely, handles Escape without trapping Tab, and restores focus on Cancel/Confirm
    installBtn.disabled = false;
    installBtn.classList.add('hidden');
    removeBtn.classList.remove('hidden');
    removeBtn.focus();

    let cancelCount = 0;
    const confirmStrip1 = ModelLifecycle.renderRemoveConfirm(feedbackEl, {
      name: 'syki-diagram',
      sizeLabel: '~510 MB',
      returnFocusEl: removeBtn,
      fallbackFocusEl: installBtn,
      a11y: mockA11y,
      t: makeT('en'),
      doc,
      onCancel: () => { cancelCount++; }
    });
    const cancelBtn1 = findByClass(feedbackEl, 'model-confirm-cancel-btn');
    assert.strictEqual(doc.activeElement, cancelBtn1, 'opening confirm moves focus to safe Cancel button');
    assert.strictEqual(announcements.length, 1, 'opening confirm announces prompt once');
    assert.strictEqual(announcements[0].politeness, 'polite');
    assert.ok(announcements[0].msg.includes('syki-diagram'));

    // Tab is NOT trapped
    const tabEv = confirmStrip1.dispatch('keydown', { key: 'Tab' });
    assert.strictEqual(tabEv.defaultPrevented, false, 'Tab must not be trapped in inline confirm strip');

    // IME composing Escape is ignored
    const imeEsc = confirmStrip1.dispatch('keydown', { key: 'Escape', isComposing: true });
    assert.strictEqual(imeEsc.defaultPrevented, false);
    assert.strictEqual(cancelCount, 0);

    // Escape dismisses strip, stops propagation (keeps settings modal open), and returns focus to removeBtn
    const escEv = confirmStrip1.dispatch('keydown', { key: 'Escape' });
    assert.strictEqual(escEv.defaultPrevented, true);
    assert.strictEqual(escEv.propagationStopped, true);
    assert.strictEqual(cancelCount, 1);
    assert.ok(feedbackEl.classList.contains('hidden'));
    assert.strictEqual(doc.activeElement, removeBtn, 'Escape returns focus to invoking Remove button');

    // Confirm with async uninstall: removeBtn hides and installBtn shows when promise resolves -> focus lands on installBtn (never BODY)
    removeBtn.focus();
    let resolveUninstall;
    ModelLifecycle.renderRemoveConfirm(feedbackEl, {
      name: 'syki-diagram',
      sizeLabel: '~510 MB',
      returnFocusEl: removeBtn,
      fallbackFocusEl: installBtn,
      a11y: mockA11y,
      t: makeT('en'),
      doc,
      onConfirm: () => new Promise((resolve) => {
        resolveUninstall = () => {
          removeBtn.classList.add('hidden');
          installBtn.classList.remove('hidden');
          doc.activeElement = doc.body; // simulate browser dropping focus when focused button hides
          resolve();
        };
      })
    });
    const confirmBtn = findByClass(feedbackEl, 'model-confirm-remove-btn');
    confirmBtn.focus();
    confirmBtn.click();
    assert.strictEqual(doc.activeElement, removeBtn, 'focus stays on visible control while async uninstall runs');
    resolveUninstall();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(doc.activeElement, installBtn, 'focus moves to visible fallback Install button once Remove hides');
    console.log('PASS: focus restoration, Escape dismissal, aria-labelledby, aria-controls, and polite announcements');
  }

  console.log('All model_lifecycle tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
