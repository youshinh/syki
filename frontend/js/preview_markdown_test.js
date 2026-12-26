// Unit and DOM regression tests for preview_markdown.js:
// Verifies KaTeX rules, footnote rules, and DOM TreeWalker VS Code path linkification
// keep HTML attribute boundaries intact and preserve all legitimate preview features.
const assert = require('assert');
const path = require('path');
const { loadScriptsInSandbox } = require('../../tests/helpers/vm_harness.js');

global.window = global;
const PM = require('./preview_markdown.js');

// Load the real markdown-it and KaTeX shipped with the app.
const ctx = loadScriptsInSandbox(
  [
    path.join(__dirname, '..', 'vendor', 'markdown-it.min.js'),
    path.join(__dirname, '..', 'vendor', 'katex.min.js'),
  ],
  { console, setTimeout, clearTimeout }
);
ctx.self = ctx;

function newMd(opts) {
  const md = ctx.markdownit({ html: false, linkify: true, typographer: true, breaks: true });
  PM.installMathRules(md, { katex: (opts && 'katex' in opts) ? opts.katex : ctx.katex });
  PM.installFootnoteRules(md);
  return md;
}

// ---- Minimal DOM implementation for testing TreeWalker linkifyVsCodePaths in Node.js ----

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
const FRAGMENT_NODE = 11;

class MockNode {
  constructor(nodeType) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
    this.ownerDocument = null;
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === ELEMENT_NODE ? this.parentNode : null;
  }
  appendChild(child) {
    if (child.nodeType === FRAGMENT_NODE) {
      const items = child.childNodes.slice();
      child.childNodes.length = 0;
      for (const item of items) this.appendChild(item);
      return child;
    }
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }
  replaceChild(newChild, oldChild) {
    const idx = this.childNodes.indexOf(oldChild);
    if (idx === -1) throw new Error('oldChild not found');
    oldChild.parentNode = null;
    if (newChild.nodeType === FRAGMENT_NODE) {
      const items = newChild.childNodes.slice();
      newChild.childNodes.length = 0;
      for (const item of items) {
        item.parentNode = this;
        item.ownerDocument = this.ownerDocument;
      }
      this.childNodes.splice(idx, 1, ...items);
    } else {
      newChild.parentNode = this;
      newChild.ownerDocument = this.ownerDocument;
      this.childNodes.splice(idx, 1, newChild);
    }
    return oldChild;
  }
  get textContent() {
    if (this.nodeType === TEXT_NODE) return this.nodeValue;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val) {
    this.childNodes = [];
    if (val !== '' && val !== null && val !== undefined) {
      this.appendChild(this.ownerDocument.createTextNode(String(val)));
    }
  }
}

class MockText extends MockNode {
  constructor(val, doc) {
    super(TEXT_NODE);
    this.nodeValue = String(val);
    this.ownerDocument = doc;
  }
}

class MockFragment extends MockNode {
  constructor(doc) {
    super(FRAGMENT_NODE);
    this.ownerDocument = doc;
  }
}

class MockElement extends MockNode {
  constructor(tagName, doc) {
    super(ELEMENT_NODE);
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map();
    this.ownerDocument = doc;
  }
  setAttribute(name, value) {
    this.attrs.set(name.toLowerCase(), String(value));
  }
  getAttribute(name) {
    const v = this.attrs.get(name.toLowerCase());
    return v === undefined ? null : v;
  }
  get className() {
    return this.getAttribute('class') || '';
  }
  matchesSingle(sel) {
    const s = sel.trim();
    if (s.includes(' ')) {
      const parts = s.split(/\s+/);
      if (!this.matchesSingle(parts[parts.length - 1])) return false;
      let p = this.parentElement;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (p && !p.matchesSingle(parts[i])) p = p.parentElement;
        if (!p) return false;
        p = p.parentElement;
      }
      return true;
    }
    if (s.startsWith('.')) {
      const cls = s.slice(1);
      return this.className.split(/\s+/).includes(cls);
    }
    if (s.includes('.')) {
      const [tag, ...classes] = s.split('.');
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      const own = this.className.split(/\s+/);
      return classes.every((c) => own.includes(c));
    }
    return this.tagName === s.toUpperCase();
  }
  matches(selector) {
    return selector.split(',').some((part) => this.matchesSingle(part));
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === ELEMENT_NODE) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === ELEMENT_NODE) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

class MockDocument {
  createElement(tag) { return new MockElement(tag, this); }
  createTextNode(text) { return new MockText(text, this); }
  createDocumentFragment() { return new MockFragment(this); }
  createTreeWalker(root, whatToShow) {
    const nodes = [];
    const collect = (node) => {
      for (const child of node.childNodes) {
        if (whatToShow === 4 && child.nodeType === TEXT_NODE) {
          nodes.push(child);
        }
        if (child.childNodes && child.childNodes.length) {
          collect(child);
        }
      }
    };
    collect(root);
    let idx = -1;
    return {
      nextNode() {
        idx++;
        return idx < nodes.length ? nodes[idx] : null;
      }
    };
  }
}

// ---- 1. Regression tests: placeholders & file:line inside attributes must stay inert ----

