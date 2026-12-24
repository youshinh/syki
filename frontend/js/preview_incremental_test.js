// Unit and regression tests for preview_incremental.js:
// Verifies section splitting, global construct detection (footnotes / reference links),
// string-stage VS Code path linkification, XSS/attribute safety, incremental DOM patching,
// and independent per-pane caching.
const assert = require('assert');
const path = require('path');
const { loadScriptsInSandbox } = require('../../tests/helpers/vm_harness.js');

global.window = global;
const PM = require('./preview_markdown.js');
const PI = require('./preview_incremental.js');
const PreviewImages = require('./preview_images.js');
const HtmlComments = require('./html_comments.js');
const FileAnchor = require('./file_anchor.js');

// Load real markdown-it and KaTeX shipped with syki
const ctx = loadScriptsInSandbox(
  [
    path.join(__dirname, '..', 'vendor', 'markdown-it.min.js'),
    path.join(__dirname, '..', 'vendor', 'katex.min.js'),
  ],
  { console, setTimeout, clearTimeout }
);
ctx.self = ctx;

function newMd() {
  const md = ctx.markdownit({ html: false, linkify: true, typographer: true, breaks: true });
  md.inline.ruler.before('html_inline', 'allow_br', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x3C) return false;
    const match = /^<br\s*\/?>/i.exec(state.src.slice(state.pos));
    if (!match) return false;
    if (!silent) state.push('hardbreak', 'br', 0);
    state.pos += match[0].length;
    return true;
  });
  PreviewImages.installLooseImageRule(md);
  PM.installMathRules(md, { katex: ctx.katex });
  PM.installFootnoteRules(md);
  return md;
}

// ---- Minimal DOM mock for incremental DOM patching tests ---------------------------------

class MockNode {
  constructor(nodeType, doc) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
  }
  get firstChild() {
    return this.childNodes.length ? this.childNodes[0] : null;
  }
  get lastChild() {
    return this.childNodes.length ? this.childNodes[this.childNodes.length - 1] : null;
  }
  appendChild(child) {
    if (child.nodeType === 11) {
      const items = child.childNodes.slice();
      child.childNodes.length = 0;
      for (const item of items) {
        item.parentNode = null;
        this.appendChild(item);
      }
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(newChild, refChild) {
    if (!refChild) return this.appendChild(newChild);
    const idx = this.childNodes.indexOf(refChild);
    if (idx === -1) throw new Error('refChild not found');
    if (newChild.nodeType === 11) {
      const items = newChild.childNodes.slice();
      newChild.childNodes.length = 0;
      for (let i = 0; i < items.length; i++) {
        items[i].parentNode = null;
        items[i].parentNode = this;
      }
      this.childNodes.splice(idx, 0, ...items);
      return newChild;
    }
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
    newChild.parentNode = this;
    this.childNodes.splice(idx, 0, newChild);
    return newChild;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx === -1) throw new Error('child not found');
    child.parentNode = null;
    this.childNodes.splice(idx, 1);
    return child;
  }
}

class MockElement extends MockNode {
  constructor(tagName, doc) {
    super(1, doc);
    this.tagName = tagName.toUpperCase();
    this.className = '';
    this._html = '';
    this.htmlSetCount = 0;
    this._attrs = Object.create(null);
  }
  setAttribute(name, val) {
    this._attrs[name] = String(val);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
  }
  get innerHTML() {
    if (this.childNodes.length > 0) {
      return this.childNodes.map((c) => c._html || c.innerHTML || '').join('');
    }
    return this._html;
  }
  set innerHTML(val) {
    this.htmlSetCount++;
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this._html = String(val || '');
    if (this._html !== '') {
      // Simulate non-empty child for firstChild check in full-render cache
      const marker = new MockNode(3, this.ownerDocument);
      marker._html = this._html;
      marker.parentNode = this;
      this.childNodes.push(marker);
    }
  }
}

class MockDocument {
  createElement(tag) { return new MockElement(tag, this); }
  createDocumentFragment() { return new MockNode(11, this); }
}

// ---- 1. Section splitting tests ----------------------------------------------------------

(function testSplitOutsideFencesAndMath() {
  const md = [
    '# Heading 1',
    '',
    'Paragraph 1 line 1',
    'Paragraph 1 line 2',
    '',
    '```js',
    '# Not a heading',
    '',
    'const x = 1;',
    '```',
    '',
    '~~~python',
    'def f():',
    '',
    '    return 2',
    '~~~',
    '',
    '$$',
    'a + b',
    '',
    'c + d',
    '$$',
    '',
    '## Heading 2',
    'Immediate paragraph under heading 2',
  ].join('\n');

  const res = PI.splitMarkdownSections(md);
  assert.strictEqual(res.hasGlobalDefs, false);
  assert.strictEqual(res.sections.length, 6, 'Expected 6 sections, got ' + res.sections.length + ': ' + JSON.stringify(res.sections));
  assert.strictEqual(res.sections[0], '# Heading 1');
  assert.ok(res.sections[2].includes('# Not a heading') && res.sections[2].includes('const x = 1;'), 'Backtick fence must stay intact');
  assert.ok(res.sections[3].includes('def f():') && res.sections[3].includes('return 2'), 'Tilde fence must stay intact');
  assert.ok(res.sections[4].includes('a + b\n\nc + d'), 'Multi-line block math must stay intact');
  assert.ok(res.sections[5].startsWith('## Heading 2'));
})();

