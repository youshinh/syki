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

// Minimal fake DOM to test renderTablePreview + expandAllRowsForPrint + restore
function createFakeDom() {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this.dataset = {};
      this.attributes = {};
      this.listeners = {};
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this._className = '';
      this._text = '';
      this.isRoot = false;
    }
    get isConnected() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur.isRoot === true;
    }
    get className() { return this._className; }
    set className(v) { this._className = String(v || ''); }
    get classList() {
      const self = this;
      const list = () => self._className.split(/\s+/).filter(Boolean);
      return {
        add(c) { const s = new Set(list()); s.add(c); self._className = Array.from(s).join(' '); },
        remove(c) { const s = new Set(list()); s.delete(c); self._className = Array.from(s).join(' '); },
        contains(c) { return list().includes(c); }
      };
    }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get rows() { return this.children; }
    get cells() { return this.children; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    matches(sel) {
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      return this.tagName.toLowerCase() === sel.toLowerCase();
    }
    querySelector(sel) {
      const parts = sel.trim().split(/\s+/);
      const findIn = (root, part) => {
        for (const c of root.children) {
          if (c.matches(part)) return c;
          const nested = findIn(c, part);
          if (nested) return nested;
        }
        return null;
      };
      let cur = this;
      for (const p of parts) {
        cur = findIn(cur, p);
        if (!cur) return null;
      }
      return cur;
    }
    insertAdjacentHTML(pos, html) {
      if (pos !== 'beforeend') throw new Error('Unsupported position: ' + pos);
      const parsed = parseSimpleHtml(html);
      for (const el of parsed) this.appendChild(el);
    }
    set innerHTML(html) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      const parsed = parseSimpleHtml(html);
      for (const el of parsed) this.appendChild(el);
    }
  }

  function parseSimpleHtml(html) {
    const roots = [];
    const stack = [];
    const voidTags = new Set(['col']);
    const re = /<(\/?)([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = re.exec(String(html || ''))) !== null) {
      if (m[4] !== undefined) {
        if (stack.length > 0) stack[stack.length - 1]._text += m[4];
        continue;
      }
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const attrs = m[3] || '';
      if (isClose) {
        if (stack.length > 0 && stack[stack.length - 1].tagName.toLowerCase() === tag) {
          stack.pop();
        }
        continue;
      }
      const el = new FakeEl(tag);
      const cls = /class="([^"]*)"/.exec(attrs);
      if (cls) el.className = cls[1];
      const sty = /style="([^"]*)"/.exec(attrs);
      if (sty) {
        const wm = /width\s*:\s*([^;]+)/.exec(sty[1]);
        if (wm) el.style.width = wm[1].trim();
      }
      if (stack.length > 0) stack[stack.length - 1].appendChild(el);
      else roots.push(el);
      if (!voidTags.has(tag)) stack.push(el);
    }
    return roots;
  }

  return {
    createElement: (tag) => new FakeEl(tag),
    FakeEl
  };
}

