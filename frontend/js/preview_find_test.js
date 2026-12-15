const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Engine = require('./find_replace_engine.js');

console.log('=== Preview Find Tests ===');

// Minimal DOM implementation for testing preview DOM traversal, wrapping, and cleanup.
function createMockDocument() {
  class MockNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
      this.ownerDocument = doc;
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        const items = child.childNodes.slice();
        for (const item of items) this.appendChild(item);
        child.childNodes = [];
        return child;
      }
      if (child.parentNode) {
        const idx = child.parentNode.childNodes.indexOf(child);
        if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    replaceChild(newChild, oldChild) {
      const idx = this.childNodes.indexOf(oldChild);
      if (idx === -1) throw new Error('oldChild not found');
      oldChild.parentNode = null;
      if (newChild.nodeType === 11) {
        const items = newChild.childNodes.slice();
        newChild.childNodes = [];
        for (const item of items) item.parentNode = this;
        this.childNodes.splice(idx, 1, ...items);
      } else {
        if (newChild.parentNode) {
          const oldIdx = newChild.parentNode.childNodes.indexOf(newChild);
          if (oldIdx >= 0) newChild.parentNode.childNodes.splice(oldIdx, 1);
        }
        newChild.parentNode = this;
        this.childNodes.splice(idx, 1, newChild);
      }
      return oldChild;
    }
    normalize() {
      let i = 0;
      while (i < this.childNodes.length) {
        const cur = this.childNodes[i];
        if (cur.nodeType === 3) {
          if (cur.nodeValue === '') {
            cur.parentNode = null;
            this.childNodes.splice(i, 1);
            continue;
          }
          if (i + 1 < this.childNodes.length && this.childNodes[i + 1].nodeType === 3) {
            cur.nodeValue += this.childNodes[i + 1].nodeValue;
            this.childNodes[i + 1].parentNode = null;
            this.childNodes.splice(i + 1, 1);
            continue;
          }
        }
        i++;
      }
    }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue;
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      if (this.nodeType === 3) {
        this.nodeValue = String(v);
        return;
      }
      this.childNodes.forEach((c) => { c.parentNode = null; });
      this.childNodes = [];
      if (v !== '' && v !== null && v !== undefined) {
        this.appendChild(doc.createTextNode(String(v)));
      }
    }
  }

  class MockText extends MockNode {
    constructor(val) {
      super(3);
      this.nodeValue = String(val);
    }
  }

  class MockFragment extends MockNode {
    constructor() {
      super(11);
    }
  }

  class MockElement extends MockNode {
    constructor(tagName) {
      super(1);
      this.tagName = String(tagName).toUpperCase();
      this._attrs = {};
      this._classes = new Set();
      this.style = {};
      const self = this;
      this.classList = {
        add: (...cs) => cs.forEach((c) => self._classes.add(c)),
        remove: (...cs) => cs.forEach((c) => self._classes.delete(c)),
        contains: (c) => self._classes.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !self._classes.has(c) : !!force;
          if (on) self._classes.add(c);
          else self._classes.delete(c);
          return on;
        },
      };
    }
    get className() {
      return Array.from(this._classes).join(' ');
    }
    set className(v) {
      this._classes = new Set(String(v || '').split(/\s+/).filter(Boolean));
    }
    setAttribute(k, v) {
      this._attrs[k] = String(v);
    }
    getAttribute(k) {
      return k in this._attrs ? this._attrs[k] : null;
    }
    hasAttribute(k) {
      return k in this._attrs;
    }
    removeAttribute(k) {
      delete this._attrs[k];
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (selector === 'mark.preview-find-match' && c.tagName === 'MARK' && c.classList.contains('preview-find-match')) {
              out.push(c);
            }
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
  }

  const doc = {
    createElement: (tag) => new MockElement(tag),
    createTextNode: (val) => new MockText(val),
    createDocumentFragment: () => new MockFragment(),
  };
  return doc;
}

