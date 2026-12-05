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

console.log('table_preview_test.js: all tests passed');
