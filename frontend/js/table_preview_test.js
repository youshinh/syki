// Unit tests for table_preview.js (CSV/TSV parsing, Excel column labels, width calculation).
const assert = require('assert');

global.window = global;
global.document = undefined;

const TP = require('./table_preview.js');

(function testDetectDelimiter() {
  assert.strictEqual(TP.detectDelimiter('data.csv'), ',');
  assert.strictEqual(TP.detectDelimiter('C:\\dir\\DATA.TSV'), '\t');
  assert.strictEqual(TP.detectDelimiter('notes.md'), null);
  assert.strictEqual(TP.isTableDocument('report.tsv'), true);
  assert.strictEqual(TP.isTableDocument('index.html'), false);
})();

(function testColumnLabel() {
  assert.strictEqual(TP.columnLabel(0), 'A');
  assert.strictEqual(TP.columnLabel(1), 'B');
  assert.strictEqual(TP.columnLabel(25), 'Z');
  assert.strictEqual(TP.columnLabel(26), 'AA');
  assert.strictEqual(TP.columnLabel(27), 'AB');
  assert.strictEqual(TP.columnLabel(701), 'ZZ');
  assert.strictEqual(TP.columnLabel(702), 'AAA');
})();

(function testParseCsvWithQuotesAndNewlines() {
  const csv = '\uFEFFname,note,price\r\n"Alice","hello, ""world""",100\n"Bob","line1\nline2",200';
  const res = TP.parseDelimited(csv, ',', { maxRows: 100 });
  assert.strictEqual(res.truncated, false);
  assert.strictEqual(res.colCount, 3);
  assert.deepStrictEqual(res.rows, [
    ['name', 'note', 'price'],
    ['Alice', 'hello, "world"', '100'],
    ['Bob', 'line1\nline2', '200']
  ]);
})();

(function testParseTsvAndChunking() {
  const lines = [];
  for (let i = 1; i <= 10; i++) {
    lines.push(`r${i}\tval${i}`);
  }
  const tsv = lines.join('\n');
  const first = TP.parseDelimited(tsv, '\t', { maxRows: 4 });
  assert.strictEqual(first.rows.length, 4);
  assert.strictEqual(first.truncated, true);
  assert.deepStrictEqual(first.rows[0], ['r1', 'val1']);
  assert.deepStrictEqual(first.rows[3], ['r4', 'val4']);

  const second = TP.parseDelimited(tsv, '\t', { startOffset: first.nextOffset, maxRows: 4 });
  assert.strictEqual(second.rows.length, 4);
  assert.strictEqual(second.truncated, true);
  assert.deepStrictEqual(second.rows[0], ['r5', 'val5']);

  const third = TP.parseDelimited(tsv, '\t', { startOffset: second.nextOffset, maxRows: 4 });
  assert.strictEqual(third.rows.length, 2);
  assert.strictEqual(third.truncated, false);
  assert.deepStrictEqual(third.rows[1], ['r10', 'val10']);
})();

(function testBuildRowsHtmlEscapingAndParity() {
  const html = TP.buildRowsHtml([['<script>', 'ok']], 2, 1);
  assert.ok(html.includes('<th class="tp-row-hdr" scope="row">1</th>'));
  assert.ok(html.includes('<td class="tp-col-even">&lt;script&gt;</td>'));
  assert.ok(html.includes('<td class="tp-col-odd">ok</td>'));
})();

(function testComputeInitialWidths() {
  const rows = [
    ['id', 'description'],
    ['1', 'This is a moderately long description text for column B']
  ];
  const w = TP.computeInitialWidths(rows, 2, { minWidth: 50, maxWidth: 220 });
  assert.strictEqual(w.length, 2);
  assert.ok(w[0] >= 50 && w[0] < w[1]);
  assert.strictEqual(w[1], 220);
})();

