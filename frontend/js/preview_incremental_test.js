// Unit and regression tests for preview_incremental.js:
// Verifies section splitting, global construct detection (footnotes / reference links),
// string-stage VS Code path linkification, XSS/attribute safety, incremental DOM patching,
// and independent per-pane caching.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;
const PM = require('./preview_markdown.js');
const PI = require('./preview_incremental.js');
const PreviewImages = require('./preview_images.js');
const HtmlComments = require('./html_comments.js');
const FileAnchor = require('./file_anchor.js');

// Load real markdown-it and KaTeX shipped with syki
const ctx = {
  console: console,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
};
ctx.window = ctx;
ctx.self = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'markdown-it.min.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'katex.min.js'), 'utf8'), ctx);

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

// ---- 2. Global construct detection (footnotes & reference links) -------------------------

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

  // Step 2: Add footnote definition -> full fallback with exact parity
  const withFn = '# Intro\n\nParagraph with ref[^1].\n\n[^1]: Footnote **body**';
  const r2 = PI.renderPane(pane, withFn, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r2.mode, 'full');
  assert.strictEqual(r2.fullFallback, true);
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(withFn), ''));
  assert.ok(pane.innerHTML.includes('class="footnote-ref"'));
  assert.ok(pane.innerHTML.includes('<li id="fn-1">Footnote <strong>body</strong>'));

  // Step 3: Modify footnote definition -> still full fallback with updated body
  const modFn = '# Intro\n\nParagraph with ref[^1].\n\n[^1]: Updated footnote body';
  const r3 = PI.renderPane(pane, modFn, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r3.mode, 'full');
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(modFn), ''));
  assert.ok(pane.innerHTML.includes('Updated footnote body'));

  // Step 4: Remove footnote definition -> recovers to incremental mode cleanly
  const r4 = PI.renderPane(pane, plain, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r4.mode, 'incremental');
  assert.strictEqual(r4.fullFallback, false);
  assert.ok(!pane.innerHTML.includes('footnote-ref'));

  // Step 5: Reference link definition -> full fallback with exact parity
  const withRef = 'Check [the docs][docs-id] now.\n\n[docs-id]: https://example.com/docs "Docs Title"';
  const r5 = PI.renderPane(pane, withRef, { mdInstance: mdInst, baseDir: '' });
  assert.strictEqual(r5.mode, 'full');
  assert.strictEqual(r5.fullFallback, true);
  assert.strictEqual(pane.innerHTML, PI.linkifyVsCodePathsHtml(mdInst.render(withRef), ''));
  assert.ok(pane.innerHTML.includes('<a href="https://example.com/docs" title="Docs Title">the docs</a>'));

  // Footnote/ref syntax inside fenced code blocks must NOT trigger global fallback
  const fencedDef = 'Normal paragraph.\n\n```\n[^1]: inside code\n[id]: https://example.com\n```';
  const splitFenced = PI.splitMarkdownSections(fencedDef);
  assert.strictEqual(splitFenced.hasGlobalDefs, false, 'Defs inside code fences must be ignored');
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

console.log('preview_incremental tests passed');