(function testLooseListsAndIndentedBlocksStayIntact() {
  const md = [
    '1. First item',
    '',
    '   Continuation paragraph',
    '',
    '2. Second item',
    '',
    'After list paragraph.',
    '',
    '- Bullet A',
    '',
    '- Bullet B',
  ].join('\n');

  const split = PI.splitMarkdownSections(md);
  assert.strictEqual(split.sections.length, 3, 'Loose ordered list, paragraph, and loose bullet list should be 3 sections');

  const mdInst = newMd();
  const fullHtml = mdInst.render(md);
  const sectionHtml = split.sections.map((s) => mdInst.render(s)).join('');
  assert.strictEqual(sectionHtml, fullHtml, 'Section rendering must have exact HTML parity with full-document render');
})();

(function testExactParityAcrossRichMarkdown() {
  let raw = [
    '<!-- hidden comment -->',
    '# Title',
    '',
    'Line with <br> break and inline math $x^2 + y^2$ and path src/main.rs:42.',
    '',
    '![photo](/tmp/Application Support/pic.png)',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| cell 1 | cell 2 |',
    '',
    '> Blockquote line 1',
    '> Blockquote line 2',
    '',
    '$$',
    '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}',
    '$$',
    '',
    '```mermaid',
    'graph TD',
    '  A[src/a.rs:1] --> B',
    '```',
  ].join('\n');

  raw = HtmlComments.removeComments(raw);
  raw = FileAnchor.stripHistoryLinks(raw);

  const mdInst = newMd();
  const fullHtml = PI.linkifyVsCodePathsHtml(mdInst.render(raw), '/repo');
  const split = PI.splitMarkdownSections(raw);
  assert.strictEqual(split.hasGlobalDefs, false);
  const combinedHtml = split.sections.map((s) => PI.linkifyVsCodePathsHtml(mdInst.render(s), '/repo')).join('');
  assert.strictEqual(combinedHtml, fullHtml, 'Rich Markdown section HTML must match full-document HTML exactly');
})();

// ---- 2. Global construct handling (footnotes & reference links) -------------------------

(function testGlobalConstructsTriggerFullFallbackAndRecover() {
  const mdInst = newMd();
  const doc = new MockDocument();
  const pane = doc.createElement('div');

  // Step 1: Normal note -> incremental mode
  const plain = '# Intro\n\nParagraph referencing nothing yet.\n\nTail section.';
  const r1 = PI.renderPane(pane, plain, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r1.mode, 'incremental');
  assert.strictEqual(r1.fullFallback, false);
  assert.strictEqual(r1.totalSections, 3);
  assert.strictEqual(r1.headingsChanged, true);

  // Step 2: Add footnote definition -> rebuilds sections cleanly with exact parity
  const withFn = '# Intro\n\nParagraph with ref[^1].\n\nMiddle body paragraph.\n\n[^1]: Footnote **body**';
  const r2 = PI.renderPane(pane, withFn, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r2.mode, 'incremental');
  assert.strictEqual(r2.fullFallback, false);
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(withFn), ''));
  assert.ok(pane.innerHTML.includes('class="footnote-ref"'));
  assert.ok(pane.innerHTML.includes('<li id="fn-1">Footnote <strong>body</strong>'));

  // Step 2b: Edit a body paragraph while globalSignature stays unchanged -> incremental single-section patch
  const childrenBeforeEdit = pane.childNodes.slice();
  const withFnBodyEdit = '# Intro\n\nParagraph with ref[^1].\n\nMiddle body paragraph EDITED.\n\n[^1]: Footnote **body**';
  const r2b = PI.renderPane(pane, withFnBodyEdit, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r2b.mode, 'incremental');
  assert.strictEqual(r2b.fullFallback, false);
  assert.strictEqual(r2b.dirtyElements.length, 1, 'Only the edited body section should be dirty when globalSignature is unchanged');
  assert.strictEqual(r2b.renderedSections, 1, 'Only 1 section should be re-rendered when globalSignature is unchanged');
  assert.strictEqual(r2b.headingsChanged, false, 'Body-only edit must not mark headingsChanged');
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(withFnBodyEdit), ''));
  assert.strictEqual(pane.childNodes[0], childrenBeforeEdit[0], 'Heading section DOM node must be preserved');
  assert.strictEqual(pane.childNodes[1], childrenBeforeEdit[1], 'Footnote-ref section DOM node must be preserved');
  assert.strictEqual(pane.lastChild, childrenBeforeEdit[childrenBeforeEdit.length - 1], 'Footnote tail DOM node must be preserved');

  // Step 3: Modify footnote definition -> globalSignature changes, rebuilds with updated body
  const modFn = '# Intro\n\nParagraph with ref[^1].\n\nMiddle body paragraph EDITED.\n\n[^1]: Updated footnote body';
  const r3 = PI.renderPane(pane, modFn, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r3.mode, 'incremental');
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(modFn), ''));
  assert.ok(pane.innerHTML.includes('Updated footnote body'));
  assert.ok(!pane.innerHTML.includes('Footnote <strong>body</strong>'));

  // Step 4: Remove footnote definition -> recovers cleanly and removes footnote tail
  const r4 = PI.renderPane(pane, plain, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r4.mode, 'incremental');
  assert.strictEqual(r4.fullFallback, false);
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(plain), ''));
  assert.ok(!pane.innerHTML.includes('footnote-ref'));
  assert.ok(!pane.innerHTML.includes('footnotes-list'));

  // Step 5: Reference link definition -> incremental patching on body edits with exact parity
  const withRef = '# Docs\n\nCheck [the docs][docs-id] now.\n\nOther paragraph.\n\n[docs-id]: https://example.com/docs "Docs Title"';
  const r5 = PI.renderPane(pane, withRef, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r5.mode, 'incremental');
  assert.strictEqual(r5.fullFallback, false);
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(withRef), ''));
  assert.ok(pane.innerHTML.includes('<a href="https://example.com/docs" title="Docs Title">the docs</a>'));

  const refChildrenBefore = pane.childNodes.slice();
  const withRefBodyEdit = '# Docs\n\nCheck [the docs][docs-id] now.\n\nOther paragraph EDITED with [docs-id].\n\n[docs-id]: https://example.com/docs "Docs Title"';
  const r5b = PI.renderPane(pane, withRefBodyEdit, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r5b.mode, 'incremental');
  assert.strictEqual(r5b.dirtyElements.length, 1, 'Only edited section should be dirty with unchanged reference defs');
  assert.strictEqual(r5b.headingsChanged, false);
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(withRefBodyEdit), ''));
  assert.strictEqual(pane.childNodes[0], refChildrenBefore[0]);
  assert.strictEqual(pane.childNodes[1], refChildrenBefore[1]);

  // Step 5b: Edit reference link definition -> globalSignature changes and updates all links
  const withRefDefEdit = '# Docs\n\nCheck [the docs][docs-id] now.\n\nOther paragraph EDITED with [docs-id].\n\n[docs-id]: https://example.org/new "New Title"';
  const r5c = PI.renderPane(pane, withRefDefEdit, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r5c.mode, 'incremental');
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(withRefDefEdit), ''));
  assert.ok(pane.innerHTML.includes('https://example.org/new'));
  assert.ok(!pane.innerHTML.includes('https://example.com/docs'));

  // Footnote/ref syntax inside fenced code blocks must NOT trigger global defs
  const fencedDef = 'Normal paragraph.\n\n```\n[^1]: inside code\n[id]: https://example.com\n```';
  const splitFenced = PI.splitMarkdownSections(fencedDef);
  assert.strictEqual(splitFenced.hasGlobalDefs, false, 'Defs inside code fences must be ignored');
})();