(function testPlaceholderStringsInAttributesAreInert() {
  const md = newMd();
  const input = [
    '[^1]: inert footnote body',
    '',
    '$x$ and ref [^1]',
    '',
    'Case1: [link-path](https://example.com/case1 "marker.txt:1")',
    'Case2: [link-katex](https://example.com/KATEXMATHINLINE0XYZ "katex-title")',
    'Case2b: [link-katex-block](https://example.com/KATEXMATHBLOCK0XYZ "KATEXMATHINLINE0XYZ")',
    'Case3: [link-fn](https://example.com/case3 "SYKIFNREF1XYZ")',
    'Case4: [link-fn-url](https://example.com/SYKIFNREF1XYZ "fn-url")',
    'Case5: ![KATEXMATHINLINE0XYZ SYKIFNREF1XYZ marker.txt:1](https://example.com/pic.png "SYKIFNREF1XYZ KATEXMATHINLINE0XYZ")',
  ].join('\n');

  const html = md.render(input);

  // Case 1: link title has literal marker.txt:1
  assert.ok(
    html.includes('<a href="https://example.com/case1" title="marker.txt:1">link-path</a>'),
    'Case1 link must be intact: ' + html
  );
  // Case 2: KATEXMATHINLINE0XYZ in href is NOT replaced with KaTeX HTML
  assert.ok(
    html.includes('<a href="https://example.com/KATEXMATHINLINE0XYZ" title="katex-title">link-katex</a>'),
    'Case2 link must preserve KATEXMATHINLINE0XYZ in href: ' + html
  );
  assert.ok(
    html.includes('<a href="https://example.com/KATEXMATHBLOCK0XYZ" title="KATEXMATHINLINE0XYZ">link-katex-block</a>'),
    'Case2b link must preserve KATEXMATH placeholders in href and title: ' + html
  );
  // Case 3 & 4: SYKIFNREF1XYZ in title/href is NOT replaced with footnote HTML
  assert.ok(
    html.includes('<a href="https://example.com/case3" title="SYKIFNREF1XYZ">link-fn</a>'),
    'Case3 link must preserve SYKIFNREF1XYZ in title: ' + html
  );
  assert.ok(
    html.includes('<a href="https://example.com/SYKIFNREF1XYZ" title="fn-url">link-fn-url</a>'),
    'Case4 link must preserve SYKIFNREF1XYZ in href: ' + html
  );
  // Case 5: image alt and title keep placeholders verbatim
  assert.ok(
    html.includes('<img src="https://example.com/pic.png" alt="KATEXMATHINLINE0XYZ SYKIFNREF1XYZ marker.txt:1" title="SYKIFNREF1XYZ KATEXMATHINLINE0XYZ">'),
    'Case5 image must preserve placeholders in alt and title: ' + html
  );
  // Legitimate $x$ and [^1] in the same document still render!
  assert.ok(html.includes('class="katex"'), 'real $x$ must still render KaTeX');
  assert.ok(html.includes('<sup class="footnote-ref"><a href="#fn-1" id="fnref-1">[1]</a></sup>'), 'real [^1] must still render footnote ref');
  assert.ok(html.includes('<li id="fn-1">inert footnote body'), 'footnote section must render body');
})();

(function testMathAndFootnotesInsideImageAltStayPlainText() {
  const md = newMd();
  const html = md.render('[^1]: body\n\n![alt $x$ and [^1]](https://example.com/a.png)');
  assert.ok(!/<img[^>]*<span/.test(html), 'img tag must never contain injected HTML: ' + html);
  assert.ok(!/<img[^>]*<sup/.test(html), 'img tag must never contain injected sup: ' + html);
  assert.ok(html.includes('<img src="https://example.com/a.png"'), 'img tag must remain valid: ' + html);
})();

// ---- 2. KaTeX rules tests ---------------------------------------------------------------

(function testKatexInlineAndBlockRendering() {
  const md = newMd();
  const html = md.render('Formula $x^2 + y^2 = z^2$ and\n\n$$\\sum_{i=1}^n i$$\n\n$$\n\\alpha + \\beta\n$$');
  const katexMatches = html.match(/class="katex"/g) || [];
  assert.ok(katexMatches.length >= 3, 'Expected >= 3 katex spans, got ' + katexMatches.length + ': ' + html);
  assert.ok(html.includes('<div class="katex-block">'), 'Block math should render inside .katex-block');
  assert.ok(!/<p>\s*<div class="katex-block">/.test(html), 'Block math must not be wrapped in <p>');
})();