// 1. Highlight rendered prose + inline code while skipping script, style, iframe, svg, hidden nodes.
{
  const doc = createMockDocument();
  const root = doc.createElement('div');

  const p1 = doc.createElement('p');
  p1.appendChild(doc.createTextNode('Rendered Markdown preview with '));
  const code = doc.createElement('code');
  code.appendChild(doc.createTextNode('syki --preview'));
  p1.appendChild(code);
  p1.appendChild(doc.createTextNode(' and Preview mode.'));
  root.appendChild(p1);

  const script = doc.createElement('script');
  script.appendChild(doc.createTextNode('const preview = true;'));
  root.appendChild(script);

  const style = doc.createElement('style');
  style.appendChild(doc.createTextNode('.preview { color: red; }'));
  root.appendChild(style);

  const iframe = doc.createElement('iframe');
  iframe.appendChild(doc.createTextNode('iframe preview fallback'));
  root.appendChild(iframe);

  const hiddenDiv = doc.createElement('div');
  hiddenDiv.classList.add('hidden');
  hiddenDiv.appendChild(doc.createTextNode('hidden preview'));
  root.appendChild(hiddenDiv);

  const hiddenAttr = doc.createElement('span');
  hiddenAttr.setAttribute('hidden', '');
  hiddenAttr.appendChild(doc.createTextNode('attr hidden preview'));
  root.appendChild(hiddenAttr);

  const katexMathml = doc.createElement('span');
  katexMathml.classList.add('katex-mathml');
  katexMathml.appendChild(doc.createTextNode('preview mathml'));
  root.appendChild(katexMathml);

  const originalText = p1.textContent;

  // Case-insensitive search
  const marks = Engine.highlightPreviewMatches(root, 'preview', {
    useRegex: false,
    caseSensitive: false,
    wholeWord: false,
  });
  assert.strictEqual(marks.length, 3, 'matches only visible text nodes (3 matches, skips script/style/iframe/hidden/katex-mathml)');
  assert.deepStrictEqual(marks.map((m) => m.textContent), ['preview', 'preview', 'Preview']);
  assert.strictEqual(p1.textContent, originalText, 'visible text content is preserved');

  // Active match toggling
  const active1 = Engine.setActivePreviewMatch(marks, 1);
  assert.strictEqual(active1, marks[1]);
  assert.ok(marks[1].classList.contains('active'));
  assert.strictEqual(marks[1].getAttribute('aria-current'), 'true');
  assert.ok(!marks[0].classList.contains('active'));
  assert.strictEqual(marks[0].getAttribute('aria-current'), null);

  Engine.setActivePreviewMatch(marks, 2);
  assert.ok(!marks[1].classList.contains('active'));
  assert.strictEqual(marks[1].getAttribute('aria-current'), null);
  assert.ok(marks[2].classList.contains('active'));
  assert.strictEqual(marks[2].getAttribute('aria-current'), 'true');

  // Case-sensitive search
  const csMarks = Engine.highlightPreviewMatches(root, 'Preview', {
    useRegex: false,
    caseSensitive: true,
    wholeWord: false,
  });
  assert.strictEqual(csMarks.length, 1, 'case-sensitive matches only exact case');
  assert.strictEqual(csMarks[0].textContent, 'Preview');

  // Whole-word + regex search
  const wwMarks = Engine.highlightPreviewMatches(root, 'pre\\w+', {
    useRegex: true,
    caseSensitive: false,
    wholeWord: true,
  });
  assert.strictEqual(wwMarks.length, 3, 'regex + whole-word matches all 3 standalone preview words');

  // Zero-length regex does not inject empty mark nodes
  const zeroMarks = Engine.highlightPreviewMatches(root, '^', {
    useRegex: true,
    caseSensitive: false,
    wholeWord: false,
  });
  assert.strictEqual(zeroMarks.length, 0, 'zero-length matches do not create mark elements');

  // Invalid regex throws
  assert.throws(() => {
    Engine.highlightPreviewMatches(root, '[invalid', { useRegex: true });
  }, SyntaxError, 'invalid regex throws SyntaxError');

  // Cleanup restores clean normalized text nodes
  Engine.highlightPreviewMatches(root, 'preview', { useRegex: false, caseSensitive: false, wholeWord: false });
  assert.strictEqual(root.querySelectorAll('mark.preview-find-match').length, 3);
  const removed = Engine.clearPreviewHighlights(root);
  assert.strictEqual(removed, 3, 'clearPreviewHighlights removes all 3 marks');
  assert.strictEqual(root.querySelectorAll('mark.preview-find-match').length, 0, 'no marks remain after cleanup');
  assert.strictEqual(p1.textContent, originalText, 'paragraph text restored intact');
  assert.strictEqual(code.childNodes.length, 1, 'inline code normalized back to 1 text node');
  assert.strictEqual(code.childNodes[0].nodeType, 3);
}