(function testExpandAllRowsForPrintAndRestore() {
  const fakeDoc = createFakeDom();
  global.document = fakeDoc;
  try {
    // 620 rows; rows 1..500 have 2 cols, row 550 has 4 cols
    const lines = [];
    for (let i = 1; i <= 620; i++) {
      if (i === 550) lines.push(`r${i},v${i},extra1,extra2`);
      else lines.push(`r${i},v${i}`);
    }
    const csv = lines.join('\n');
    const pane = new fakeDoc.FakeEl('div');
    pane.isRoot = true;
    const tab = { id: 'tab-csv-1', path: 'large.csv' };

    TP.renderTablePreview(csv, pane, tab);
    const scrollEl = pane.querySelector('.tp-scroll');
    const tbody = pane.querySelector('tbody');
    const theadRow = pane.querySelector('thead tr');
    const colgroup = pane.querySelector('colgroup');

    assert.strictEqual(tbody.children.length, 500, 'initial render caps at 500 rows');
    assert.strictEqual(theadRow.children.length, 3, 'corner + 2 data headers');
    assert.strictEqual(colgroup.children.length, 3, 'rownum + 2 data cols');
    assert.ok(pane.querySelector('.tp-more-bar'), 'more bar present when truncated');

    // Simulate user-set column width and scroll position
    const colAWidth = colgroup.children[1].style.width;
    scrollEl.scrollTop = 320;
    scrollEl.scrollLeft = 48;
    pane.scrollTop = 12;

    const restore = TP.expandAllRowsForPrint(pane);
    assert.strictEqual(tbody.children.length, 620, 'all 620 rows loaded for print');
    assert.strictEqual(theadRow.children.length, 5, 'header expanded to 4 data cols');
    assert.strictEqual(colgroup.children.length, 5, 'colgroup expanded to 4 data cols');
    assert.strictEqual(colgroup.children[1].style.width, colAWidth, 'existing column width preserved');
    assert.strictEqual(tbody.children[0].children.length, 5, 'existing rows padded to 4 data cols');
    assert.strictEqual(tbody.children[619].children[1]._text, 'r620', 'last row rendered');
    assert.strictEqual(pane.querySelector('.tp-more-bar'), null, 'more bar removed while expanded');

    // Restore back to 500 rows
    restore();
    assert.strictEqual(tbody.children.length, 500, 'restored back to 500 rows');
    assert.strictEqual(theadRow.children.length, 3, 'header restored to 2 data cols');
    assert.strictEqual(colgroup.children.length, 3, 'colgroup restored to 2 data cols');
    assert.strictEqual(colgroup.children[1].style.width, colAWidth, 'column width preserved on restore');
    assert.strictEqual(tbody.children[0].children.length, 3, 'existing rows trimmed back to 2 data cols');
    assert.ok(pane.querySelector('.tp-more-bar'), 'more bar restored');
    assert.strictEqual(scrollEl.scrollTop, 320, 'scrollEl.scrollTop restored');
    assert.strictEqual(scrollEl.scrollLeft, 48, 'scrollEl.scrollLeft restored');
    assert.strictEqual(pane.scrollTop, 12, 'pane.scrollTop restored');

    // Idempotent second restore call
    restore();
    assert.strictEqual(tbody.children.length, 500);

    // User clicks "Load next 500 rows" on a 1200-row TSV -> 1000 rows loaded -> expand to 1200 -> restore to 1000
    const tsvLines = [];
    for (let i = 1; i <= 1200; i++) tsvLines.push(`k${i}\tv${i}`);
    const pane2 = new fakeDoc.FakeEl('div');
    pane2.isRoot = true;
    TP.renderTablePreview(tsvLines.join('\n'), pane2, { id: 'tab-tsv-2', path: 'big.tsv' });
    const moreBtn = pane2.querySelector('.tp-more-btn');
    moreBtn.listeners.click.forEach((fn) => fn());
    assert.strictEqual(pane2.querySelector('tbody').children.length, 1000, 'second chunk loaded');
    const restore2 = TP.expandAllRowsForPrint(pane2);
    assert.strictEqual(pane2.querySelector('tbody').children.length, 1200, 'all 1200 TSV rows loaded');
    assert.strictEqual(pane2.querySelector('.tp-more-bar'), null);
    restore2();
    assert.strictEqual(pane2.querySelector('tbody').children.length, 1000, 'restored to prior 1000-row count');
    assert.ok(pane2.querySelector('.tp-more-bar'), 'more bar restored for remaining 200 rows');

    // Non-truncated table is a safe no-op
    const pane3 = new fakeDoc.FakeEl('div');
    pane3.isRoot = true;
    TP.renderTablePreview('a,b\n1,2', pane3, { id: 'tab-small', path: 'small.csv' });
    const restore3 = TP.expandAllRowsForPrint(pane3);
    assert.strictEqual(pane3.querySelector('tbody').children.length, 2);
    restore3();
    assert.strictEqual(pane3.querySelector('tbody').children.length, 2);
  } finally {
    global.document = undefined;
  }
})();

console.log('table_preview_test.js: all tests passed');