(function testCurrencyAndCodeAreExemptFromKatex() {
  const md = newMd();
  const currency = md.render('予算は $100 と $200 です。');
  assert.ok(!currency.includes('class="katex"'), 'Currency must not render KaTeX: ' + currency);
  assert.ok(currency.includes('$100') && currency.includes('$200'));

  const openFullWidthSpace = md.render('価格 $\u3000100$ は税抜');
  assert.ok(!openFullWidthSpace.includes('class="katex"'), 'Opening $ followed by U+3000 must not render KaTeX: ' + openFullWidthSpace);
  assert.ok(openFullWidthSpace.includes('$\u3000100$'));

  const closeFullWidthSpaceBeforeMath = md.render('価格 $100\u3000$ と $x+1$');
  assert.strictEqual((closeFullWidthSpaceBeforeMath.match(/class="katex"/g) || []).length, 1, 'Closing $ after U+3000 must stay literal without breaking later $x+1$: ' + closeFullWidthSpaceBeforeMath);
  assert.ok(closeFullWidthSpaceBeforeMath.includes('$100\u3000$'));

  const fullWidthDigits = md.render('予算は $１００と$９００ です。');
  assert.ok(!fullWidthDigits.includes('class="katex"'), 'Full-width digit currency pair must not render KaTeX: ' + fullWidthDigits);
  assert.ok(fullWidthDigits.includes('$１００と$９００'));

  const fullWidthDigitsAndSpaces = md.render('予算は $０\u3000と\u3000$２００ です。');
  assert.ok(!fullWidthDigitsAndSpaces.includes('class="katex"'), 'Full-width digit and space currency pair must not render KaTeX: ' + fullWidthDigitsAndSpaces);
  assert.ok(fullWidthDigitsAndSpaces.includes('$０\u3000と\u3000$２００'));

  const trailingFullWidthDigit = md.render('$x$２');
  assert.ok(!trailingFullWidthDigit.includes('class="katex"'), 'Closing $ followed by full-width digit must stay literal: ' + trailingFullWidthDigit);
  assert.ok(trailingFullWidthDigit.includes('$x$２'));

  const framedByFullWidthSpaces = md.render('式は\u3000$x+1$\u3000です');
  assert.strictEqual((framedByFullWidthSpaces.match(/class="katex"/g) || []).length, 1, 'Valid inline math surrounded by U+3000 must still render KaTeX: ' + framedByFullWidthSpaces);

  const code = md.render('```\n$x^2$\n$$\ny^2\n$$\n```\n\n`$z$` and \\$w\\$');
  assert.ok(!code.includes('class="katex"'), 'Code blocks, inline code, and escaped $ must not render KaTeX: ' + code);
  assert.ok(code.includes('$x^2$') && code.includes('$z$'));
})();

(function testKatexFallbackWithoutLibrary() {
  const md = newMd({ katex: null });
  const html = md.render('Inline $a < b$ and\n\n$$c > d$$');
  assert.ok(html.includes('$a &lt; b$'), 'Inline fallback should escape HTML: ' + html);
  assert.ok(html.includes('<div class="katex-block">$$c &gt; d$$</div>'), 'Block fallback should escape HTML: ' + html);
})();

// ---- 3. Footnote rules tests ------------------------------------------------------------

(function testFootnotesOrderingCodeExemptionAndIsolation() {
  const md = newMd();
  const html1 = md.render([
    'First[^b] then second[^a] then repeat[^b] and missing[^nope].',
    '',
    '```',
    '[^a]',
    '[^b]: not a def',
    '```',
    '',
    'Inline `[^a]` stays code.',
    '',
    '[^a]: Alpha **bold** and $x$',
    '[^b]: Beta body',
  ].join('\n'));

  assert.ok(html1.includes('<sup class="footnote-ref"><a href="#fn-1" id="fnref-1">[1]</a></sup>'), 'First referenced [^b] gets [1]');
  assert.ok(html1.includes('<sup class="footnote-ref"><a href="#fn-2" id="fnref-2">[2]</a></sup>'), 'Second referenced [^a] gets [2]');
  assert.strictEqual((html1.match(/class="footnote-ref"/g) || []).length, 3, 'Should have 3 refs total (b, a, b)');
  assert.ok(html1.includes('[^nope]'), 'Undefined footnote ref stays plain text');
  assert.ok(html1.includes('<code>[^a]</code>'), 'Inline code footnote stays code');
  assert.ok(html1.includes('<li id="fn-1">Beta body <a href="#fnref-1" class="footnote-backref" aria-label="Back to footnote reference 1">\u21A9</a></li>'));
  assert.ok(html1.includes('<li id="fn-2">Alpha <strong>bold</strong> and ') && html1.includes('class="katex"'));
  assert.ok(html1.includes('href="#fnref-2" class="footnote-backref" aria-label="Back to footnote reference 2"'));

  // Japanese UI language produces localized footnote return label
  const prevDoc = global.document;
  try {
    global.document = { documentElement: { lang: 'ja' } };
    const htmlJa = md.render('Text[^1].\n\n[^1]: Note');
    assert.ok(
      htmlJa.includes('<a href="#fnref-1" class="footnote-backref" aria-label="脚注参照 1 に戻る">\u21A9</a>'),
      'Japanese locale should localize footnote backref aria-label: ' + htmlJa
    );
  } finally {
    global.document = prevDoc;
  }

  // Second render without footnote definitions must not inherit state from html1
  const html2 = md.render('Plain [^a] text');
  assert.ok(!html2.includes('footnote-ref') && !html2.includes('footnotes-list'), 'State must not leak across renders: ' + html2);
  assert.ok(html2.includes('[^a]'));

  // Direct renderFootnoteSectionHtml export works with and without mdInstance.renderInline
  assert.strictEqual(PM.renderFootnoteSectionHtml([], md), '');
  const escapedFallback = PM.renderFootnoteSectionHtml([{ id: 'x', body: '<b>raw</b>' }], null);
  assert.ok(escapedFallback.includes('<li id="fn-1">&lt;b&gt;raw&lt;/b&gt;'), 'Escapes body when mdInstance lacks renderInline');
  assert.ok(escapedFallback.includes('class="footnote-backref" aria-label="Back to footnote reference 1"'));
})();

// ---- 4. DOM TreeWalker linkifyVsCodePaths tests -----------------------------------------