(function testFootnoteNumberingUpdatesOnRefOrderChanges() {
  const mdInst = newMd();
  const doc = new MockDocument();
  const pane = doc.createElement('div');

  const defs = '[^a]: Alpha body\n[^b]: Beta body\n[^c]: Gamma body';

  // Initial: [^b] is [1], [^a] is [2]
  const doc1 = '# Title\n\nFirst[^b].\n\nPlain body.\n\nSecond[^a].\n\n' + defs;
  PI.renderPane(pane, doc1, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(doc1), ''));
  assert.ok(pane.innerHTML.includes('<li id="fn-1">Beta body'));
  assert.ok(pane.innerHTML.includes('<li id="fn-2">Alpha body'));

  // Insert [^c] before [^b] in a new edit -> [^c] becomes [1], [^b] becomes [2], [^a] becomes [3]
  const plainBodyEl = pane.childNodes[2];
  const doc2 = '# Title\n\nZero[^c] then First[^b].\n\nPlain body.\n\nSecond[^a].\n\n' + defs;
  const r2 = PI.renderPane(pane, doc2, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r2.mode, 'incremental');
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(doc2), ''));
  assert.strictEqual(pane.childNodes[2], plainBodyEl, 'Unrelated plain body section must keep DOM identity on footnote renumber');
  assert.ok(pane.innerHTML.includes('<li id="fn-1">Gamma body'));
  assert.ok(pane.innerHTML.includes('<li id="fn-2">Beta body'));
  assert.ok(pane.innerHTML.includes('<li id="fn-3">Alpha body'));

  // Remove [^c] and [^b] -> only [^a] remains as [1]
  const doc3 = '# Title\n\nNo refs here.\n\nPlain body.\n\nSecond[^a].\n\n' + defs;
  PI.renderPane(pane, doc3, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(doc3), ''));
  assert.ok(pane.innerHTML.includes('<li id="fn-1">Alpha body'));
  assert.ok(!pane.innerHTML.includes('id="fn-2"'));

  // Remove all footnote refs while keeping defs -> footnote tail disappears cleanly
  const doc4 = '# Title\n\nNo refs here.\n\nPlain body.\n\nNo refs either.\n\n' + defs;
  PI.renderPane(pane, doc4, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(doc4), ''));
  assert.ok(!pane.innerHTML.includes('footnotes-list'));

  // Re-add a ref with .preview-large-notice present -> footnote tail inserts before notice
  const notice = doc.createElement('div');
  notice.className = 'preview-large-notice';
  pane.appendChild(notice);
  const doc5 = '# Title\n\nBack[^b].\n\nPlain body.\n\nNo refs either.\n\n' + defs;
  PI.renderPane(pane, doc5, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(pane.lastChild, notice, '.preview-large-notice must stay after footnote tail');
  assert.ok(pane.innerHTML.includes('<li id="fn-1">Beta body'));
})();

