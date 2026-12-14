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
vm.runInContext(fs.readFileSync(path.join(__dirname, 'i18n.js'), 'utf8') + '; this.I18N = I18N;', i18nCtx);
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

function makeNode(tag) {
  const classes = new Set();
  const attrs = {};
  const listeners = {};
  const node = {
    tagName: String(tag || 'DIV').toUpperCase(),
    textContent: '',
    childNodes: [],
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, on) { if (on === undefined ? !classes.has(c) : on) classes.add(c); else classes.delete(c); },
      contains(c) { return classes.has(c); }
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k]; },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    click() { (listeners.click || []).forEach((fn) => fn()); },
    appendChild(child) { node.childNodes.push(child); return child; },
    replaceChildren(...children) { node.childNodes = children; }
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
    assert.strictEqual(strip.getAttribute('role'), 'region');
    assert.ok(!feedbackEl.classList.contains('hidden'), 'container visible on confirm prompt');
    const promptEl = findByClass(feedbackEl, 'model-remove-confirm-msg');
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

  console.log('All model_lifecycle tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