// --- Minimal DOM fixture for renderTablePreview & interaction tests ---
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadI18n() {
  const src = fs.readFileSync(path.join(__dirname, 'i18n.js'), 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(src + '\nwindow.I18N = I18N;', ctx);
  return ctx.window.I18N;
}

function unescapeAttr(s) {
  return String(s)
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function createFakeElement(tagName) {
  const attrs = {};
  const listeners = {};
  const classSet = new Set();
  const styleObj = {};
  const children = [];

  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    parentNode: null,
    children,
    style: styleObj,
    _text: '',
    get firstElementChild() { return children[0] || null; },
    get className() { return [...classSet].join(' '); },
    set className(v) {
      classSet.clear();
      String(v || '').trim().split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
      attrs.class = this.className;
    },
    classList: {
      add: (...cls) => { cls.forEach((c) => classSet.add(c)); attrs.class = [...classSet].join(' '); },
      remove: (...cls) => { cls.forEach((c) => classSet.delete(c)); attrs.class = [...classSet].join(' '); },
      contains: (c) => classSet.has(c)
    },
    dataset: new Proxy({}, {
      get(_, prop) {
        const attrName = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        return attrs[attrName];
      },
      set(_, prop, val) {
        const attrName = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        attrs[attrName] = String(val);
        return true;
      }
    }),
    setAttribute(k, v) {
      const val = String(v);
      attrs[k] = val;
      if (k === 'class') this.className = val;
      if (k === 'style') {
        val.split(';').forEach((decl) => {
          const idx = decl.indexOf(':');
          if (idx > 0) {
            styleObj[decl.slice(0, idx).trim()] = decl.slice(idx + 1).trim();
          }
        });
      }
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    hasAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k);
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    remove() {
      if (!el.parentNode) return;
      const idx = el.parentNode.children.indexOf(el);
      if (idx >= 0) el.parentNode.children.splice(idx, 1);
      el.parentNode = null;
    },
    get textContent() {
      if (children.length === 0) return el._text;
      return children.map((c) => c.textContent).join('');
    },
    set textContent(v) {
      children.length = 0;
      el._text = String(v == null ? '' : v);
    },
    get rows() {
      return children.filter((c) => c.tagName === 'TR');
    },
    get cells() {
      return children.filter((c) => c.tagName === 'TD' || c.tagName === 'TH');
    },
    set innerHTML(html) {
      children.length = 0;
      el._text = '';
      parseHtmlInto(el, String(html || ''));
    },
    insertAdjacentHTML(pos, html) {
      if (pos === 'beforeend') {
        parseHtmlInto(el, String(html || ''));
      }
    },
    matches(selector) {
      const sel = String(selector || '').trim();
      const attrMatch = sel.match(/^([^[\]]+)\[([^=\]]+)="([^"]*)"\]$/);
      if (attrMatch) {
        return el.matches(attrMatch[1]) && el.getAttribute(attrMatch[2]) === attrMatch[3];
      }
      if (sel.startsWith('.')) {
        return classSet.has(sel.slice(1));
      }
      if (sel.includes('.')) {
        const [tag, cls] = sel.split('.');
        return el.tagName === tag.toUpperCase() && classSet.has(cls);
      }
      return el.tagName === sel.toUpperCase();
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (cur.matches && cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelectorAll(selector) {
      const parts = String(selector || '').trim().split(/\s+/);
      const out = [];
      function walk(node) {
        for (const ch of node.children) {
          if (matchesDescendant(ch, parts)) out.push(ch);
          walk(ch);
        }
      }
      walk(el);
      return out;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatchEvent(evt) {
      const e = Object.assign({
        target: el,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; }
      }, evt);
      let cur = el;
      while (cur) {
        const fns = (cur._listeners && cur._listeners[e.type]) || [];
        for (const fn of fns.slice()) fn(e);
        if (e.propagationStopped) break;
        cur = cur.parentNode;
      }
      return e;
    },
    getBoundingClientRect() {
      const w = parseFloat(styleObj.width);
      return { width: Number.isFinite(w) ? w : 100 };
    },
    _listeners: listeners
  };
  return el;
}

function matchesDescendant(node, parts) {
  if (!node.matches(parts[parts.length - 1])) return false;
  let idx = parts.length - 2;
  let cur = node.parentNode;
  while (idx >= 0 && cur) {
    if (cur.matches && cur.matches(parts[idx])) idx--;
    cur = cur.parentNode;
  }
  return idx < 0;
}

function parseHtmlInto(parent, html) {
  const VOID_TAGS = new Set(['COL', 'BR', 'HR', 'IMG', 'INPUT']);
  const stack = [parent];
  const tokenRe = /<\/([a-zA-Z0-9-]+)>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    const cur = stack[stack.length - 1];
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      while (stack.length > 1 && stack[stack.length - 1].tagName !== closeTag) {
        stack.pop();
      }
      if (stack.length > 1) stack.pop();
    } else if (m[2]) {
      const tag = m[2].toUpperCase();
      const attrStr = m[3] || '';
      const node = createFakeElement(tag);
      const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        node.setAttribute(am[1], am[2] !== undefined ? unescapeAttr(am[2]) : '');
      }
      cur.appendChild(node);
      if (!VOID_TAGS.has(tag) && !attrStr.trim().endsWith('/')) {
        stack.push(node);
      }
    } else if (m[4]) {
      cur._text += unescapeAttr(m[4]);
    }
  }
}