(function testHeadingsChangedTrackingOnAddEditDelete() {
  const mdInst = newMd();
  const doc = new MockDocument();
  const pane = doc.createElement('div');

  // Initial render with heading -> headingsChanged = true
  const v1 = '# Title\n\nBody paragraph.\n\n## Sub\n\nTail paragraph.';
  const r1 = PI.renderPane(pane, v1, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r1.headingsChanged, true);

  // No-op re-render -> headingsChanged = false
  const rNoop = PI.renderPane(pane, v1, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(rNoop.headingsChanged, false);

  // Body-only paragraph edit -> headingsChanged = false
  const v2 = '# Title\n\nBody paragraph edited.\n\n## Sub\n\nTail paragraph.';
  const r2 = PI.renderPane(pane, v2, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r2.headingsChanged, false);

  // Add plain paragraph -> headingsChanged = false
  const v3 = '# Title\n\nBody paragraph edited.\n\nExtra body paragraph.\n\n## Sub\n\nTail paragraph.';
  const r3 = PI.renderPane(pane, v3, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r3.headingsChanged, false);

  // Delete plain paragraph -> headingsChanged = false
  const r4 = PI.renderPane(pane, v2, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r4.headingsChanged, false);

  // Add a new heading -> headingsChanged = true
  const v5 = '# Title\n\nBody paragraph edited.\n\n## Sub\n\n## Sub\n\nTail paragraph.';
  const r5 = PI.renderPane(pane, v5, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r5.headingsChanged, true);

  // Edit an existing heading -> headingsChanged = true
  const v6 = '# Title\n\nBody paragraph edited.\n\n## Sub\n\n## Sub Renamed\n\nTail paragraph.';
  const r6 = PI.renderPane(pane, v6, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r6.headingsChanged, true);

  // Turn a heading into a plain paragraph -> headingsChanged = true
  const v7 = '# Title\n\nBody paragraph edited.\n\n## Sub\n\nJust a paragraph now.\n\nTail paragraph.';
  const r7 = PI.renderPane(pane, v7, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r7.headingsChanged, true);

  // Delete a heading section -> headingsChanged = true
  const v8 = '# Title\n\nBody paragraph edited.\n\nJust a paragraph now.\n\nTail paragraph.';
  const r8 = PI.renderPane(pane, v8, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r8.headingsChanged, true);
})();

// ---- 3. String-stage VS Code path linkification tests ------------------------------------

(function testStringStageLinkificationAndSafety() {
  const baseDir = '/work/my "dir" & repo';

  // Existing anchor with path in title & path in text must be untouched
  const html1 = '<p>Case1: <a href="https://example.com/case1" title="marker.txt:1">src/existing.rs:99</a> and src/main.rs:42 and (lib/util.js:7:3) done</p>';
  const out1 = PI.linkifyVsCodePathsHtml(html1, baseDir);
  assert.ok(out1.includes('<a href="https://example.com/case1" title="marker.txt:1">src/existing.rs:99</a>'), 'Existing anchor must stay untouched');
  assert.ok(
    out1.includes('<a href="vscode://file//work/my &quot;dir&quot; &amp; repo/src/main.rs:42" class="vscode-jump-link" title="Open in VS Code (/work/my &quot;dir&quot; &amp; repo/src/main.rs:42)">src/main.rs:42</a>'),
    'Attributes must be properly HTML-escaped: ' + out1
  );
  assert.ok(out1.includes('(<a href="vscode://file//work/my &quot;dir&quot; &amp; repo/lib/util.js:7"'), 'Parenthesized path with column must linkify');

  // Quoted path with HTML entities in text
  const htmlQuotes = '<p>See &quot;src/quoted.ts:15&quot; here</p>';
  const outQuotes = PI.linkifyVsCodePathsHtml(htmlQuotes, '');
  assert.ok(outQuotes.includes('&quot;<a href="vscode://file/src/quoted.ts:15" class="vscode-jump-link" title="Open in VS Code (src/quoted.ts:15)">src/quoted.ts:15</a>&quot;'), 'Entity-quoted path should linkify: ' + outQuotes);

  // Skip .katex, <svg>, <math>, <script>, <style>, code.language-mermaid, headings, and img attrs
  const htmlSkip = [
    '<h1>src/heading.rs:10</h1>',
    '<p><img src="a.png" alt="marker.txt:1" title="marker.txt:2"></p>',
    '<p><span class="katex"><span>math.txt:9</span></span></p>',
    '<p><svg><text>svg.txt:3</text></svg></p>',
    '<pre><code class="language-mermaid">graph TD\n  A[foo.txt:1] --&gt; B</code></pre>',
    '<pre><code>  at src/app.js:120\n    in C:/proj/test.ts:5\n</code></pre>',
    '<p>https://example.com:8080/a.js 10:30 v1.2.3:45 127.0.0.1:8080</p>',
  ].join('\n');
  const outSkip = PI.linkifyVsCodePathsHtml(htmlSkip, '');
  assert.ok(!outSkip.includes('heading.rs:10</a>'), 'Headings must not be linkified');
  assert.ok(outSkip.includes('<img src="a.png" alt="marker.txt:1" title="marker.txt:2">'), 'img attributes must stay intact');
  assert.ok(!outSkip.includes('math.txt:9</a>'), '.katex must be skipped');
  assert.ok(!outSkip.includes('svg.txt:3</a>'), 'svg must be skipped');
  assert.ok(!outSkip.includes('foo.txt:1</a>'), 'language-mermaid must be skipped');
  assert.ok(outSkip.includes('vscode://file/src/app.js:120'), 'pre > code must be linkified');
  assert.ok(outSkip.includes('vscode://file/C:/proj/test.ts:5'), 'Windows absolute path must not get baseDir prepended');
  assert.strictEqual((outSkip.match(/vscode-jump-link/g) || []).length, 2, 'Only the 2 paths in <pre><code> should be linkified');
})();

// ---- 4. Incremental DOM patching on a 3,010-line note & dual-pane independence -----------

(function testIncrementalPatchingOn3010LineNote() {
  const mdInst = newMd();
  const doc = new MockDocument();
  const primaryPane = doc.createElement('div');
  const secondaryPane = doc.createElement('div');

  // Build a 3,010-line Markdown note with a Mermaid section in the middle
  const blocks = [];
  blocks.push('# Large Benchmark Note');
  for (let i = 1; i <= 502; i++) {
    if (i === 200) {
      blocks.push('```mermaid\ngraph TD\n  A --> B\n```');
    } else {
      blocks.push(
        `## Section ${i}\n\n` +
        `Paragraph ${i} line 1 with **bold** and \`code\` and src/file_${i}.js:${i}.\n` +
        `Paragraph ${i} line 2 with inline math $x_${i} + 1$.\n` +
        `Paragraph ${i} line 3 details.`
      );
    }
  }
  const largeDoc = blocks.join('\n\n');
  const lineCount = largeDoc.split('\n').length;
  assert.ok(lineCount >= 3000, 'Expected >= 3000 lines, got ' + lineCount);

  // Initial render into primary pane
  const initRes = PI.renderPane(primaryPane, largeDoc, { mdInstance: mdInst, baseDir: '/repo', noteDir: '/repo' });
  assert.strictEqual(initRes.mode, 'incremental');
  assert.strictEqual(initRes.fullFallback, false);
  const initialChildren = primaryPane.childNodes.slice();
  const mermaidSectionIdx = initialChildren.findIndex((el) => el.innerHTML.includes('language-mermaid'));
  assert.ok(mermaidSectionIdx > 0, 'Mermaid section must exist');
  const mermaidSectionEl = initialChildren[mermaidSectionIdx];
  // Simulate Mermaid having replaced the code block with an SVG in that section
  mermaidSectionEl._simulatedSvg = { id: 'mermaid-svg-untouched' };

  // Edit a single paragraph far from the Mermaid section
  const editedDoc = largeDoc.replace('Paragraph 50 line 2 with inline math $x_50 + 1$.', 'Paragraph 50 line 2 EDITED with $y_50 + 2$.');
  const editRes = PI.renderPane(primaryPane, editedDoc, { mdInstance: mdInst, baseDir: '/repo', noteDir: '/repo' });

  assert.strictEqual(editRes.mode, 'incremental');
  assert.strictEqual(editRes.dirtyElements.length, 1, 'Only 1 section should be dirty on single-paragraph edit');
  assert.strictEqual(editRes.renderedSections, 1, 'Only 1 section should be re-rendered');
  assert.strictEqual(primaryPane.childNodes.length, initialChildren.length);

  // Verify every unchanged section DOM node kept exact object identity (including Mermaid section)
  let unchangedCount = 0;
  for (let i = 0; i < initialChildren.length; i++) {
    assert.strictEqual(primaryPane.childNodes[i], initialChildren[i], 'Section element at index ' + i + ' should be preserved by reference');
    if (primaryPane.childNodes[i] !== editRes.dirtyElements[0]) {
      assert.strictEqual(primaryPane.childNodes[i].htmlSetCount, 1, 'Unchanged section innerHTML must not be reassigned');
      unchangedCount++;
    }
  }
  assert.strictEqual(unchangedCount, initialChildren.length - 1);
  assert.strictEqual(primaryPane.childNodes[mermaidSectionIdx]._simulatedSvg.id, 'mermaid-svg-untouched', 'Mermaid SVG node must stay untouched');

  // Verify secondary pane has an independent cache and DOM state
  const secRes = PI.renderPane(secondaryPane, '# Secondary\n\nIndependent pane text.', { mdInstance: mdInst, baseDir: '/other', noteDir: '/other' });
  assert.strictEqual(secRes.mode, 'incremental');
  assert.strictEqual(secRes.totalSections, 2);
  assert.strictEqual(primaryPane.childNodes.length, initialChildren.length, 'Primary pane must be unaffected by secondary pane');

  // Verify insertion & deletion with .preview-large-notice at the end
  const notice = doc.createElement('div');
  notice.className = 'preview-large-notice';
  secondaryPane.appendChild(notice);
  const secInsert = PI.renderPane(secondaryPane, '# Secondary\n\nIndependent pane text.\n\nAppended tail.', { mdInstance: mdInst, baseDir: '/other', noteDir: '/other' });
  assert.strictEqual(secInsert.dirtyElements.length, 1);
  assert.strictEqual(secondaryPane.lastChild, notice, '.preview-large-notice must remain at the end after inserting new section');
  assert.strictEqual(secondaryPane.childNodes.length, 4);

  // Verify deletion removes only the deleted section
  const secDelete = PI.renderPane(secondaryPane, '# Secondary\n\nAppended tail.', { mdInstance: mdInst, baseDir: '/other', noteDir: '/other' });
  assert.strictEqual(secDelete.dirtyElements.length, 0, 'Deleting a middle section should not dirty surviving sections');
  assert.strictEqual(secondaryPane.childNodes.length, 3);
  assert.strictEqual(secondaryPane.lastChild, notice);
})();

(function testFallbackFootnoteTailRendererAriaLabel() {
  const mdInst = newMd();
  // Remove custom footnote_section rule to exercise preview_incremental.js fallback tail renderer
  const savedRule = mdInst.renderer.rules.footnote_section;
  delete mdInst.renderer.rules.footnote_section;
  try {
    const doc = new MockDocument();
    const pane = doc.createElement('div');
    const src = '# Title\n\nBody[^a].\n\n[^a]: Fallback footnote body';
    PI.renderPane(pane, src, { mdInstance: mdInst, baseDir: '' });
    assert.ok(
      pane.innerHTML.includes('<a href="#fnref-1" class="footnote-backref" aria-label="Back to footnote reference 1">\u21A9</a>'),
      'Fallback footnote tail renderer must emit localized aria-label: ' + pane.innerHTML
    );
  } finally {
    mdInst.renderer.rules.footnote_section = savedRule;
  }
})();

// ---- 5. Chunked mounting, cancellation, flush, and pane reusability ----------------------

(function testChunkedMountingFootnotesAndReuse() {
  const mdInst = newMd();
  const doc = new MockDocument();
  const pane = doc.createElement('div');

  const parts = ['# Chunked Doc'];
  for (let i = 1; i <= 30; i++) {
    if (i === 2) {
      parts.push(`## Heading ${i}\n\nEarly ref[^second] and [link][ref-a].`);
    } else if (i === 25) {
      parts.push(`## Heading ${i}\n\nLate ref[^first] and [link][ref-a].`);
    } else {
      parts.push(`## Heading ${i}\n\nBody paragraph ${i} with **bold** text.`);
    }
  }
  parts.push('[ref-a]: https://example.com/a "Ref A"');
  parts.push('[^first]: First def body');
  parts.push('[^second]: Second def body');
  const mdText = parts.join('\n\n');

  const frames = new Map();
  let nextFrameId = 1;
  const scheduleFrame = (cb) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  };
  const cancelFrame = (id) => {
    frames.delete(id);
  };

  const batches = [];
  const initRes = PI.renderPane(pane, mdText, {
    mdInstance: mdInst,
    baseDir: '',
    chunked: true,
    initialMinSections: 6,
    initialMaxSections: 8,
    initialBudgetMs: 0.0001,
    chunkBudgetMs: 0.0001,
    scheduleFrame: scheduleFrame,
    cancelFrame: cancelFrame,
    onBatch: (info) => batches.push(info)
  });

  assert.strictEqual(initRes.pending, true, 'Large doc should schedule remaining sections');
  assert.strictEqual(initRes.mountedSections, 6, 'Initial batch should mount initialMinSections');
  assert.strictEqual(pane.childNodes.length, 6, 'Only initial batch should be in DOM synchronously');
  assert.strictEqual(PI.hasPendingMount(pane), true);
  assert.strictEqual(PI.isPaneReusable(pane), false, 'Incomplete chunked mount must not be reusable');
  assert.strictEqual(frames.size, 1, 'Exactly one frame should be queued');

  // Drain all scheduled frames
  let steps = 0;
  while (frames.size > 0 && steps < 100) {
    const [id, cb] = frames.entries().next().value;
    frames.delete(id);
    cb();
    steps++;
  }

  assert.ok(steps >= 2, 'Should take multiple animation frames to mount remaining sections');
  assert.strictEqual(PI.hasPendingMount(pane), false);
  assert.strictEqual(PI.isPaneReusable(pane), true, 'Completed chunked mount should be reusable');
  assert.strictEqual(batches[batches.length - 1].done, true);
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(mdText), ''), 'Chunked HTML must match full render including footnote numbering and reference links');
  assert.ok(pane.innerHTML.includes('<li id="fn-1">Second def body'), 'Document-order footnote numbering must be preserved');
  assert.ok(pane.innerHTML.includes('<li id="fn-2">First def body'), 'Second footnote must appear as fn-2');

  // Re-rendering unchanged note reuses all DOM nodes and patches zero sections
  const nodesBefore = pane.childNodes.slice();
  const reuseRes = PI.renderPane(pane, mdText, {
    mdInstance: mdInst,
    baseDir: '',
    chunked: true,
    scheduleFrame: scheduleFrame,
    cancelFrame: cancelFrame
  });
  assert.strictEqual(reuseRes.pending, false);
  assert.strictEqual(reuseRes.dirtyElements.length, 0);
  assert.strictEqual(reuseRes.renderedSections, 0);
  assert.strictEqual(pane.childNodes.length, nodesBefore.length);
  for (let i = 0; i < nodesBefore.length; i++) {
    assert.strictEqual(pane.childNodes[i], nodesBefore[i], 'Re-opening unchanged note must reuse exact DOM node at ' + i);
  }
})();

