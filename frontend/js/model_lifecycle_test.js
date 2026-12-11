// Unit tests for model_lifecycle.js: error recovery, downloading/removing state reset, Details toggle,
// and inline two-step removal confirmation (without window.confirm).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;
const GoText = require('./go_text.js');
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

  // 1. runStatus failure renders localized error + Retry button, and Retry recovers cleanly
  {
    const feedbackEl = makeNode('div');
    feedbackEl.classList.add('hidden');
    let attempts = 0;
    const ctrl = ModelLifecycle.createController({
      getLang: () => 'en',
      t: makeT('en'),
      getFeedbackEl: () => feedbackEl,
      doc: fakeDoc
    });

    const res1 = await ctrl.runStatus(async () => {
      attempts++;
      if (attempts === 1) {
        const err = new Error('RPC timeout: getPiiModelStatus');
        err.code = 'RPC_TIMEOUT';
        throw err;
      }
      return { installed: true };
    });

    assert.strictEqual(res1.ok, false);
    assert.strictEqual(ctrl.state.phase, 'error');
    assert.strictEqual(ctrl.state.downloading, false);
    assert.ok(!feedbackEl.classList.contains('hidden'), 'feedback container visible on error');
    const msgEl = findByClass(feedbackEl, 'model-error-strip-msg');
    assert.ok(msgEl.textContent.includes(I18N.en.errCodeRpcTimeout), 'localized timeout error rendered');

    const retryBtn = findByClass(feedbackEl, 'model-error-retry-btn');
    assert.ok(retryBtn, 'Retry button rendered');
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(attempts, 2, 'Retry button re-invoked status check');
    assert.strictEqual(ctrl.state.phase, 'idle');
    assert.ok(feedbackEl.classList.contains('hidden'), 'feedback hidden after successful retry');
    console.log('PASS: runStatus failure & retry recovery');
  }

  // 2. runInstall rejection resets downloading flag and renders Details toggle + Retry
  {
    const feedbackEl = makeNode('div');
    const ctrl = ModelLifecycle.createController({
      getLang: () => 'en',
      t: makeT('en'),
      getFeedbackEl: () => feedbackEl,
      doc: fakeDoc
    });

    const err = new Error('PII model SHA-256 mismatch: expected aaa got bbb');
    err.code = 'PII_MODEL_SHA256_MISMATCH';
    const res = await ctrl.runInstall(async () => { throw err; }, { retryLabel: 'Retry install (127MB)' });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(ctrl.state.downloading, false, 'downloading flag must reset on rejection');
    assert.strictEqual(ctrl.state.phase, 'error');

    const msgEl = findByClass(feedbackEl, 'model-error-strip-msg');
    assert.ok(msgEl.textContent.includes(I18N.en.errCodePiiSha256Mismatch));
    assert.ok(!msgEl.textContent.includes('expected aaa'), 'raw hash detail hidden from primary message');

    const detailsBtn = findByClass(feedbackEl, 'model-error-details-btn');
    const detailsPre = findByClass(feedbackEl, 'model-error-details');
    assert.ok(detailsBtn && detailsPre, 'Details button and pre rendered');
    assert.strictEqual(detailsBtn.getAttribute('aria-expanded'), 'false');
    assert.ok(detailsPre.classList.contains('hidden'));
    detailsBtn.click();
    assert.strictEqual(detailsBtn.getAttribute('aria-expanded'), 'true');
    assert.ok(!detailsPre.classList.contains('hidden'));
    assert.ok(detailsPre.textContent.includes('expected aaa'));

    const retryBtn = findByClass(feedbackEl, 'model-error-retry-btn');
    assert.strictEqual(retryBtn.textContent, 'Retry install (127MB)');
    console.log('PASS: runInstall rejection resets downloading state & renders Details + Retry');
  }

  // 3. requestRemove two-step inline confirmation (Cancel & Confirm + rejected removal surfaces error)
  {
    const feedbackEl = makeNode('div');
    let removeCalls = 0;
    let shouldFail = true;
    const ctrl = ModelLifecycle.createController({
      getLang: () => 'ja',
      t: makeT('ja'),
      getFeedbackEl: () => feedbackEl,
      doc: fakeDoc
    });

    const started = ctrl.requestRemove({
      name: 'syki-filter',
      sizeLabel: '127MB',
      removeFn: async () => {
        removeCalls++;
        if (shouldFail) {
          const e = new Error('removePiiFilter failed: EBUSY');
          e.code = 'PII_REMOVE_FAILED';
          throw e;
        }
        return '';
      }
    });
    assert.strictEqual(started, true);
    assert.strictEqual(removeCalls, 0, 'removeFn must NOT be called before Confirm');
    const promptEl = findByClass(feedbackEl, 'model-remove-confirm-msg');
    assert.ok(promptEl.textContent.includes('syki-filter') && promptEl.textContent.includes('127MB'));

    // Cancel aborts removal cleanly
    findByClass(feedbackEl, 'model-confirm-cancel-btn').click();
    assert.strictEqual(removeCalls, 0);
    assert.strictEqual(ctrl.state.confirmingRemove, false);
    assert.ok(feedbackEl.classList.contains('hidden'));

    // Trigger again and Confirm -> rejected removal surfaces localized error (not swallowed)
    ctrl.requestRemove({
      name: 'syki-filter',
      sizeLabel: '127MB',
      removeFn: async () => {
        removeCalls++;
        if (shouldFail) {
          const e = new Error('removePiiFilter failed: EBUSY');
          e.code = 'PII_REMOVE_FAILED';
          throw e;
        }
        return '';
      }
    });
    findByClass(feedbackEl, 'model-confirm-remove-btn').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(removeCalls, 1);
    assert.strictEqual(ctrl.state.removing, false, 'removing flag reset after rejection');
    assert.strictEqual(ctrl.state.phase, 'error');
    const errMsg = findByClass(feedbackEl, 'model-error-strip-msg');
    assert.ok(errMsg.textContent.includes(I18N.ja.errCodePiiRemoveFailed), 'localized Japanese remove error rendered');

    // Retry removal succeeds
    shouldFail = false;
    findByClass(feedbackEl, 'model-error-retry-btn').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(removeCalls, 2);
    assert.strictEqual(ctrl.state.phase, 'idle');
    assert.ok(feedbackEl.classList.contains('hidden'));
    console.log('PASS: inline two-step remove confirmation & rejection recovery');
  }

  console.log('All model_lifecycle tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