(function testLinkifyVsCodePathsPreservesAttributesAndSkipsAnchors() {
  const doc = new MockDocument();
  const container = doc.createElement('div');

  // Case 1: <a> with title="marker.txt:1" and text "link-path"
  const p1 = doc.createElement('p');
  p1.appendChild(doc.createTextNode('Case1: '));
  const a1 = doc.createElement('a');
  a1.setAttribute('href', 'https://example.com/case1');
  a1.setAttribute('title', 'marker.txt:1');
  a1.textContent = 'link-path';
  p1.appendChild(a1);
  container.appendChild(p1);

  // Existing <a> whose text itself looks like a file path must NOT get nested <a>
  const p2 = doc.createElement('p');
  const a2 = doc.createElement('a');
  a2.setAttribute('href', 'https://example.com/file');
  a2.textContent = 'src/existing.rs:99';
  p2.appendChild(a2);
  container.appendChild(p2);

  // Legitimate plain text path in <p>
  const p3 = doc.createElement('p');
  p3.appendChild(doc.createTextNode('Error at src/main.rs:42 and (lib/util.js:7:3) done'));
  container.appendChild(p3);

  // Legitimate path inside <pre><code> preserving indentation and newlines
  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  code.appendChild(doc.createTextNode('  at src/app.js:120\n    in C:/proj/test.ts:5\n'));
  pre.appendChild(code);
  container.appendChild(pre);

  // Non-paths: URL with port, timestamp, version, IP
  const p4 = doc.createElement('p');
  p4.appendChild(doc.createTextNode('https://example.com:8080/a.js 10:30 v1.2.3:45 127.0.0.1:8080'));
  container.appendChild(p4);

  // BaseDir containing quotes/ampersands to verify setAttribute handles special chars safely
  PM.linkifyVsCodePaths(container, '/work/my "dir" & repo');

  // Assert Case 1 untouched
  assert.strictEqual(a1.getAttribute('title'), 'marker.txt:1');
  assert.strictEqual(a1.textContent, 'link-path');
  assert.notStrictEqual(a1.getAttribute('class'), 'vscode-jump-link');
  assert.strictEqual(p1.querySelectorAll('a').length, 1);

  // Assert existing <a> has no nested <a>
  assert.strictEqual(a2.querySelectorAll('a').length, 0);
  assert.strictEqual(a2.textContent, 'src/existing.rs:99');

  // Assert p3 linkified both paths
  const p3Links = p3.querySelectorAll('a.vscode-jump-link');
  assert.strictEqual(p3Links.length, 2);
  assert.strictEqual(p3Links[0].textContent, 'src/main.rs:42');
  assert.strictEqual(p3Links[0].getAttribute('href'), 'vscode://file//work/my "dir" & repo/src/main.rs:42');
  assert.strictEqual(p3Links[0].getAttribute('title'), 'Open in VS Code (/work/my "dir" & repo/src/main.rs:42)');
  assert.strictEqual(p3Links[1].textContent, 'lib/util.js:7');
  assert.strictEqual(p3.textContent, 'Error at src/main.rs:42 and (lib/util.js:7) done');

  // Assert <pre><code> linkified while preserving exact whitespace/newlines
  const codeLinks = code.querySelectorAll('a.vscode-jump-link');
  assert.strictEqual(codeLinks.length, 2);
  assert.strictEqual(codeLinks[0].textContent, 'src/app.js:120');
  assert.strictEqual(codeLinks[1].textContent, 'C:/proj/test.ts:5');
  assert.strictEqual(codeLinks[1].getAttribute('href'), 'vscode://file/C:/proj/test.ts:5');
  assert.strictEqual(code.textContent, '  at src/app.js:120\n    in C:/proj/test.ts:5\n');

  // Assert non-paths were not linkified
  assert.strictEqual(p4.querySelectorAll('a').length, 0);
})();

(function testLinkifySkipsKatexAndMermaidAndNestedBlockquote() {
  const doc = new MockDocument();
  const container = doc.createElement('div');

  const bq = doc.createElement('blockquote');
  const p = doc.createElement('p');
  p.appendChild(doc.createTextNode('See quote/file.rs:12'));
  const katexSpan = doc.createElement('span');
  katexSpan.setAttribute('class', 'katex');
  katexSpan.appendChild(doc.createTextNode('math.txt:9'));
  p.appendChild(katexSpan);
  bq.appendChild(p);
  container.appendChild(bq);

  const pre = doc.createElement('pre');
  const mermaid = doc.createElement('code');
  mermaid.setAttribute('class', 'language-mermaid');
  mermaid.appendChild(doc.createTextNode('graph TD\n  A[foo.txt:1] --> B'));
  pre.appendChild(mermaid);
  container.appendChild(pre);

  PM.linkifyVsCodePaths(container, '');

  const bqLinks = bq.querySelectorAll('a.vscode-jump-link');
  assert.strictEqual(bqLinks.length, 1, 'Should linkify once in nested blockquote > p and skip .katex');
  assert.strictEqual(bqLinks[0].textContent, 'quote/file.rs:12');
  assert.strictEqual(katexSpan.querySelectorAll('a').length, 0);
  assert.strictEqual(mermaid.querySelectorAll('a').length, 0);
})();