function createFakeDocument(lang) {
  const docListeners = {};
  return {
    documentElement: { lang: lang || 'en' },
    createElement: (tag) => createFakeElement(tag),
    addEventListener(type, fn) {
      if (!docListeners[type]) docListeners[type] = [];
      docListeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!docListeners[type]) return;
      docListeners[type] = docListeners[type].filter((f) => f !== fn);
    },
    dispatchEvent(evt) {
      const fns = (docListeners[evt.type] || []).slice();
      for (const fn of fns) fn(evt);
    }
  };
}

(function testI18nParityForTablePreviewKeys() {
  const i18n = loadI18n();
  const keys = [
    'tablePreviewRegion',
    'tablePreviewRowNumber',
    'tablePreviewResizeCol',
    'tablePreviewResizeHint'
  ];
  for (const k of keys) {
    assert.strictEqual(typeof i18n.en[k], 'string', `Missing EN key: ${k}`);
    assert.strictEqual(typeof i18n.ja[k], 'string', `Missing JA key: ${k}`);
    assert.ok(i18n.en[k].length > 0, `Empty EN key: ${k}`);
    assert.ok(i18n.ja[k].length > 0, `Empty JA key: ${k}`);
  }
})();

(function testRenderAccessibilityMarkupFallbackAndLocalized() {
  // 1. English fallback when I18N is absent
  delete global.I18N;
  global.document = createFakeDocument('en');
  TP._sessionWidthStore.clear();

  const paneEn = createFakeElement('div');
  TP.renderTablePreview('a,b\n1,2', paneEn, { id: 'tab-en', path: 'sheet.csv' });

  const scrollEl = paneEn.querySelector('.tp-scroll');
  assert.ok(scrollEl);
  assert.strictEqual(scrollEl.getAttribute('tabindex'), '0');
  assert.strictEqual(scrollEl.getAttribute('role'), 'region');
  assert.strictEqual(scrollEl.getAttribute('aria-label'), 'CSV table preview');

  const corner = paneEn.querySelector('th.tp-corner');
  assert.ok(corner);
  const hiddenSpan = corner.querySelector('.visually-hidden');
  assert.ok(hiddenSpan);
  assert.strictEqual(hiddenSpan.textContent, 'Row number');

  const resizers = paneEn.querySelectorAll('.tp-resizer');
  assert.strictEqual(resizers.length, 2);
  assert.strictEqual(resizers[0].getAttribute('role'), 'separator');
  assert.strictEqual(resizers[0].getAttribute('aria-orientation'), 'vertical');
  assert.strictEqual(resizers[0].getAttribute('tabindex'), '0');
  assert.strictEqual(resizers[0].getAttribute('aria-label'), 'Resize column A');
  assert.strictEqual(resizers[0].getAttribute('aria-valuemin'), '36');
  assert.strictEqual(resizers[0].getAttribute('aria-valuemax'), '480');
  assert.strictEqual(resizers[0].getAttribute('aria-valuenow'), String(parseInt(paneEn.querySelectorAll('col')[1].style.width, 10)));
  assert.ok(resizers[0].getAttribute('title').includes('arrow keys'));

  // 2. Japanese localization when I18N is present and lang === 'ja'
  global.I18N = loadI18n();
  global.document = createFakeDocument('ja');
  const paneJa = createFakeElement('div');
  TP.renderTablePreview('x\ty\n1\t2', paneJa, { id: 'tab-ja', path: 'sheet.tsv' });

  assert.strictEqual(paneJa.querySelector('.tp-scroll').getAttribute('aria-label'), 'TSV テーブルプレビュー');
  assert.strictEqual(paneJa.querySelector('th.tp-corner .visually-hidden').textContent, '行番号');
  const jaResizers = paneJa.querySelectorAll('.tp-resizer');
  assert.strictEqual(jaResizers[1].getAttribute('aria-label'), '列 B の幅を調整');
  assert.ok(jaResizers[1].getAttribute('title').includes('矢印キー'));
})();