(function testChunkedMountCancellationAndFlush() {
  const mdInst = newMd();
  const doc = new MockDocument();
  const pane = doc.createElement('div');

  const sections = [];
  for (let i = 1; i <= 25; i++) {
    sections.push(`## Sec ${i}\n\nParagraph ${i}.`);
  }
  const mdText = sections.join('\n\n');

  const queuedCallbacks = [];
  let cancelledIds = [];
  let nextFrameId = 1;
  const scheduleFrame = (cb) => {
    const id = nextFrameId++;
    queuedCallbacks.push({ id, cb });
    return id;
  };
  const cancelFrame = (id) => {
    cancelledIds.push(id);
  };

  let batchCount = 0;
  PI.renderPane(pane, mdText, {
    mdInstance: mdInst,
    baseDir: '',
    chunked: true,
    initialMinSections: 5,
    initialMaxSections: 5,
    chunkBudgetMs: 0.0001,
    scheduleFrame: scheduleFrame,
    cancelFrame: cancelFrame,
    onBatch: () => { batchCount++; }
  });

  assert.strictEqual(pane.childNodes.length, 5);
  assert.strictEqual(PI.hasPendingMount(pane), true);

  // Cancel and clear (simulating closing preview or switching tabs mid-mount)
  const staleCallback = queuedCallbacks[0].cb;
  PI.resetPaneState(pane);
  pane.innerHTML = '';
  assert.strictEqual(PI.hasPendingMount(pane), false);
  assert.strictEqual(cancelledIds.length, 1, 'Pending frame must be cancelled');

  // Even if a stale RAF callback still fires, it must be a complete no-op
  staleCallback();
  assert.strictEqual(pane.childNodes.length, 0, 'Stale frame must not append orphaned .md-section nodes');
  assert.strictEqual(batchCount, 0, 'Stale frame must not invoke onBatch');

  // Now test synchronous flushPendingMount with a trailing .preview-large-notice
  const flushBatches = [];
  PI.renderPane(pane, mdText, {
    mdInstance: mdInst,
    baseDir: '',
    chunked: true,
    initialMinSections: 5,
    initialMaxSections: 5,
    chunkBudgetMs: 0.0001,
    scheduleFrame: scheduleFrame,
    cancelFrame: cancelFrame,
    onBatch: (info) => flushBatches.push(info)
  });
  const notice = doc.createElement('div');
  notice.className = 'preview-large-notice';
  pane.appendChild(notice);

  const flushed = PI.flushPendingMount(pane);
  assert.strictEqual(flushed.flushed, true);
  assert.strictEqual(PI.hasPendingMount(pane), false);
  assert.strictEqual(PI.isPaneReusable(pane), true);
  assert.strictEqual(flushBatches.length, 1);
  assert.strictEqual(flushBatches[0].done, true);
  assert.strictEqual(pane.lastChild, notice, '.preview-large-notice must remain last after flush');
  assert.strictEqual(pane.childNodes.length, 51, '50 sections + 1 notice');
})();