(function testHeadingAnchorsAndOutlineParity() {
  const DO = require('./doc_outline.js');
  assert.strictEqual(DO.slugifyHeading, PM.slugifyHeading, 'DocOutline and PreviewMarkdown must share slugifyHeading');
  assert.strictEqual(DO.createSlugger, PM.createSlugger, 'DocOutline and PreviewMarkdown must share createSlugger');
  const md = newMd();
  PM.installHeadingAnchorRules(md);
  PM.installCjkEmphasisRules(md);

  const src = [
    '# Architecture Overview',
    '',
    '## `Preview` **Pipeline**',
    '',
    '### Duplicate Section',
    '',
    '### Duplicate Section',
    '',
    '## 日本語の見出し',
    '',
    '## <script>alert(1)</script>',
    '',
    '## 日本語_foo_bar_日本語',
    '',
    '## API_v2_概要',
    '',
    '## `code_with_underscores` 解説',
    '',
    '## snake_case_heading',
    '',
    '## foo__bar__baz',
    '',
    '## `a*b*c` と `x~~y~~z`',
    '',
    '## `` `foo_bar` `` と ``code `with` _ticks_``',
    '',
    '## \\_foo\\_ と \\*bar\\*',
    '',
    '## _italic_ and __bold__',
    '',
    '## あいう_斜体_えお',
    '',
    '## `unmatched tick and _italic_',
    '',
    '## **　スペース　**',
    '',
    '## 日本語**　スペース　**日本語',
    '',
    '## 日本語~~　スペース　~~日本語',
    '',
    '## あ**）テスト**い',
    '',
    '## あ~~）取消~~い',
    '',
    '## 2 * 3 * 4',
    '',
    '## 𠮷__𠮷__𠮷',
    '',
    '## é__((テスト))__é',
    '',
    '## あ__「テスト」_い',
    '',
    '## あ_「テスト」__い',
    '',
    '## あ**「テスト」*い',
    '',
    '## foo*(bar)*baz'
  ].join('\n');

  const html = md.render(src);
  const headingMatches = [...html.matchAll(/<h[1-6]\s+id="([^"]+)">([\s\S]*?)<\/h[1-6]>/g)];
  const idMatches = headingMatches.map(m => m[1]);
  const plainMatches = headingMatches.map(m =>
    m[2]
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
  );
  const outlineHeadings = DO.parseHeadings(src);
  const outlineSlugs = outlineHeadings.map(h => h.slug);
  const outlineTexts = outlineHeadings.map(h => h.text);

  assert.deepStrictEqual(idMatches, outlineSlugs, 'Rendered heading IDs must match doc_outline.js slugs exactly');
  assert.deepStrictEqual(plainMatches, outlineTexts, 'Rendered heading display text must match doc_outline.js text exactly');
  assert.strictEqual(idMatches[0], 'architecture-overview');
  assert.strictEqual(idMatches[1], 'preview-pipeline');
  assert.strictEqual(idMatches[2], 'duplicate-section');
  assert.strictEqual(idMatches[3], 'duplicate-section-1');
  assert.strictEqual(idMatches[4], '日本語の見出し');
  assert.strictEqual(idMatches[6], '日本語_foo_bar_日本語');
  assert.strictEqual(idMatches[7], 'api_v2_概要');
  assert.strictEqual(idMatches[8], 'code_with_underscores-解説');
  assert.strictEqual(idMatches[9], 'snake_case_heading');
  assert.strictEqual(idMatches[10], 'foo__bar__baz');
  assert.strictEqual(idMatches[11], 'abc-と-xyz');
  assert.strictEqual(idMatches[12], 'foo_bar-と-code-with-_ticks_');
  assert.strictEqual(idMatches[13], '_foo_-と-bar');
  assert.strictEqual(idMatches[14], 'italic-and-bold');
  assert.strictEqual(idMatches[15], 'あいう斜体えお');
  assert.strictEqual(idMatches[16], 'unmatched-tick-and-italic');
  assert.strictEqual(idMatches[17], 'スペース');
  assert.strictEqual(idMatches[18], '日本語-スペース-日本語');
  assert.strictEqual(idMatches[19], '日本語-スペース-日本語-1');
  assert.strictEqual(idMatches[20], 'あテストい');
  assert.strictEqual(idMatches[21], 'あ取消い');
  assert.strictEqual(idMatches[22], '2-3-4');
  assert.strictEqual(idMatches[23], '𠮷𠮷𠮷');
  assert.strictEqual(idMatches[24], 'éテストé');
  assert.strictEqual(idMatches[25], 'あ_テストい');
  assert.strictEqual(idMatches[26], 'あテスト_い');
  assert.strictEqual(idMatches[27], 'あテストい-1');
  assert.strictEqual(idMatches[28], 'foobarbaz');
  // XSS safety: html: false must escape raw script tag
  assert.ok(!html.includes('<script>alert(1)</script>'), 'Raw script tag must remain escaped');
})();