(function testChunkLoadedColumnsGetAccessibleResizers() {
  global.I18N = loadI18n();
  global.document = createFakeDocument('en');
  TP._sessionWidthStore.clear();

  // First 500 rows have 2 columns; row 501 has 4 columns
  const lines = [];
  for (let i = 1; i <= 500; i++) {
    lines.push(`r${i},v${i}`);
  }
  lines.push('r501,v501,extraC,extraD');
  const pane = createFakeElement('div');
  TP.renderTablePreview(lines.join('\n'), pane, { id: 'tab-chunk', path: 'chunk.csv' });

  assert.strictEqual(pane.querySelectorAll('.tp-resizer').length, 2);
  const moreBtn = pane.querySelector('.tp-more-btn');
  assert.ok(moreBtn);
  moreBtn.dispatchEvent({ type: 'click' });

  const resizers = pane.querySelectorAll('.tp-resizer');
  assert.strictEqual(resizers.length, 4);
  for (let c = 2; c < 4; c++) {
    assert.strictEqual(resizers[c].getAttribute('role'), 'separator');
    assert.strictEqual(resizers[c].getAttribute('aria-orientation'), 'vertical');
    assert.strictEqual(resizers[c].getAttribute('tabindex'), '0');
    assert.strictEqual(resizers[c].getAttribute('aria-label'), `Resize column ${TP.columnLabel(c)}`);
    assert.strictEqual(resizers[c].getAttribute('aria-valuemin'), '36');
    assert.strictEqual(resizers[c].getAttribute('aria-valuemax'), '480');
    assert.ok(Number(resizers[c].getAttribute('aria-valuenow')) >= 56);
  }
})();

(function testKeyboardResizeAndAutoFit() {
  global.I18N = loadI18n();
  global.document = createFakeDocument('en');
  TP._sessionWidthStore.clear();

  const pane = createFakeElement('div');
  TP.renderTablePreview('id,note\n1,A longer cell value for auto-fit testing', pane, { id: 'tab-kb', path: 'kb.csv' });

  const cols = pane.querySelectorAll('col');
  const resizerA = pane.querySelectorAll('.tp-resizer')[0];
  const resizerB = pane.querySelectorAll('.tp-resizer')[1];
  const startW = parseInt(cols[1].style.width, 10);

  // ArrowRight (+16px)
  const evRight = resizerA.dispatchEvent({ type: 'keydown', key: 'ArrowRight', shiftKey: false });
  assert.strictEqual(evRight.defaultPrevented, true);
  assert.strictEqual(evRight.propagationStopped, true);
  assert.strictEqual(cols[1].style.width, `${startW + 16}px`);
  assert.strictEqual(resizerA.getAttribute('aria-valuenow'), String(startW + 16));
  assert.strictEqual(TP._sessionWidthStore.get('tab-kb')[0], startW + 16);

  // Shift+ArrowRight (+48px)
  resizerA.dispatchEvent({ type: 'keydown', key: 'ArrowRight', shiftKey: true });
  assert.strictEqual(cols[1].style.width, `${startW + 64}px`);
  assert.strictEqual(resizerA.getAttribute('aria-valuenow'), String(startW + 64));

  // Shift+ArrowLeft (-48px) and clamp to MIN_COL_WIDTH (36px)
  resizerA.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', shiftKey: true });
  assert.strictEqual(cols[1].style.width, `${startW + 16}px`);
  for (let i = 0; i < 5; i++) {
    resizerA.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', shiftKey: true });
  }
  assert.strictEqual(cols[1].style.width, '36px');
  assert.strictEqual(resizerA.getAttribute('aria-valuenow'), '36');

  // Narrow column B, then press Enter to auto-fit
  resizerB.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', shiftKey: true });
  const narrowedB = parseInt(cols[2].style.width, 10);
  const evEnter = resizerB.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.strictEqual(evEnter.defaultPrevented, true);
  assert.strictEqual(evEnter.propagationStopped, true);
  const fittedB = parseInt(cols[2].style.width, 10);
  assert.ok(fittedB > narrowedB, `Expected Enter auto-fit (${fittedB}) > narrowed (${narrowedB})`);
  assert.strictEqual(resizerB.getAttribute('aria-valuenow'), String(fittedB));

  // Narrow again and press Space to auto-fit
  resizerB.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', shiftKey: true });
  const evSpace = resizerB.dispatchEvent({ type: 'keydown', key: ' ' });
  assert.strictEqual(evSpace.defaultPrevented, true);
  assert.strictEqual(parseInt(cols[2].style.width, 10), fittedB);
})();