// 2. Static integration contracts across app.js, index.html, i18n.js, tokens.css, style.css, chrome.css
{
  const repoRoot = path.resolve(__dirname, '..', '..');
  const appJs = fs.readFileSync(path.join(repoRoot, 'frontend', 'js', 'app.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(repoRoot, 'frontend', 'index.html'), 'utf8');
  const chromeCss = fs.readFileSync(path.join(repoRoot, 'frontend', 'css', 'chrome.css'), 'utf8');
  const styleCss = fs.readFileSync(path.join(repoRoot, 'frontend', 'css', 'style.css'), 'utf8');
  const tokensCss = fs.readFileSync(path.join(repoRoot, 'frontend', 'css', 'tokens.css'), 'utf8');

  assert.ok(indexHtml.includes('id="find-scope-badge"'), 'index.html contains #find-scope-badge');
  assert.ok(tokensCss.includes('--preview-find-match-bg:'), 'tokens.css defines --preview-find-match-bg');
  assert.ok(styleCss.includes('mark.preview-find-match.active'), 'style.css styles active preview find matches');
  assert.ok(chromeCss.includes('mark.preview-find-match.active'), 'chrome.css adds forced-colors support for preview find matches');

  // Verify replaceOne and replaceAll trigger debouncedLivePreview when preview or side preview is active
  const replaceOneMatch = appJs.match(/async function replaceOne\(\)[\s\S]*?\n  \}/);
  const replaceAllMatch = appJs.match(/async function replaceAll\(\)[\s\S]*?\n  \}/);
  assert.ok(replaceOneMatch, 'replaceOne is async');
  assert.ok(replaceAllMatch, 'replaceAll is async');
  assert.ok(replaceOneMatch[0].includes('await togglePreview()'), 'replaceOne exits preview mode');
  assert.ok(replaceAllMatch[0].includes('await togglePreview()'), 'replaceAll exits preview mode');
  assert.ok(replaceOneMatch[0].includes('debouncedLivePreview()'), 'replaceOne refreshes live preview');
  assert.ok(replaceAllMatch[0].includes('debouncedLivePreview()'), 'replaceAll refreshes live preview');

  // Verify openGotoLineModal exits preview mode
  const gotoMatch = appJs.match(/async function openGotoLineModal\(\)[\s\S]*?\n  \}/);
  assert.ok(gotoMatch && gotoMatch[0].includes('await togglePreview()'), 'openGotoLineModal exits preview mode');

  // Verify toggleReplaceRow exits preview mode when opening replace
  const toggleRepMatch = appJs.match(/async function toggleReplaceRow\(\)[\s\S]*?\n  \}/);
  assert.ok(toggleRepMatch && toggleRepMatch[0].includes('await togglePreview()'), 'toggleReplaceRow exits preview mode');

  // Verify renderPreview clears preview highlights
  const renderPreviewMatch = appJs.match(/async function renderPreview\(\)[\s\S]*?\n  \}/);
  assert.ok(renderPreviewMatch && renderPreviewMatch[0].includes('clearPreviewFindHighlights()'), 'renderPreview clears preview highlights');
}

console.log('All Preview Find tests passed.');