// ---- 6. Section source-line ranges, attribute refresh, and scroll anchor interpolation ---

(function testSectionRangesAndSourceLineAttributes() {
  const mdInst = newMd();
  const doc = new MockDocument();
  const pane = doc.createElement('div');

  const md = [
    '',                 // 0 (leading blank)
    '# Heading 1',      // 1
    '',                 // 2
    'Para line 1',      // 3
    'Para line 2',      // 4
    '## Heading 2',     // 5 (adjacent heading without blank line)
    '',                 // 6
    '```mermaid',       // 7
    'graph TD',         // 8
    '  A --> B',        // 9
    '```',              // 10
    '',                 // 11
    '$$',               // 12
    'x^2 + y^2',        // 13
    '$$',               // 14
    '',                 // 15
    'Tail paragraph.',  // 16
    '',                 // 17 (trailing blank)
  ].join('\n');

  const split = PI.splitMarkdownSections(md);
  assert.strictEqual(split.sections.length, 6);
  assert.strictEqual(split.sectionRanges.length, 6);
  assert.deepStrictEqual(split.sectionRanges, [
    { startLine: 1, endLine: 1 },
    { startLine: 3, endLine: 4 },
    { startLine: 5, endLine: 5 },
    { startLine: 7, endLine: 10 },
    { startLine: 12, endLine: 14 },
    { startLine: 16, endLine: 16 },
  ]);

  const r1 = PI.renderPane(pane, md, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r1.totalSections, 6);
  for (let i = 0; i < 6; i++) {
    assert.strictEqual(pane.childNodes[i].getAttribute('data-source-line'), String(split.sectionRanges[i].startLine));
    assert.strictEqual(pane.childNodes[i].getAttribute('data-source-line-end'), String(split.sectionRanges[i].endLine));
  }

  // Insert 3 lines inside section 1 (Para) -> suffix sections 2..5 shift by +3 lines without re-rendering
  const suffixBefore = pane.childNodes.slice(2);
  const mdInserted = [
    '',                 // 0
    '# Heading 1',      // 1
    '',                 // 2
    'Para line 1',      // 3
    'Para line 2',      // 4
    'Para line 3',      // 5
    'Para line 4',      // 6
    'Para line 5',      // 7
    '## Heading 2',     // 8
    '',                 // 9
    '```mermaid',       // 10
    'graph TD',         // 11
    '  A --> B',        // 12
    '```',              // 13
    '',                 // 14
    '$$',               // 15
    'x^2 + y^2',        // 16
    '$$',               // 17
    '',                 // 18
    'Tail paragraph.',  // 19
    '',                 // 20
  ].join('\n');

  const r2 = PI.renderPane(pane, mdInserted, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r2.dirtyElements.length, 1, 'Only edited paragraph section should be dirty');
  assert.strictEqual(r2.renderedSections, 1, 'Zero extra re-rendered sections for unchanged suffix');
  assert.strictEqual(pane.childNodes[1].getAttribute('data-source-line'), '3');
  assert.strictEqual(pane.childNodes[1].getAttribute('data-source-line-end'), '7');
  const expectedShifted = [
    ['8', '8'],
    ['10', '13'],
    ['15', '17'],
    ['19', '19'],
  ];
  for (let k = 0; k < suffixBefore.length; k++) {
    const el = pane.childNodes[2 + k];
    assert.strictEqual(el, suffixBefore[k], 'Suffix element DOM node must be reused');
    assert.strictEqual(el.htmlSetCount, 1, 'Suffix element innerHTML must not be re-rendered');
    assert.strictEqual(el.getAttribute('data-source-line'), expectedShifted[k][0]);
    assert.strictEqual(el.getAttribute('data-source-line-end'), expectedShifted[k][1]);
  }

  // Blank-line-only insertion between sections (prevMidLen === 0 && nextMidLen === 0 fast path) -> updates suffix line attrs with 0 renders
  const mdExtraBlanksBetween = mdInserted.replace('# Heading 1\n\nPara line 1', '# Heading 1\n\n\n\nPara line 1');
  const r3 = PI.renderPane(pane, mdExtraBlanksBetween, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r3.dirtyElements.length, 0);
  assert.strictEqual(r3.renderedSections, 0);
  assert.strictEqual(pane.childNodes[0].getAttribute('data-source-line'), '1');
  assert.strictEqual(pane.childNodes[1].getAttribute('data-source-line'), '5');
  assert.strictEqual(pane.childNodes[5].getAttribute('data-source-line'), '21');
  assert.strictEqual(pane.childNodes[5].htmlSetCount, 1, 'No innerHTML writes on blank-line shift');

  // Delete lines back to original -> suffix attributes shift back accurately without re-rendering
  const r4 = PI.renderPane(pane, md, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r4.dirtyElements.length, 1);
  assert.strictEqual(r4.renderedSections, 0, 'Original paragraph should hit htmlCache');
  assert.strictEqual(pane.childNodes[5].getAttribute('data-source-line'), '16');
  assert.strictEqual(pane.childNodes[5].htmlSetCount, 1);
})();