(function testSinglePointerClickDragAndDblclick() {
  global.I18N = loadI18n();
  global.document = createFakeDocument('en');
  TP._sessionWidthStore.clear();

  const pane = createFakeElement('div');
  TP.renderTablePreview('id,note\n1,Short', pane, { id: 'tab-ptr', path: 'ptr.csv' });

  const cols = pane.querySelectorAll('col');
  const resizerA = pane.querySelectorAll('.tp-resizer')[0];

  function clickResizer(opts) {
    const o = opts || {};
    resizerA.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 100, clientY: 10, shiftKey: !!o.shiftKey, detail: o.detail ?? 1 });
    global.document.dispatchEvent({ type: 'pointerup', clientX: 101, clientY: 10, shiftKey: !!o.shiftKey, detail: o.detail ?? 1 });
  }

  // Initial width for 'id'/'1' is 56px -> single clicks step through 80, 140, 220, 320, 480, then wrap to 80
  const expectedForward = [80, 140, 220, 320, 480, 80];
  for (const w of expectedForward) {
    clickResizer();
    assert.strictEqual(cols[1].style.width, `${w}px`);
    assert.strictEqual(resizerA.getAttribute('aria-valuenow'), String(w));
    assert.strictEqual(TP._sessionWidthStore.get('tab-ptr')[0], w);
  }

  // Shift+Click from 80 wraps to 480, then steps down to 320
  clickResizer({ shiftKey: true });
  assert.strictEqual(cols[1].style.width, '480px');
  clickResizer({ shiftKey: true });
  assert.strictEqual(cols[1].style.width, '320px');

  // Second click of a double-click (detail: 2) does not step width
  clickResizer({ detail: 2 });
  assert.strictEqual(cols[1].style.width, '320px');

  // Drag past DEFAULT_MAX_FIT_WIDTH (480px) -> aria-valuemax stays >= aria-valuenow
  resizerA.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 100, clientY: 10 });
  global.document.dispatchEvent({ type: 'pointermove', clientX: 380, clientY: 10 }); // +280 => 600px
  global.document.dispatchEvent({ type: 'pointerup', clientX: 380, clientY: 10 });
  assert.strictEqual(cols[1].style.width, '600px');
  assert.strictEqual(resizerA.getAttribute('aria-valuenow'), '600');
  assert.strictEqual(resizerA.getAttribute('aria-valuemax'), '600');
  assert.strictEqual(TP._sessionWidthStore.get('tab-ptr')[0], 600);

  // Double-click auto-fits back down and restores aria-valuemax to 480
  resizerA.dispatchEvent({ type: 'dblclick' });
  const fittedW = parseInt(cols[1].style.width, 10);
  assert.ok(fittedW < 150, `Expected dblclick auto-fit (${fittedW}) < 150`);
  assert.strictEqual(resizerA.getAttribute('aria-valuenow'), String(fittedW));
  assert.strictEqual(resizerA.getAttribute('aria-valuemax'), '480');
})();

console.log('table_preview_test.js: all tests passed');