// ---- CJK-friendly emphasis (* / _ / ~) around Japanese punctuation ----
{
  const md = newMd();
  PM.installCjkEmphasisRules(md);
  // Existing `*` / `**` cases
  assert.strictEqual(md.renderInline('あいう**太字テスト**えお'), 'あいう<strong>太字テスト</strong>えお');
  assert.strictEqual(md.renderInline('あいう**テスト（括弧）**えお'), 'あいう<strong>テスト（括弧）</strong>えお');
  assert.strictEqual(md.renderInline('あいう**「テスト」**えお'), 'あいう<strong>「テスト」</strong>えお');
  assert.strictEqual(md.renderInline('あいう**テスト。**えお'), 'あいう<strong>テスト。</strong>えお');
  assert.strictEqual(md.renderInline('Hello**「テスト」**World'), 'Hello<strong>「テスト」</strong>World');
  assert.strictEqual(md.renderInline('あいう*「斜体」*えお'), 'あいう<em>「斜体」</em>えお');
  assert.strictEqual(md.renderInline('あいう**テスト（括弧）**えお → (** のまま)'), 'あいう<strong>テスト（括弧）</strong>えお → (** のまま)');
  assert.strictEqual(md.renderInline('2 * 3 * 4'), '2 * 3 * 4');
  assert.strictEqual(md.renderInline('あ　**テスト**　い'), 'あ　<strong>テスト</strong>　い');
  assert.strictEqual(md.renderInline('`**テスト。**`'), '<code>**テスト。**</code>');

  // CJK `~~` strikethrough cases
  assert.strictEqual(md.renderInline('あいう~~取消線~~えお'), 'あいう<s>取消線</s>えお');
  assert.strictEqual(md.renderInline('あいう~~「取消」~~えお'), 'あいう<s>「取消」</s>えお');
  assert.strictEqual(md.renderInline('あいう~~テスト（括弧）~~えお'), 'あいう<s>テスト（括弧）</s>えお');
  assert.strictEqual(md.renderInline('あいう~~テスト。~~えお'), 'あいう<s>テスト。</s>えお');
  assert.strictEqual(md.renderInline('Hello~~「取消」~~World'), 'Hello<s>「取消」</s>World');
  assert.strictEqual(md.renderInline('English~~(補足)~~日本語'), 'English<s>(補足)</s>日本語');

  // CJK `_` and `__` emphasis cases
  assert.strictEqual(md.renderInline('あいう_斜体_えお'), 'あいう<em>斜体</em>えお');
  assert.strictEqual(md.renderInline('あいう_「斜体」_えお'), 'あいう<em>「斜体」</em>えお');
  assert.strictEqual(md.renderInline('あいう__太字__えお'), 'あいう<strong>太字</strong>えお');
  assert.strictEqual(md.renderInline('あいう__「太字」__えお'), 'あいう<strong>「太字」</strong>えお');
  assert.strictEqual(md.renderInline('あいう__テスト（括弧）__えお'), 'あいう<strong>テスト（括弧）</strong>えお');
  assert.strictEqual(md.renderInline('日本語_(補足)_日本語'), '日本語<em>(補足)</em>日本語');
  assert.strictEqual(md.renderInline('あいう__太字と_斜体_の混在__えお'), 'あいう<strong>太字と<em>斜体</em>の混在</strong>えお');

  // Mixed ASCII/Unicode punctuation spans adjacent to CJK text
  assert.strictEqual(md.renderInline('English**(補足)**日本語'), 'English<strong>(補足)</strong>日本語');
  assert.strictEqual(md.renderInline('日本語**(補足)**English'), '日本語<strong>(補足)</strong>English');
  assert.strictEqual(md.renderInline('English**“重要”**English'), 'English<strong>“重要”</strong>English');
  assert.strictEqual(md.renderInline('React**(v19)**で導入された'), 'React<strong>(v19)</strong>で導入された');
  assert.strictEqual(md.renderInline('日本語**(v19)**English'), '日本語<strong>(v19)</strong>English');
  assert.strictEqual(md.renderInline('Python~~(v2)~~は非推奨'), 'Python<s>(v2)</s>は非推奨');
  assert.strictEqual(md.renderInline('日本語~~(v2)~~English'), '日本語<s>(v2)</s>English');
  assert.strictEqual(md.renderInline('React*(v19)*で導入された'), 'React<em>(v19)</em>で導入された');
  assert.strictEqual(md.renderInline('日本語*(v19)*English'), '日本語<em>(v19)</em>English');
  assert.strictEqual(md.renderInline('日本語__(v19)__日本語'), '日本語<strong>(v19)</strong>日本語');
  assert.strictEqual(md.renderInline('日本語_(v19)_日本語'), '日本語<em>(v19)</em>日本語');
  assert.strictEqual(md.renderInline('English**(補足)(v19)**English'), 'English<strong>(補足)(v19)</strong>English');
  assert.strictEqual(md.renderInline('React**(v19 `code` \\*)**で導入された'), 'React<strong>(v19 <code>code</code> *)</strong>で導入された');
  // Multi-character punctuation runs adjacent to CJK text
  assert.strictEqual(md.renderInline('English**……日本語**English'), 'English<strong>……日本語</strong>English');
  assert.strictEqual(md.renderInline('English**日本語……**English'), 'English<strong>日本語……</strong>English');
  assert.strictEqual(md.renderInline('English**——日本語——**English'), 'English<strong>——日本語——</strong>English');
  assert.strictEqual(md.renderInline('English**日本語!?**English'), 'English<strong>日本語!?</strong>English');
  assert.strictEqual(md.renderInline('English**((補足))**English'), 'English<strong>((補足))</strong>English');
  assert.strictEqual(md.renderInline('English**((v19))**日本語'), 'English<strong>((v19))</strong>日本語');
  assert.strictEqual(md.renderInline('日本語……**(v19)**English'), '日本語……<strong>(v19)</strong>English');
  assert.strictEqual(md.renderInline('English**(v19)**……日本語'), 'English<strong>(v19)</strong>……日本語');
  // Non-BMP (astral) CJK code points (Extensions B–I and Compatibility Ideographs Supplement)
  assert.strictEqual(md.renderInline('𠮟**(補足)**𠮟'), '𠮟<strong>(補足)</strong>𠮟');
  assert.strictEqual(md.renderInline('English**(𠮟)**English'), 'English<strong>(𠮟)</strong>English');
  assert.strictEqual(md.renderInline('𠮟**(v19)**English'), '𠮟<strong>(v19)</strong>English');
  assert.strictEqual(md.renderInline('English**(v19)**𠮟'), 'English<strong>(v19)</strong>𠮟');
  assert.strictEqual(md.renderInline('𠮟~~(v2)~~𠮟'), '𠮟<s>(v2)</s>𠮟');
  assert.strictEqual(md.renderInline('𠮟_(補足)_𠮟'), '𠮟<em>(補足)</em>𠮟');
  assert.strictEqual(md.renderInline('English**(𰀀)**English'), 'English<strong>(𰀀)</strong>English');
  assert.strictEqual(md.renderInline('English**(丽)**English'), 'English<strong>(丽)</strong>English');
  // Lone surrogates at string boundaries must not throw or hang
  assert.strictEqual(md.renderInline('\uD800*(a)*\uDC00'), '\uD800*(a)*\uDC00');
  assert.strictEqual(md.renderInline('\uDC00*(a)*\uD800'), '\uDC00*(a)*\uD800');
  // Pure ASCII punctuation span keeps stock CommonMark behavior even with CJK text in same paragraph
  assert.strictEqual(md.renderInline('foo*(bar)*baz'), 'foo*(bar)*baz');
  assert.strictEqual(md.renderInline('foo*(bar)*baz あいう**太字**えお'), 'foo*(bar)*baz あいう<strong>太字</strong>えお');
  assert.strictEqual(md.renderInline('foo**(bar)**baz あいう*斜体*えお'), 'foo**(bar)**baz あいう<em>斜体</em>えお');
  assert.strictEqual(md.renderInline('foo*(bar)*baz あいう*斜体*えお'), 'foo*(bar)<em>baz あいう</em>斜体*えお');
  assert.strictEqual(md.renderInline('foo**(bar)**baz あいう**太字**えお'), 'foo**(bar)<strong>baz あいう</strong>太字**えお');
  assert.strictEqual(md.renderInline('あいう*斜体*えお foo*(bar)*baz'), 'あいう<em>斜体</em>えお foo*(bar)*baz');
  assert.strictEqual(md.renderInline('React_(v19)_で導入された'), 'React_(v19)_で導入された');
  assert.strictEqual(md.renderInline('日本語_(v19)_English'), '日本語_(v19)_English');

  // Asymmetric delimiter runs and closing-punctuation opener preservation
  assert.strictEqual(md.renderInline('あ**「テスト」*い'), 'あ*<em>「テスト」</em>い');
  assert.strictEqual(md.renderInline('あ*「テスト」**い'), 'あ<em>「テスト」</em>*い');
  assert.strictEqual(md.renderInline('「テスト」**強調**'), '「テスト」<strong>強調</strong>');
  assert.strictEqual(md.renderInline('「テスト」**強調**「別」'), '「テスト」<strong>強調</strong>「別」');
  assert.strictEqual(md.renderInline('あ**「太字」と*「斜体」*の混在**い'), 'あ<strong>「太字」と<em>「斜体」</em>の混在</strong>い');

  // Nested CJK emphasis across opening/closing punctuation, stray-asterisk, and terminal punctuation
  assert.strictEqual(md.renderInline('あ*外側（**内側**）*い'), 'あ<em>外側（<strong>内側</strong>）</em>い');
  assert.strictEqual(md.renderInline('あ**外側（*内側*）**い'), 'あ<strong>外側（<em>内側</em>）</strong>い');
  assert.strictEqual(md.renderInline('あ*外側「**内側**」*い'), 'あ<em>外側「<strong>内側</strong>」</em>い');
  assert.strictEqual(md.renderInline('あ**外側「*内側*」**い'), 'あ<strong>外側「<em>内側</em>」</strong>い');
  assert.strictEqual(md.renderInline('あ**外側(*内側*)**い'), 'あ<strong>外側(<em>内側</em>)</strong>い');
  assert.strictEqual(md.renderInline('注*参照（**太字**）'), '注*参照（<strong>太字</strong>）');
  assert.strictEqual(md.renderInline('あ_外側（__内側__）_い'), 'あ<em>外側（<strong>内側</strong>）</em>い');
  assert.strictEqual(md.renderInline('あ__外側「_内側_」__い'), 'あ<strong>外側「<em>内側</em>」</strong>い');
  assert.strictEqual(md.renderInline('注*参照。**太字**'), '注*参照。<strong>太字</strong>');
  assert.strictEqual(md.renderInline('あ**文一。*斜体*文二。**い'), 'あ<strong>文一。<em>斜体</em>文二。</strong>い');
  // Closing-punctuation inner emphasis openers and stray-asterisk cases
  assert.strictEqual(md.renderInline('あ**「前」*斜体*後**い'), 'あ<strong>「前」<em>斜体</em>後</strong>い');
  assert.strictEqual(md.renderInline('あ*「前」**太字**後*い'), 'あ<em>「前」<strong>太字</strong>後</em>い');
  assert.strictEqual(md.renderInline('あ**（前）*斜体*後**い'), 'あ<strong>（前）<em>斜体</em>後</strong>い');
  assert.strictEqual(md.renderInline('あ**(前)*斜体*後**い'), 'あ<strong>(前)<em>斜体</em>後</strong>い');
  assert.strictEqual(md.renderInline('注*参照「補」**太字**'), '注*参照「補」<strong>太字</strong>');
  assert.strictEqual(md.renderInline('あ__「前」_斜体_後__い'), 'あ<strong>「前」<em>斜体</em>後</strong>い');
  // Lookahead skips backslash escapes and inline code spans so asymmetric runs still pair
  assert.strictEqual(md.renderInline('あ**「テスト」*い\\*'), 'あ*<em>「テスト」</em>い*');
  assert.strictEqual(md.renderInline('あ**「テスト」*い`*`'), 'あ*<em>「テスト」</em>い<code>*</code>');

  // Nested ASCII emphasis/strikethrough inside mixed-script CJK spans
  assert.strictEqual(
    md.renderInline('React**(v19 **beta** release)**で導入された'),
    'React<strong>(v19 <strong>beta</strong> release)</strong>で導入された'
  );
  assert.strictEqual(
    md.renderInline('React*(v19 *beta* release)*で導入された'),
    'React<em>(v19 <em>beta</em> release)</em>で導入された'
  );
  assert.strictEqual(
    md.renderInline('React*(v19 **beta** release)*で導入された'),
    'React<em>(v19 <strong>beta</strong> release)</em>で導入された'
  );
  assert.strictEqual(
    md.renderInline('React**(v19 (**beta**) release)**で導入された'),
    'React<strong>(v19 (<strong>beta</strong>) release)</strong>で導入された'
  );
  assert.strictEqual(
    md.renderInline('Python~~(v2 ~~old~~ release)~~は非推奨'),
    'Python<s>(v2 <s>old</s> release)</s>は非推奨'
  );
  // Pure-ASCII spans with nested emphasis keep stock CommonMark parity alongside CJK text
  assert.strictEqual(
    md.renderInline('foo*(bar *baz*)*qux あいう*斜体*えお'),
    'foo*(bar <em>baz</em>)<em>qux あいう</em>斜体*えお'
  );
  assert.strictEqual(
    md.renderInline('foo**(bar *baz*)**qux あいう**太字**えお'),
    'foo**(bar <em>baz</em>)<strong>qux あいう</strong>太字**えお'
  );

  // Lookahead skips inline KaTeX math ($...$ and $$...$$) and Markdown link destinations ](...)
  const mathAfterAsym = md.renderInline('あ**「テスト」*い $a*b$');
  assert.ok(mathAfterAsym.startsWith('あ*<em>「テスト」</em>い <span class="katex">'), 'inline $a*b$ must not block asymmetric CJK closer: ' + mathAfterAsym);
  const blockMathAfterAsym = md.renderInline('あ**「テスト」*い $$a*b$$');
  assert.ok(blockMathAfterAsym.startsWith('あ*<em>「テスト」</em>い <div class="katex-block">'), 'inline $$a*b$$ must not block asymmetric CJK closer: ' + blockMathAfterAsym);
  const mathInsideMixed = md.renderInline('React**(v19 $a**b$)**で導入された');
  assert.ok(
    mathInsideMixed.startsWith('React<strong>(v19 <span class="katex">') &&
      mathInsideMixed.endsWith(')</strong>で導入された'),
    'inline math with ** inside mixed-script CJK span must still pair: ' + mathInsideMixed
  );
  assert.strictEqual(
    md.renderInline('あ**「テスト」*い [link](https://example.com/a*b)'),
    'あ*<em>「テスト」</em>い <a href="https://example.com/a*b">link</a>'
  );
  assert.strictEqual(
    md.renderInline('あ**「テスト」*い [link](https://example.com/a(b)*c)'),
    'あ*<em>「テスト」</em>い <a href="https://example.com/a(b)*c">link</a>'
  );
  assert.strictEqual(
    md.renderInline('あ**「テスト」*い [link](<https://example.com/a)b*c>)'),
    'あ*<em>「テスト」</em>い <a href="https://example.com/a)b*c">link</a>'
  );
  assert.strictEqual(
    md.renderInline('React**(v19 [link](https://example.com/a**b))**で導入された'),
    'React<strong>(v19 <a href="https://example.com/a**b">link</a>)</strong>で導入された'
  );
  // Unclosed $, currency ($100), and unclosed ]( fall back to advancing one character
  assert.strictEqual(md.renderInline('あ**「テスト」*い $100'), 'あ*<em>「テスト」</em>い $100');
  assert.strictEqual(md.renderInline('あ**「テスト」*い $100 - $200'), 'あ*<em>「テスト」</em>い $100 - $200');
  assert.strictEqual(md.renderInline('あ**「前」*$100*後**い'), 'あ<strong>「前」<em>$100</em>後</strong>い');
  assert.strictEqual(md.renderInline('あ**「前」*$100 - $200*後**い'), 'あ<strong>「前」<em>$100 - $200</em>後</strong>い');
  assert.strictEqual(md.renderInline('あ**「テスト」*い ](unclosed'), 'あ*<em>「テスト」</em>い ](unclosed');
  assert.strictEqual(md.renderInline('あ**「前」*](unclosed*後**い'), 'あ<strong>「前」<em>](unclosed</em>後</strong>い');
  assert.strictEqual(
    md.renderInline('React**(v19 $unclosed **beta** release)**で導入された'),
    'React<strong>(v19 $unclosed <strong>beta</strong> release)</strong>で導入された'
  );
  assert.strictEqual(
    md.renderInline('React**(v19 ](unclosed **beta** release)**で導入された'),
    'React<strong>(v19 ](unclosed <strong>beta</strong> release)</strong>で導入された'
  );

  // Negative checks: ASCII snake_case, mixed CJK+ASCII snake_case, spaces, and U+3000 full-width spaces
  assert.strictEqual(md.renderInline('foo_bar_baz'), 'foo_bar_baz');
  assert.strictEqual(md.renderInline('日本語_foo_bar_日本語'), '日本語_foo_bar_日本語');
  assert.strictEqual(md.renderInline('日本語**　スペース　**日本語'), '日本語**　スペース　**日本語');
  assert.strictEqual(md.renderInline('日本語~~　スペース　~~日本語'), '日本語~~　スペース　~~日本語');
}

console.log('preview_markdown tests passed');