(function testBuildScrollAnchorsAndInterpolation() {
  // Note with a 500px tall Mermaid diagram spanning lines 2..6
  const offsets = [
    { startLine: 0, previewY: 0 },
    { startLine: 2, previewY: 40 },
    { startLine: 8, previewY: 560 },
    { startLine: 20, previewY: 800 },
    { startLine: 55, previewY: 1450 }, // beyond maxEditorScroll (900)
  ];
  const anchors = PI.buildScrollAnchors(offsets, 20, 900, 1200);
  assert.ok(Array.isArray(anchors));
  assert.deepStrictEqual(anchors, [
    { editorY: 0, previewY: 0 },
    { editorY: 40, previewY: 40 },
    { editorY: 160, previewY: 560 },
    { editorY: 400, previewY: 800 },
    { editorY: 900, previewY: 1200 },
  ]);

  // Exact anchor hits in both directions
  assert.strictEqual(PI.interpolateScroll(anchors, 160, 'editorY', 'previewY'), 560);
  assert.strictEqual(PI.interpolateScroll(anchors, 560, 'previewY', 'editorY'), 160);

  // Midpoint interpolation inside tall diagram section (editorY=100 -> halfway between 40 and 160 -> previewY=300)
  assert.strictEqual(PI.interpolateScroll(anchors, 100, 'editorY', 'previewY'), 300);
  assert.strictEqual(PI.interpolateScroll(anchors, 300, 'previewY', 'editorY'), 100);

  // Boundary clamping
  assert.strictEqual(PI.interpolateScroll(anchors, -10, 'editorY', 'previewY'), 0);
  assert.strictEqual(PI.interpolateScroll(anchors, 9999, 'editorY', 'previewY'), 1200);
  assert.strictEqual(PI.interpolateScroll(anchors, 9999, 'previewY', 'editorY'), 900);

  // Empty offsets returns null (triggers linear fallback)
  assert.strictEqual(PI.buildScrollAnchors([], 20, 900, 1200), null);
})();

