import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findDisallowedTestHelperBoilerplate,
  checkFrontendTestHelperContract,
} from '../evals/checks/static_contract.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const mockDom = require('./helpers/mock_dom.js');
const sourceExtract = require('./helpers/source_extract.js');
const vmHarness = require('./helpers/vm_harness.js');

// 1. mock_dom.js: createMockNode, selectors, counters, SVG case preservation
{
  const counters = { appendChild: 0 };
  const doc = mockDom.createMockDocument();
  const root = mockDom.createMockNode('div', doc, {
    id: 'root',
    counters,
  });
  const btn1 = mockDom.createMockNode('button', doc, { id: 'b1', classes: ['item', 'active'] });
  const btn2 = mockDom.createMockNode('button', doc, { id: 'b2', classes: ['item'], attrs: { disabled: '' } });
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const poly = doc.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  svg.appendChild(poly);
  root.appendChild(btn1);
  root.appendChild(btn2);
  root.appendChild(svg);

  assert.equal(btn1.tagName, 'BUTTON');
  assert.equal(poly.tagName, 'polyline');
  assert.equal(root.querySelector('#b1'), btn1);
  assert.equal(root.querySelector('.item.active'), btn1);
  assert.deepEqual(root.querySelectorAll('button:not([disabled])'), [btn1]);
  assert.equal(counters.appendChild, 3);

  let clicked = 0;
  btn1.addEventListener('click', () => { clicked++; });
  btn1.click();
  assert.equal(clicked, 1);

  root.replaceChildren(btn2);
  assert.deepEqual(root.children, [btn2]);
  assert.deepEqual(root.childNodes, [btn2]);
  assert.equal(btn1.parentNode, null);
  assert.equal(btn2.parentElement, root);

  root.innerHTML = '';
  assert.equal(root.children.length, 0);
}

// 2. mock_dom.js: createMockTextarea + FakeInputEvent / FakeEvent
{
  const ta = mockDom.createMockTextarea({ value: 'hello world', selectionStart: 6, selectionEnd: 11 });
  const events = [];
  ta.addEventListener('input', (ev) => events.push(ev));

  ta.setRangeText('syki', 6, 11, 'end');
  assert.equal(ta.value, 'hello syki');
  assert.equal(ta.selectionStart, 10);
  assert.equal(ta.selectionEnd, 10);

  ta.setRangeText('!', 10, 10, 'select');
  assert.equal(ta.value, 'hello syki!');
  assert.equal(ta.selectionStart, 10);
  assert.equal(ta.selectionEnd, 11);

  ta.setSelectionRange(0, 5);
  assert.equal(ta.selectionStart, 0);
  assert.equal(ta.selectionEnd, 5);

  const ev = new mockDom.FakeInputEvent('input', { inputType: 'insertText', data: 'x', bubbles: true });
  ta.dispatchEvent(ev);
  assert.equal(events.length, 1);
  assert.equal(events[0].inputType, 'insertText');
  assert.equal(events[0].bubbles, true);
}

// 3. source_extract.js: string & RegExp signatures (including default object params)
{
  const src = `
    function alpha(x, opts = {}) {
      if (opts.add) { return x + 1; }
      return x;
    }
    async function beta(y) {
      return y * 2;
    }
  `;
  const alphaSrc = sourceExtract.extractFunctionSource(src, 'function alpha(');
  assert.ok(alphaSrc.includes('return x + 1;'));
  assert.ok(alphaSrc.includes('return x;'));
  const betaSrc = sourceExtract.extractFunctionSource(src, /async\s+function\s+beta\s*\(/);
  assert.ok(betaSrc.includes('return y * 2;'));
  const both = sourceExtract.extractFunctionSources(src, ['function alpha(', /async\s+function\s+beta\s*\(/]);
  assert.ok(both.includes('function alpha(') && both.includes('async function beta('));
  const slice = sourceExtract.extractSlice(src, 'function alpha(', 'async function beta(');
  assert.ok(slice.includes('return x + 1;') && !slice.includes('return y * 2;'));
  assert.throws(() => sourceExtract.extractSlice(src, 'missingStart', 'async function beta('));
  assert.throws(() => sourceExtract.extractSlice(src, 'function alpha(', 'missingEnd'));
}

// 4. vm_harness.js: loadI18n, createTranslator, createGuardTracker, createDeferredScheduler, createMemoryStorage
{
  const I18N = vmHarness.loadI18n();
  assert.ok(I18N.en && I18N.ja);
  const t = vmHarness.createTranslator({ en: { hi: 'Hello {name}!' } }, 'en');
  assert.equal(t('hi', { name: 'Syki' }), 'Hello Syki!');
  assert.equal(t('missingKey'), 'missingKey');

  const g = vmHarness.createGuardTracker();
  assert.deepEqual(g.snapshot(), { active: 0, maxActive: 0, acquireCount: 0, releaseCount: 0 });
  g.acquireDetachGuard();
  g.acquireDetachGuard();
  assert.equal(g.snapshot().active, 2);
  g.releaseDetachGuard();
  g.releaseDetachGuard();
  assert.deepEqual(g.snapshot(), { active: 0, maxActive: 2, acquireCount: 2, releaseCount: 2 });

  const sched = vmHarness.createDeferredScheduler();
  const order = [];
  const id1 = sched.setTimeout(() => order.push('t1'), 10);
  const id2 = sched.setTimeout(() => order.push('t2'), 10);
  sched.clearTimeout(id1);
  sched.requestAnimationFrame(() => order.push('raf'));
  assert.equal(sched.pendingCount(), 2);
  sched.flushDeferred();
  assert.deepEqual(order, ['raf', 't2']);
  assert.equal(sched.pendingCount(), 0);
  assert.notEqual(id1, id2);

  const store = vmHarness.createMemoryStorage({ a: '1' });
  assert.equal(store.getItem('a'), '1');
  store.setItem('b', 2);
  assert.equal(store.getItem('b'), '2');
  store.removeItem('a');
  assert.equal(store.getItem('a'), null);
}

// 5. static_contract.mjs: frontend.test_helper_contract guardrail
{
  assert.ok(findDisallowedTestHelperBoilerplate('function extractFunction(src, sig) {}').length > 0);
  assert.ok(findDisallowedTestHelperBoilerplate('const extractFunction = (s) => s;').length > 0);
  assert.ok(findDisallowedTestHelperBoilerplate('function extractSlice(src, a, b) {}').length > 0);
  assert.ok(findDisallowedTestHelperBoilerplate('const extractSlice = (s, a, b) => s;').length > 0);
  assert.ok(findDisallowedTestHelperBoilerplate('function createGuardTracker() {}').length > 0);
  assert.ok(findDisallowedTestHelperBoilerplate('function richEl(tag) {}').length > 0);
  assert.ok(findDisallowedTestHelperBoilerplate('function fakeEditor(v) { return { setRangeText() {} }; }').length > 0);
  assert.ok(findDisallowedTestHelperBoilerplate('class MockClassList {}').length > 0);
  assert.ok(findDisallowedTestHelperBoilerplate('class MockElement { constructor() {} }').length > 0);
  assert.equal(findDisallowedTestHelperBoilerplate('class MockElement extends MockNode {}').length, 0);
  assert.equal(findDisallowedTestHelperBoilerplate('const { extractFunctionSource, extractSlice } = require("../../tests/helpers/source_extract.js");').length, 0);

  const res = checkFrontendTestHelperContract(repoRoot);
  assert.equal(res.ok, true, res.detail);
}

console.log('PASS: test_helpers_contract_test.mjs');