(function testBuildScrollAnchorsWrappedAndTailViewport() {
  // Precomputed wrapped editorY overrides uniform startLine * editorLineHeight
  const wrappedOffsets = [
    { startLine: 0, editorY: 0, previewY: 0 },
    { startLine: 1, editorY: 20, previewY: 40 },
    { startLine: 2, editorY: 260, previewY: 220 },  // line 1 wrapped across 12 visual rows
    { startLine: 5, editorY: 700, previewY: 1260 }, // preview past maxPreviewScroll (1200) while editor < maxEditorScroll (900)
    { startLine: 8, editorY: 820, previewY: 1380 }, // redundant after clamping p to 1200
  ];
  const anchors = PI.buildScrollAnchors(wrappedOffsets, 0, 900, 1200);
  assert.deepStrictEqual(anchors, [
    { editorY: 0, previewY: 0 },
    { editorY: 20, previewY: 40 },
    { editorY: 260, previewY: 220 },
    { editorY: 700, previewY: 1200 },
    { editorY: 900, previewY: 1200 },
  ]);

  // Exact wrapped anchor hits and tail-viewport clamping in both directions
  assert.strictEqual(PI.interpolateScroll(anchors, 260, 'editorY', 'previewY'), 220);
  assert.strictEqual(PI.interpolateScroll(anchors, 220, 'previewY', 'editorY'), 260);
  assert.strictEqual(PI.interpolateScroll(anchors, 700, 'editorY', 'previewY'), 1200);
  assert.strictEqual(PI.interpolateScroll(anchors, 800, 'editorY', 'previewY'), 1200);
  assert.strictEqual(PI.interpolateScroll(anchors, 710, 'previewY', 'editorY'), 480);

  // Tail-viewport case where editor reaches maxEditorScroll before preview reaches maxPreviewScroll
  const editorTailOffsets = [
    { startLine: 0, editorY: 0, previewY: 0 },
    { startLine: 3, editorY: 400, previewY: 600 },
    { startLine: 6, editorY: 980, previewY: 1000 }, // editor clamped to 900 while preview is 1000 < 1200
    { startLine: 9, editorY: 1120, previewY: 1150 }, // redundant after clamping e to 900
  ];
  const tailAnchors = PI.buildScrollAnchors(editorTailOffsets, 0, 900, 1200);
  assert.deepStrictEqual(tailAnchors, [
    { editorY: 0, previewY: 0 },
    { editorY: 400, previewY: 600 },
    { editorY: 900, previewY: 1000 },
    { editorY: 900, previewY: 1200 },
  ]);
  assert.strictEqual(PI.interpolateScroll(tailAnchors, 1000, 'previewY', 'editorY'), 900);
  assert.strictEqual(PI.interpolateScroll(tailAnchors, 1100, 'previewY', 'editorY'), 900);
  assert.strictEqual(PI.interpolateScroll(tailAnchors, 650, 'editorY', 'previewY'), 800);

  // Strict monotonicity skips non-increasing interior previewY or editorY entries
  const noisyOffsets = [
    { startLine: 0, editorY: 0, previewY: 0 },
    { startLine: 2, editorY: 100, previewY: 200 },
    { startLine: 3, editorY: 150, previewY: 200 }, // flat previewY -> skipped
    { startLine: 4, editorY: 100, previewY: 300 }, // flat editorY (matches last accepted 100) -> skipped
    { startLine: 5, editorY: 300, previewY: 450 },
  ];
  const cleanAnchors = PI.buildScrollAnchors(noisyOffsets, 0, 900, 1200);
  assert.deepStrictEqual(cleanAnchors, [
    { editorY: 0, previewY: 0 },
    { editorY: 100, previewY: 200 },
    { editorY: 300, previewY: 450 },
    { editorY: 900, previewY: 1200 },
  ]);

  // Invalid editorLineHeight with no precomputed editorY still returns null
  assert.strictEqual(PI.buildScrollAnchors([{ startLine: 2, previewY: 40 }], 0, 900, 1200), null);
})();

console.log('preview_incremental tests passed');
