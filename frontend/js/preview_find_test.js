const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createMockClassList } = require('../../tests/helpers/mock_dom.js');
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

  // Mixed Japanese-ASCII and Japanese prose whole-word search in preview
  const cjkRoot = doc.createElement('div');
  const cjkP = doc.createElement('p');
  cjkP.appendChild(doc.createTextNode('これは日本語です。新しいAPIを使うが新しいAPIsを使うとは限らない。JSON形式。'));
  cjkRoot.appendChild(cjkP);

  const apiMarks = Engine.highlightPreviewMatches(cjkRoot, 'API', {
    useRegex: false,
    caseSensitive: true,
    wholeWord: true,
  });
  assert.strictEqual(apiMarks.length, 1, 'whole-word preview find matches API in 新しいAPIを使う but not APIs');
  assert.strictEqual(apiMarks[0].textContent, 'API');

  const jaMarks = Engine.highlightPreviewMatches(cjkRoot, '日本語', {
    useRegex: false,
    caseSensitive: false,
    wholeWord: true,
  });
  assert.strictEqual(jaMarks.length, 1, 'whole-word preview find matches 日本語 in natural Japanese prose');
  assert.strictEqual(jaMarks[0].textContent, '日本語');

  const partialJaMarks = Engine.highlightPreviewMatches(cjkRoot, '日本', {
    useRegex: false,
    caseSensitive: false,
    wholeWord: true,
  });
  assert.strictEqual(partialJaMarks.length, 0, 'whole-word preview find does not match partial 日本 inside 日本語');

  const jsonMarks = Engine.highlightPreviewMatches(cjkRoot, 'JSON', {
    useRegex: false,
    caseSensitive: true,
    wholeWord: true,
  });
  assert.strictEqual(jsonMarks.length, 1, 'whole-word preview find matches JSON in JSON形式');
  assert.strictEqual(jsonMarks[0].textContent, 'JSON');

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

// 1b. Cross-node inline formatting, block-boundary isolation, multi-segment activation, and cleanup.
{
  const doc = createMockDocument();
  const root = doc.createElement('div');

  const p1 = doc.createElement('p');
  p1.appendChild(doc.createTextNode('Hello '));
  const strong = doc.createElement('strong');
  strong.appendChild(doc.createTextNode('bold'));
  p1.appendChild(strong);
  p1.appendChild(doc.createTextNode(' and '));
  const em = doc.createElement('em');
  em.appendChild(doc.createTextNode('italic'));
  p1.appendChild(em);
  p1.appendChild(doc.createTextNode(' world. Again: '));
  const code = doc.createElement('code');
  code.appendChild(doc.createTextNode('bold and'));
  p1.appendChild(code);
  p1.appendChild(doc.createTextNode(' italic!'));
  root.appendChild(p1);

  const p2 = doc.createElement('p');
  p2.appendChild(doc.createTextNode('Second block'));
  root.appendChild(p2);

  const pBr = doc.createElement('p');
  pBr.appendChild(doc.createTextNode('line1'));
  pBr.appendChild(doc.createElement('br'));
  pBr.appendChild(doc.createTextNode('line2'));
  root.appendChild(pBr);

  const mixed = doc.createElement('div');
  mixed.appendChild(doc.createTextNode('alpha'));
  const innerP = doc.createElement('p');
  innerP.appendChild(doc.createTextNode('beta'));
  mixed.appendChild(innerP);
  mixed.appendChild(doc.createTextNode('gamma'));
  root.appendChild(mixed);

  const p1Original = p1.textContent;

  // Cross-node query spanning <strong>, plain text, and <em> (plus a second match spanning <code> and plain text)
  const crossMarks = Engine.highlightPreviewMatches(root, 'bold and italic', {
    useRegex: false,
    caseSensitive: false,
    wholeWord: false,
  });
  assert.strictEqual(crossMarks.length, 2, 'returns 1 first-mark per logical cross-node match');
  const allDomMarks = root.querySelectorAll('mark.preview-find-match');
  assert.strictEqual(allDomMarks.length, 5, 'creates 3 segments for first match and 2 segments for second match');
  const match0Segs = allDomMarks.filter((m) => m.getAttribute('data-match-index') === '0');
  const match1Segs = allDomMarks.filter((m) => m.getAttribute('data-match-index') === '1');
  assert.deepStrictEqual(match0Segs.map((m) => m.textContent), ['bold', ' and ', 'italic']);
  assert.deepStrictEqual(match1Segs.map((m) => m.textContent), ['bold and', ' italic']);
  assert.strictEqual(crossMarks[0], match0Segs[0], 'first returned mark is the leading segment of match 0');
  assert.strictEqual(crossMarks[1], match1Segs[0], 'second returned mark is the leading segment of match 1');
  assert.strictEqual(p1.textContent, p1Original, 'cross-node highlighting preserves paragraph text');

  // Multi-segment activation toggles every segment of the active match
  const active0 = Engine.setActivePreviewMatch(crossMarks, 0);
  assert.strictEqual(active0, match0Segs[0]);
  assert.ok(match0Segs.every((m) => m.classList.contains('active') && m.getAttribute('aria-current') === 'true'));
  assert.ok(match1Segs.every((m) => !m.classList.contains('active') && m.getAttribute('aria-current') === null));

  const active1 = Engine.setActivePreviewMatch(crossMarks, 1);
  assert.strictEqual(active1, match1Segs[0]);
  assert.ok(match0Segs.every((m) => !m.classList.contains('active') && m.getAttribute('aria-current') === null));
  assert.ok(match1Segs.every((m) => m.classList.contains('active') && m.getAttribute('aria-current') === 'true'));

  // Cleanup removes all segment marks and normalizes split text nodes
  const removedCross = Engine.clearPreviewHighlights(root);
  assert.strictEqual(removedCross, 5, 'clearPreviewHighlights removes all 5 cross-node mark segments');
  assert.strictEqual(root.querySelectorAll('mark.preview-find-match').length, 0);
  assert.strictEqual(p1.textContent, p1Original);
  assert.strictEqual(strong.childNodes.length, 1);
  assert.strictEqual(em.childNodes.length, 1);
  assert.strictEqual(code.childNodes.length, 1);

  // Block-boundary isolation: must NOT match across <p>/<p>, <br>, or nested block elements
  assert.strictEqual(Engine.highlightPreviewMatches(root, 'italic!Second', {}).length, 0, 'does not match across <p> boundary');
  assert.strictEqual(Engine.highlightPreviewMatches(root, 'line1line2', {}).length, 0, 'does not match across <br> boundary');
  assert.strictEqual(Engine.highlightPreviewMatches(root, 'alphagamma', {}).length, 0, 'does not concatenate text split by a nested block element');
}

// 1c. Regression tests: no getComputedStyle calls, skipClear flag, and O(1) setActivePreviewMatch
{
  const doc = createMockDocument();
  const root = doc.createElement('div');
  const p = doc.createElement('p');
  p.appendChild(doc.createTextNode('alpha beta alpha '));
  const strong = doc.createElement('strong');
  strong.appendChild(doc.createTextNode('alp'));
  p.appendChild(strong);
  p.appendChild(doc.createTextNode('ha gamma alpha'));
  root.appendChild(p);

  const inlineHidden = doc.createElement('span');
  inlineHidden.style.display = 'none';
  inlineHidden.appendChild(doc.createTextNode('alpha hidden'));
  root.appendChild(inlineHidden);

  // Verify highlightPreviewMatches never calls window.getComputedStyle
  const hadWindow = Object.prototype.hasOwnProperty.call(global, 'window');
  const prevWindow = global.window;
  let computedStyleCalls = 0;
  global.window = {
    getComputedStyle() {
      computedStyleCalls++;
      return { display: 'block', visibility: 'visible' };
    },
  };
  try {
    const marks = Engine.highlightPreviewMatches(root, 'alpha', {});
    assert.strictEqual(marks.length, 4, 'finds all 4 visible alpha matches (including cross-node match)');
    assert.strictEqual(computedStyleCalls, 0, 'highlightPreviewMatches does not call window.getComputedStyle');
  } finally {
    if (hadWindow) global.window = prevWindow;
    else delete global.window;
  }

  // Verify skipClear: true skips clearPreviewHighlights (querySelectorAll), while default clears
  const origQuerySelectorAll = root.querySelectorAll.bind(root);
  let qsaCalls = 0;
  root.querySelectorAll = (sel) => {
    qsaCalls++;
    return origQuerySelectorAll(sel);
  };
  Engine.clearPreviewHighlights(root);
  qsaCalls = 0;
  const skippedMarks = Engine.highlightPreviewMatches(root, 'alpha', { skipClear: true });
  assert.strictEqual(skippedMarks.length, 4, 'skipClear: true highlights all matches on a clean root');
  assert.strictEqual(qsaCalls, 0, 'skipClear: true does not call clearPreviewHighlights/querySelectorAll');

  const clearedMarks = Engine.highlightPreviewMatches(root, 'alpha', {});
  assert.strictEqual(clearedMarks.length, 4, 'omitting skipClear still clears and re-highlights cleanly');
  assert.strictEqual(qsaCalls, 1, 'omitting skipClear calls clearPreviewHighlights once');
  root.querySelectorAll = origQuerySelectorAll;

  // Verify setActivePreviewMatch only touches previously active and newly active marks/segments
  const allDomMarks = root.querySelectorAll('mark.preview-find-match');
  assert.strictEqual(allDomMarks.length, 5, '4 matches total, with match 2 split across 2 segments');
  const touchCounts = new Map();
  for (const m of allDomMarks) {
    touchCounts.set(m, 0);
    const origToggle = m.classList.toggle;
    m.classList.toggle = (...args) => {
      touchCounts.set(m, touchCounts.get(m) + 1);
      return origToggle(...args);
    };
  }
  const resetTouches = () => {
    for (const m of allDomMarks) touchCounts.set(m, 0);
  };

  // Activate single-segment match 0
  resetTouches();
  assert.strictEqual(Engine.setActivePreviewMatch(clearedMarks, 0), clearedMarks[0]);
  assert.strictEqual(touchCounts.get(clearedMarks[0]), 1, 'touches newly active match 0');
  assert.strictEqual(touchCounts.get(clearedMarks[1]), 0, 'does not touch untouched match 1');
  assert.strictEqual(touchCounts.get(clearedMarks[2]), 0, 'does not touch untouched multi-segment match 2');
  assert.strictEqual(touchCounts.get(clearedMarks[3]), 0, 'does not touch untouched match 3');

  // Move from single-segment match 0 to multi-segment match 2
  const match2Segs = allDomMarks.filter((m) => m.getAttribute('data-match-index') === '2');
  assert.strictEqual(match2Segs.length, 2, 'match 2 has 2 DOM segments');
  resetTouches();
  assert.strictEqual(Engine.setActivePreviewMatch(clearedMarks, 2), clearedMarks[2]);
  assert.strictEqual(touchCounts.get(clearedMarks[0]), 1, 'deactivates previous match 0');
  assert.strictEqual(touchCounts.get(clearedMarks[1]), 0, 'does not touch untouched match 1');
  assert.strictEqual(touchCounts.get(match2Segs[0]), 1, 'activates first segment of match 2');
  assert.strictEqual(touchCounts.get(match2Segs[1]), 1, 'activates second segment of match 2');
  assert.strictEqual(touchCounts.get(clearedMarks[3]), 0, 'does not touch untouched match 3');
  assert.ok(!clearedMarks[0].classList.contains('active') && clearedMarks[0].getAttribute('aria-current') === null);
  assert.ok(match2Segs.every((m) => m.classList.contains('active') && m.getAttribute('aria-current') === 'true'));

  // Move from multi-segment match 2 to single-segment match 3
  resetTouches();
  assert.strictEqual(Engine.setActivePreviewMatch(clearedMarks, 3), clearedMarks[3]);
  assert.strictEqual(touchCounts.get(clearedMarks[0]), 0, 'does not touch untouched match 0');
  assert.strictEqual(touchCounts.get(clearedMarks[1]), 0, 'does not touch untouched match 1');
  assert.strictEqual(touchCounts.get(match2Segs[0]), 1, 'deactivates first segment of previous match 2');
  assert.strictEqual(touchCounts.get(match2Segs[1]), 1, 'deactivates second segment of previous match 2');
  assert.strictEqual(touchCounts.get(clearedMarks[3]), 1, 'activates newly active match 3');
  assert.ok(match2Segs.every((m) => !m.classList.contains('active') && m.getAttribute('aria-current') === null));
  assert.ok(clearedMarks[3].classList.contains('active') && clearedMarks[3].getAttribute('aria-current') === 'true');

  // Out-of-bounds activeIndex clears previous active match and returns null
  resetTouches();
  assert.strictEqual(Engine.setActivePreviewMatch(clearedMarks, -1), null);
  assert.strictEqual(touchCounts.get(clearedMarks[3]), 1, 'deactivates previous match 3 on out-of-bounds index');
  assert.strictEqual(touchCounts.get(clearedMarks[0]), 0, 'does not touch other marks on out-of-bounds index');
  assert.ok(!clearedMarks[3].classList.contains('active') && clearedMarks[3].getAttribute('aria-current') === null);

  assert.strictEqual(Engine.setActivePreviewMatch(clearedMarks, 99), null);
  assert.strictEqual(Engine.setActivePreviewMatch(clearedMarks, NaN), null);
}

// 2. Static integration contracts across app.js, index.html, i18n.js, tokens.css, style.css, chrome.css
{
  const repoRoot = path.resolve(__dirname, '..', '..');
  const appJs = fs.readFileSync(path.join(repoRoot, 'frontend', 'js', 'app.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(repoRoot, 'frontend', 'index.html'), 'utf8');
  const findReplaceBarHtml = fs.readFileSync(path.join(repoRoot, 'frontend', 'partials', 'find-replace-bar.html'), 'utf8');
  const i18nJs = ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(repoRoot, 'frontend', 'js', f), 'utf8')).join('\n');
  const chromeCss = fs.readFileSync(path.join(repoRoot, 'frontend', 'css', 'chrome.css'), 'utf8');
  const panelsCss = fs.readFileSync(path.join(repoRoot, 'frontend', 'css', 'panels.css'), 'utf8');
  const previewCss = fs.readFileSync(path.join(repoRoot, 'frontend', 'css', 'preview.css'), 'utf8');
  const tokensCss = fs.readFileSync(path.join(repoRoot, 'frontend', 'css', 'tokens.css'), 'utf8');

  assert.ok(findReplaceBarHtml.includes('id="find-scope-badge"'), 'partials/find-replace-bar.html contains #find-scope-badge');
  assert.ok(/id="preview-pane"[^>]*tabindex="-1"/.test(indexHtml), 'index.html adds tabindex="-1" to #preview-pane');
  assert.ok(i18nJs.includes('findInvalidRegex:'), 'i18n.js defines findInvalidRegex');
  assert.ok(tokensCss.includes('--preview-find-match-bg:'), 'tokens.css defines --preview-find-match-bg');
  assert.ok(previewCss.includes('mark.preview-find-match.active'), 'preview.css styles active preview find matches');
  assert.ok(chromeCss.includes('mark.preview-find-match.active'), 'chrome.css adds forced-colors support for preview find matches');
  assert.ok(panelsCss.includes('.find-count.is-error') && panelsCss.includes('pointer-events: auto') && panelsCss.includes('cursor: help'), 'panels.css styles hoverable .find-count.is-error');
  assert.ok(panelsCss.includes('.find-input-wrap input[aria-invalid="true"]') && panelsCss.includes('var(--status-error)'), 'panels.css styles invalid #find-input border');

  // Verify runReplaceOperation, replaceOne, and replaceAll use getActivePaneTarget, expandReplacement, and refresh live preview
  const runReplaceMatch = appJs.match(/async function runReplaceOperation\([\s\S]*?\n  \}/);
  const replaceOneMatch = appJs.match(/async function replaceOne\(\)[\s\S]*?\n  \}/);
  const replaceAllMatch = appJs.match(/async function replaceAll\(\)[\s\S]*?\n  \}/);
  assert.ok(runReplaceMatch, 'runReplaceOperation is async');
  assert.ok(replaceOneMatch, 'replaceOne is async');
  assert.ok(replaceAllMatch, 'replaceAll is async');
  assert.ok(replaceOneMatch[0].includes('runReplaceOperation('), 'replaceOne delegates to runReplaceOperation');
  assert.ok(replaceAllMatch[0].includes('runReplaceOperation('), 'replaceAll delegates to runReplaceOperation');
  assert.ok(runReplaceMatch[0].includes('await togglePreview()'), 'runReplaceOperation exits preview mode');
  assert.ok(runReplaceMatch[0].includes('getActivePaneTarget()'), 'runReplaceOperation uses getActivePaneTarget');
  assert.ok(replaceOneMatch[0].includes('expandReplacement('), 'replaceOne expands regex replacement groups');
  assert.ok(runReplaceMatch[0].includes('debouncedLivePreview()'), 'runReplaceOperation refreshes live preview');

  // Verify invalid regex tooltip helpers and closeFindBar preview focus restoration
  const setErrMatch = appJs.match(/function setFindCountRegexError\([\s\S]*?\n  \}/);
  assert.ok(
    setErrMatch &&
    setErrMatch[0].includes("t('findInvalidRegex')") &&
    setErrMatch[0].includes("setAttribute('title'") &&
    setErrMatch[0].includes("setAttribute('aria-label'") &&
    setErrMatch[0].includes("add('is-error')") &&
    setErrMatch[0].includes("'aria-invalid', 'true'"),
    'setFindCountRegexError sets localized title, aria-label, is-error, and aria-invalid'
  );
  assert.ok(runReplaceMatch[0].includes('setFindCountRegexError('), 'runReplaceOperation surfaces regex errors via setFindCountRegexError');
  const closeFindMatch = appJs.match(/function closeFindBar\(\)[\s\S]*?\n  \}/);
  assert.ok(closeFindMatch && closeFindMatch[0].includes('clearFindCountError()'), 'closeFindBar clears error tooltip');
  assert.ok(closeFindMatch && closeFindMatch[0].includes('previewPane.focus()'), 'closeFindBar restores focus to previewPane in preview mode');

  // Verify selectTab refreshes preview find when Find bar is open
  const selectTabMatch = appJs.match(/function selectTab\(tabId\)[\s\S]*?\n  \}/);
  assert.ok(selectTabMatch && selectTabMatch[0].includes('activeTabId !== tabId || !isPreviewFindActive()'), 'selectTab guards async preview find refresh');

  // Verify openGotoLineModal exits preview mode
  const gotoMatch = appJs.match(/async function openGotoLineModal\(\)[\s\S]*?\n  \}/);
  assert.ok(gotoMatch && gotoMatch[0].includes('await togglePreview()'), 'openGotoLineModal exits preview mode');

  // Verify toggleReplaceRow exits preview mode when opening replace
  const toggleRepMatch = appJs.match(/async function toggleReplaceRow\(\)[\s\S]*?\n  \}/);
  assert.ok(toggleRepMatch && toggleRepMatch[0].includes('await togglePreview()'), 'toggleReplaceRow exits preview mode');
  assert.ok(toggleRepMatch && toggleRepMatch[0].includes('exitPreviewFindForReplace()'), 'toggleReplaceRow routes through exitPreviewFindForReplace');

  // Verify shared exitPreviewFindForReplace helper is defined and used by all replace entry points
  const exitPreviewMatch = appJs.match(/async function exitPreviewFindForReplace\(\)[\s\S]*?\n  \}/);
  assert.ok(exitPreviewMatch && exitPreviewMatch[0].includes('await togglePreview()') && exitPreviewMatch[0].includes("activePane = 'primary'"), 'exitPreviewFindForReplace handles full preview and split side preview');
  const openFindMatch = appJs.match(/async function openFindBar\([\s\S]*?\n  \}/);
  assert.ok(openFindMatch && openFindMatch[0].includes('exitPreviewFindForReplace()'), 'openFindBar routes replace through exitPreviewFindForReplace');
  assert.ok(runReplaceMatch[0].includes('exitPreviewFindForReplace()'), 'runReplaceOperation routes through exitPreviewFindForReplace');

  // Verify renderPreview clears preview highlights
  const deferredPreviewJs = fs.readFileSync(path.join(repoRoot, 'frontend', 'js', 'deferred_preview.js'), 'utf8');
  const renderPreviewMatch = deferredPreviewJs.match(/async function renderPreview\(\)[\s\S]*?\n  \}/);
  assert.ok(renderPreviewMatch && renderPreviewMatch[0].includes('clearPreviewFindHighlights()'), 'renderPreview clears preview highlights');
}

// 3. Runtime behavior tests for replaceOne, replaceAll, searchMatches, and closeFindBar from app.js
(async () => {
  const vm = require('vm');
  const repoRoot = path.resolve(__dirname, '..', '..');
  const appJs = fs.readFileSync(path.join(repoRoot, 'frontend', 'js', 'app.js'), 'utf8');

  function extractFn(src, sig) {
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Expected function not found: ${sig}`);
    let p = 0, seen = false, b = 0, inFn = false;
    for (let i = start; i < src.length; i++) {
      const ch = src[i];
      if (!inFn) {
        if (ch === '(') { p++; seen = true; }
        else if (ch === ')') p--;
        else if (ch === '{' && seen && p === 0) { b = 1; inFn = true; }
        continue;
      }
      if (ch === '{') b++;
      else if (ch === '}') {
        b--;
        if (b === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`Closing brace not found for ${sig}`);
  }

  const fnCode = [
    'function getTab(',
    'function getActiveEditor(',
    'function getActiveTab(',
    'function getActivePaneTarget(',
    'function getActivePreviewFindPane(',
    'function isPreviewFindActive(',
    'async function exitPreviewFindForReplace(',
    'function syncReplaceRowExpanded(',
    'async function openFindBar(',
    'function clearFindCountError(',
    'function setFindCountRegexError(',
    'function closeFindBar(',
    'async function toggleReplaceRow(',
    'function searchMatches(',
    'async function runReplaceOperation(',
    'async function replaceOne(',
    'async function replaceAll(',
  ].map((s) => extractFn(appJs, s)).join('\n\n');

  function makeHarness(opts = {}) {
    const tabA = { id: 'tab-a', content: opts.primaryText || 'mail bob@host and alice@home', isDirty: false };
    const tabB = { id: 'tab-b', content: opts.secondaryText || 'secondary untouched', isDirty: false };
    const attrs = {};
    const findCount = {
      textContent: '0/0',
      classList: createMockClassList(),
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return k in attrs ? attrs[k] : null; },
      removeAttribute(k) { delete attrs[k]; },
    };
    const previewFocusCalls = [];
    const editorFocusCalls = [];
    const inputFocusCalls = [];
    let clearPreviewHighlightCalls = 0;
    let paneFocusCalls = 0;
    let livePreviewCalls = 0;
    const editorEl = {
      value: tabA.content,
      selectionStart: 0,
      selectionEnd: 0,
      focus() { editorFocusCalls.push('primary'); },
    };
    const editorSecondary = {
      value: tabB.content,
      selectionStart: 0,
      selectionEnd: 0,
      focus() { editorFocusCalls.push('secondary'); },
    };
    const previewPane = {
      classList: createMockClassList(),
      focus() { previewFocusCalls.push('preview'); },
    };
    let secondaryPreviewPane = opts.secondaryPreviewPane || null;
    if (!secondaryPreviewPane && opts.isSplitMode && opts.secondaryViewMode === 'preview') {
      const sideDoc = createMockDocument();
      const sideRoot = sideDoc.createElement('div');
      const sideP = sideDoc.createElement('p');
      sideP.appendChild(sideDoc.createTextNode(opts.sidePreviewText != null ? opts.sidePreviewText : tabA.content));
      sideRoot.appendChild(sideP);
      sideRoot.focus = () => { previewFocusCalls.push('secondaryPreview'); };
      secondaryPreviewPane = sideRoot;
    }
    const findReplaceBar = {
      hidden: false,
      classList: createMockClassList([], {
        onChange(set) { findReplaceBar.hidden = set.has('hidden'); },
      }),
    };
    const replaceRow = {
      hidden: true,
      classList: createMockClassList(['hidden'], {
        onChange(set) { replaceRow.hidden = set.has('hidden'); },
      }),
    };
    const toggleAttrs = { 'aria-expanded': 'false' };
    const btnToggleReplace = {
      textContent: '▶',
      setAttribute(k, v) { toggleAttrs[k] = String(v); },
      getAttribute(k) { return k in toggleAttrs ? toggleAttrs[k] : null; },
    };
    const findInputAttrs = {};
    const findInput = {
      value: opts.query || '',
      focus() { inputFocusCalls.push('findInput'); },
      select() {},
      setAttribute(k, v) { findInputAttrs[k] = String(v); },
      getAttribute(k) { return k in findInputAttrs ? findInputAttrs[k] : null; },
      removeAttribute(k) { delete findInputAttrs[k]; },
    };
    const replaceInput = {
      value: opts.replace || '',
      focus() { inputFocusCalls.push('replaceInput'); },
      select() {},
    };
    const sandbox = {
      Object, String, Boolean, Math, RegExp, console,
      clearTimeout() {},
      window: { FindReplaceEngine: Engine, ScrapQuote: {} },
      document: { activeElement: null },
      tabs: [tabA, tabB],
      activeTabId: 'tab-a',
      secondaryTabId: 'tab-b',
      isSplitMode: !!opts.isSplitMode,
      activePane: opts.activePane || 'primary',
      secondaryViewMode: opts.secondaryViewMode || 'editor',
      isPreviewMode: !!opts.isPreviewMode,
      editorEl,
      editorSecondary,
      previewPane,
      secondaryPreviewPane,
      findReplaceBar,
      replaceRow,
      btnToggleReplace,
      findInput,
      replaceInput,
      findCount,
      isRegex: !!opts.isRegex,
      isCaseSensitive: !!opts.isCaseSensitive,
      isWholeWord: !!opts.isWholeWord,
      findBarEpoch: 0,
      findMatches: [],
      findSearchedText: null,
      currentMatchIndex: -1,
      previewFindMatches: [],
      hasPreviewFindHighlights: false,
      autocompleteTimer: null,
      t: (k) => (k === 'findInvalidRegex' ? 'Invalid regular expression' : k),
      async ensureFindReplaceBarHydrated() { return findReplaceBar; },
      async ensureFeature() {},
      getSearchSeed() { return ''; },
      cancelPendingSearch() {},
      hideFindMark() {},
      clearPreviewFindHighlights() {
        clearPreviewHighlightCalls++;
        sandbox.previewFindMatches = [];
        sandbox.hasPreviewFindHighlights = false;
        if (sandbox.secondaryPreviewPane && typeof Engine.clearPreviewHighlights === 'function') {
          Engine.clearPreviewHighlights(sandbox.secondaryPreviewPane);
        }
      },
      updatePaneFocusClasses() {
        paneFocusCalls++;
        sandbox.syncFindScopeIndicator();
      },
      syncFindScopeIndicator() {},
      ensureFreshMatches() { sandbox.searchMatches(); },
      async togglePreview() { sandbox.isPreviewMode = false; },
      goToMatch(idx) {
        sandbox.currentMatchIndex = idx;
        sandbox.findCount.textContent = `${idx + 1}/${sandbox.findMatches.length}`;
      },
      replaceRangeWithUndo(ed, start, end, text) {
        ed.value = ed.value.slice(0, start) + text + ed.value.slice(end);
      },
      changedSpan(a, b) {
        let from = 0;
        while (from < a.length && from < b.length && a[from] === b[from]) from++;
        let oldEnd = a.length, newEnd = b.length;
        while (oldEnd > from && newEnd > from && a[oldEnd - 1] === b[newEnd - 1]) { oldEnd--; newEnd--; }
        return { from, oldEnd, newEnd };
      },
      renderTabs() {},
      updateLineNumbers() {},
      updateSecondaryLineNumbers() {},
      scheduleUpdateStatusBar() {},
      saveSessionDebounced() {},
      debouncedLivePreview() { livePreviewCalls++; },
    };
    vm.createContext(sandbox);
    vm.runInContext(
      `${fnCode}\nObject.assign(this, { getActivePreviewFindPane, isPreviewFindActive, exitPreviewFindForReplace, openFindBar, toggleReplaceRow, searchMatches, replaceOne, replaceAll, closeFindBar });`,
      sandbox
    );
    return {
      sandbox, tabA, tabB, editorEl, editorSecondary, findInput, findCount, replaceRow, btnToggleReplace,
      previewFocusCalls, editorFocusCalls, inputFocusCalls,
      getStats: () => ({ clearPreviewHighlightCalls, paneFocusCalls, livePreviewCalls }),
    };
  }

  // 3a. replaceOne expands regex capture groups and advances nextSearchPos past expanded text
  {
    const h = makeHarness({
      primaryText: 'mail bob@host and alice@home',
      query: '(\\w+)@(\\w+)',
      replace: '$2:$1',
      isRegex: true,
    });
    h.sandbox.searchMatches();
    assert.strictEqual(h.sandbox.findMatches.length, 2);
    await h.sandbox.replaceOne();
    assert.strictEqual(h.editorEl.value, 'mail host:bob and alice@home', 'replaceOne expands $2:$1');
    assert.strictEqual(h.tabA.content, 'mail host:bob and alice@home');
    assert.strictEqual(h.sandbox.currentMatchIndex, 0, 'advances to remaining match (alice@home)');
  }

  // 3b. replaceOne handles zero-length regex matches without stalling
  {
    const h = makeHarness({
      primaryText: 'a\nb',
      query: '^',
      replace: '',
      isRegex: true,
    });
    h.sandbox.searchMatches();
    assert.strictEqual(h.sandbox.findMatches.length, 2);
    assert.strictEqual(h.sandbox.currentMatchIndex, 0);
    await h.sandbox.replaceOne();
    assert.strictEqual(h.sandbox.currentMatchIndex, 1, 'advances past zero-length match even with empty replacement');
  }

  // 3c. replaceOne & replaceAll switch focused side preview to primary editor scope while keeping split preview open
  {
    const h = makeHarness({
      primaryText: 'foo bar foo',
      secondaryText: 'secondary untouched',
      query: 'foo',
      replace: 'baz',
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'preview',
    });
    assert.strictEqual(h.sandbox.isPreviewFindActive(), true, 'real isPreviewFindActive() detects focused side preview');
    h.sandbox.searchMatches({ passive: true });
    assert.strictEqual(h.sandbox.findMatches.length, 0, 'side preview search leaves editor findMatches empty');
    assert.strictEqual(h.sandbox.previewFindMatches.length, 2, 'side preview search populates previewFindMatches');

    await h.sandbox.replaceOne();
    assert.strictEqual(h.sandbox.activePane, 'primary', 'replaceOne shifts activePane to primary');
    assert.strictEqual(h.sandbox.isSplitMode, true, 'replaceOne keeps split mode open');
    assert.strictEqual(h.sandbox.secondaryViewMode, 'preview', 'replaceOne keeps side preview mode');
    assert.strictEqual(h.editorEl.value, 'baz bar foo');
    assert.strictEqual(h.tabA.content, 'baz bar foo', 'primary tab updated');
    assert.strictEqual(h.tabB.content, 'secondary untouched', 'secondary tab not corrupted');
    assert.strictEqual(h.tabB.isDirty, false);
    assert.ok(h.getStats().paneFocusCalls >= 1, 'replaceOne updates pane focus classes');
    assert.ok(h.getStats().livePreviewCalls >= 1, 'replaceOne triggers debouncedLivePreview');

    // Simulate clicking secondaryPreviewPane again before Replace All
    h.sandbox.activePane = 'secondary';
    h.sandbox.searchMatches({ passive: true });
    assert.strictEqual(h.sandbox.isPreviewFindActive(), true);
    assert.strictEqual(h.sandbox.findMatches.length, 0);

    await h.sandbox.replaceAll();
    assert.strictEqual(h.sandbox.activePane, 'primary', 'replaceAll shifts activePane to primary');
    assert.strictEqual(h.sandbox.isSplitMode, true, 'replaceAll keeps split mode open');
    assert.strictEqual(h.sandbox.secondaryViewMode, 'preview', 'replaceAll keeps side preview mode');
    assert.strictEqual(h.editorEl.value, 'baz bar baz');
    assert.strictEqual(h.tabA.content, 'baz bar baz');
    assert.strictEqual(h.tabB.content, 'secondary untouched');
    assert.strictEqual(h.tabB.isDirty, false);
  }

  // 3d. searchMatches, replaceOne, and replaceAll surface invalid regex errors with .is-error, aria-invalid, and showMessage, and clear on recovery / close
  {
    const h = makeHarness({ primaryText: 'hello', query: '[unclosed', isRegex: true });
    const messages = [];
    h.sandbox.showMessage = (msg) => messages.push(msg);

    h.sandbox.searchMatches();
    assert.strictEqual(h.findCount.textContent, '!');
    assert.strictEqual(h.findCount.classList.contains('is-error'), true, 'adds is-error class on #find-count');
    assert.ok(h.findCount.getAttribute('title').startsWith('Invalid regular expression:'), 'sets title on invalid regex');
    assert.strictEqual(h.findCount.getAttribute('aria-label'), h.findCount.getAttribute('title'), 'sets matching aria-label');
    assert.strictEqual(h.findInput.getAttribute('aria-invalid'), 'true', 'sets aria-invalid on #find-input');
    assert.strictEqual(h.findInput.getAttribute('aria-describedby'), 'find-count', 'links #find-input aria-describedby to find-count');
    assert.strictEqual(h.findInput.getAttribute('title'), h.findCount.getAttribute('title'), 'sets matching title on #find-input');

    // replaceOne and replaceAll surface the active regex error via showMessage when ensureFreshMatches finds 0 matches
    await h.sandbox.replaceOne();
    assert.strictEqual(messages.length, 1, 'replaceOne shows error message on invalid regex');
    assert.strictEqual(messages[0], h.findCount.getAttribute('title'));

    await h.sandbox.replaceAll();
    assert.strictEqual(messages.length, 2, 'replaceAll shows error message on invalid regex');
    assert.strictEqual(messages[1], h.findCount.getAttribute('title'));

    // Turning off regex mode clears error state
    h.sandbox.isRegex = false;
    h.sandbox.searchMatches();
    assert.strictEqual(h.findCount.classList.contains('is-error'), false, 'clears is-error when regex mode is disabled');
    assert.strictEqual(h.findInput.getAttribute('aria-invalid'), null, 'clears aria-invalid when regex mode is disabled');
    assert.strictEqual(h.findInput.getAttribute('aria-describedby'), null, 'clears aria-describedby when regex mode is disabled');
    assert.strictEqual(h.findInput.getAttribute('title'), null, 'clears title on #find-input when regex mode is disabled');

    // Valid search clears error state
    h.sandbox.isRegex = true;
    h.sandbox.findInput.value = '[unclosed';
    h.sandbox.searchMatches();
    assert.strictEqual(h.findCount.classList.contains('is-error'), true);
    h.sandbox.findInput.value = 'hello';
    h.sandbox.searchMatches();
    assert.strictEqual(h.findCount.textContent, '1/1');
    assert.strictEqual(h.findCount.classList.contains('is-error'), false, 'clears is-error on valid search');
    assert.strictEqual(h.findCount.getAttribute('title'), null, 'clears title on valid search');
    assert.strictEqual(h.findCount.getAttribute('aria-label'), null, 'clears aria-label on valid search');
    assert.strictEqual(h.findInput.getAttribute('aria-invalid'), null, 'clears aria-invalid on valid search');
    assert.strictEqual(h.findInput.getAttribute('aria-describedby'), null, 'clears aria-describedby on valid search');
    assert.strictEqual(h.findInput.getAttribute('title'), null, 'clears title on #find-input on valid search');

    // Empty query clears error state
    h.sandbox.findInput.value = '[bad';
    h.sandbox.searchMatches();
    assert.ok(h.findCount.getAttribute('title'));
    assert.strictEqual(h.findCount.classList.contains('is-error'), true);
    h.sandbox.findInput.value = '';
    h.sandbox.searchMatches();
    assert.strictEqual(h.findCount.classList.contains('is-error'), false, 'clears is-error on empty query');
    assert.strictEqual(h.findCount.getAttribute('title'), null, 'clears title on empty query');
    assert.strictEqual(h.findInput.getAttribute('aria-invalid'), null, 'clears aria-invalid on empty query');

    // closeFindBar clears error state
    h.sandbox.findInput.value = '[bad';
    h.sandbox.searchMatches();
    assert.ok(h.findCount.getAttribute('title'));
    assert.strictEqual(h.findCount.classList.contains('is-error'), true);
    h.sandbox.isPreviewMode = true;
    h.sandbox.closeFindBar();
    assert.strictEqual(h.findCount.classList.contains('is-error'), false, 'clears is-error on closeFindBar');
    assert.strictEqual(h.findCount.getAttribute('title'), null, 'clears title on closeFindBar');
    assert.strictEqual(h.findCount.getAttribute('aria-label'), null, 'clears aria-label on closeFindBar');
    assert.strictEqual(h.findInput.getAttribute('aria-invalid'), null, 'clears aria-invalid on closeFindBar');
    assert.strictEqual(h.findInput.getAttribute('aria-describedby'), null, 'clears aria-describedby on closeFindBar');
    assert.strictEqual(h.findInput.getAttribute('title'), null, 'clears title on #find-input on closeFindBar');
    assert.deepStrictEqual(h.previewFocusCalls, ['preview'], 'closeFindBar focuses previewPane in preview mode');

    // Edge cases: empty error message and already-prefixed error message
    const hEdge = makeHarness({ primaryText: 'hello', query: 'hello', isRegex: true });
    const edgeMessages = [];
    hEdge.sandbox.showMessage = (msg) => edgeMessages.push(msg);
    let throwCount = 0;
    hEdge.sandbox.window.FindReplaceEngine = Object.assign({}, Engine, {
      expandReplacement() {
        throwCount++;
        if (throwCount === 1) throw new Error('');
        throw new Error('Invalid regular expression: bad group');
      },
    });
    hEdge.sandbox.searchMatches();
    assert.strictEqual(hEdge.sandbox.findMatches.length, 1);
    await hEdge.sandbox.replaceOne();
    assert.strictEqual(hEdge.findCount.textContent, '!');
    assert.strictEqual(hEdge.findCount.classList.contains('is-error'), true, 'replaceOne catch sets is-error');
    assert.strictEqual(hEdge.findInput.getAttribute('aria-invalid'), 'true', 'replaceOne catch sets aria-invalid');
    assert.strictEqual(hEdge.findCount.getAttribute('title'), 'Invalid regular expression', 'empty err.message falls back to localized prefix');
    assert.strictEqual(edgeMessages[0], 'Invalid regular expression', 'replaceOne catch notifies via showMessage');

    // replaceAll catch block also updates error UI and calls showMessage without duplicating prefix
    hEdge.sandbox.isWholeWord = true;
    hEdge.sandbox.searchMatches();
    assert.strictEqual(hEdge.sandbox.findMatches.length, 1);
    await hEdge.sandbox.replaceAll();
    assert.strictEqual(hEdge.findCount.textContent, '!');
    assert.strictEqual(hEdge.findCount.classList.contains('is-error'), true, 'replaceAll catch sets is-error');
    assert.strictEqual(hEdge.findInput.getAttribute('aria-invalid'), 'true', 'replaceAll catch sets aria-invalid');
    assert.strictEqual(hEdge.findCount.getAttribute('title'), 'Invalid regular expression: bad group', 'already-prefixed err.message is not duplicated');
    assert.strictEqual(edgeMessages[1], 'Invalid regular expression: bad group', 'replaceAll catch notifies via showMessage');
  }

  // 3e. searchMatches passes skipClear: true to highlightPreviewMatches in preview mode
  {
    const h = makeHarness({ query: 'hello', isPreviewMode: true });
    let capturedOpts = null;
    h.sandbox.window.FindReplaceEngine = Object.assign({}, Engine, {
      highlightPreviewMatches(root, query, opts) {
        capturedOpts = opts;
        return [];
      },
    });
    h.sandbox.searchMatches();
    assert.ok(capturedOpts && capturedOpts.skipClear === true, 'searchMatches passes skipClear: true after clearPreviewFindHighlights');
  }

  // 3f. searchMatches passes matches + activeIndex to editor.setSearchMatches, closeFindBar clears both editors, and replaceAll shows localized count toast
  {
    const h = makeHarness({
      primaryText: 'alpha beta alpha gamma alpha',
      query: 'alpha',
      replace: 'omega',
    });
    const primaryCalls = [];
    const secondaryCalls = [];
    const messages = [];
    h.editorEl.setSearchMatches = (ranges, activeIndex) => {
      primaryCalls.push({ count: ranges.length, activeIndex });
    };
    h.editorSecondary.setSearchMatches = (ranges, activeIndex) => {
      secondaryCalls.push({ count: ranges.length, activeIndex });
    };
    h.sandbox.showMessage = (msg) => messages.push(msg);
    h.sandbox.t = (k, params) => {
      if (k === 'replaceAllDone') return `Replaced ${params.count} matches`;
      if (k === 'replaceAllDoneOne') return 'Replaced 1 match';
      return k;
    };

    h.sandbox.searchMatches();
    assert.deepStrictEqual(primaryCalls[primaryCalls.length - 1], { count: 3, activeIndex: 0 }, 'searchMatches highlights all 3 matches with activeIndex 0');

    await h.sandbox.replaceAll();
    assert.strictEqual(h.editorEl.value, 'omega beta omega gamma omega');
    assert.strictEqual(h.findCount.textContent, '0/0');
    assert.deepStrictEqual(messages, ['Replaced 3 matches'], 'replaceAll shows localized toast with exact replaced count');
    assert.deepStrictEqual(primaryCalls[primaryCalls.length - 1], { count: 0, activeIndex: -1 }, 'searchMatches after replaceAll clears highlights');

    // Single replacement uses singular message
    h.sandbox.findInput.value = 'beta';
    h.sandbox.replaceInput.value = 'delta';
    h.sandbox.searchMatches();
    await h.sandbox.replaceAll();
    assert.strictEqual(messages[messages.length - 1], 'Replaced 1 match', 'replaceAll uses singular toast for 1 match');

    // closeFindBar clears both primary and secondary editors
    h.sandbox.closeFindBar();
    assert.deepStrictEqual(primaryCalls[primaryCalls.length - 1], { count: 0, activeIndex: -1 }, 'closeFindBar clears primary highlights');
    assert.deepStrictEqual(secondaryCalls[secondaryCalls.length - 1], { count: 0, activeIndex: -1 }, 'closeFindBar clears secondary highlights');
  }

  // 3g. syncFindScopeIndicator shows Preview in preview mode, Left/Right Pane in split-editor mode, and hides in single-pane editor mode
  {
    const scopeCode = extractFn(appJs, 'function syncFindScopeIndicator(');
    const badgeAttrs = {};
    const badge = {
      textContent: '',
      title: '',
      setAttribute(k, v) { badgeAttrs[k] = String(v); },
      classList: createMockClassList(['hidden']),
    };
    const bar = {
      classList: createMockClassList(),
    };
    const badgeClasses = badge.classList._set;
    const barClasses = bar.classList._set;
    const dict = {
      findScopePreview: 'Preview',
      findScopePreviewTitle: 'Searching rendered preview.',
      findScopeLeftPane: 'Left Pane',
      findScopeLeftPaneTitle: 'Searching the left pane',
      findScopeRightPane: 'Right Pane',
      findScopeRightPaneTitle: 'Searching the right pane',
    };
    const scopeSandbox = {
      isSplitMode: false,
      secondaryViewMode: 'editor',
      activePane: 'primary',
      editorSecondary: {},
      findScopeBadge: badge,
      findReplaceBar: bar,
      _preview: false,
      isPreviewFindActive() { return scopeSandbox._preview; },
      t: (k) => dict[k] || k,
    };
    vm.createContext(scopeSandbox);
    vm.runInContext(`${scopeCode}\nthis.syncFindScopeIndicator = syncFindScopeIndicator;`, scopeSandbox);

    // Single-pane editor: hidden
    scopeSandbox.syncFindScopeIndicator();
    assert.strictEqual(badgeClasses.has('hidden'), true, 'hidden in single-pane editor');
    assert.strictEqual(barClasses.has('has-scope-badge'), false);

    // Split-editor mode, primary pane active: Left Pane
    scopeSandbox.isSplitMode = true;
    scopeSandbox.secondaryViewMode = 'editor';
    scopeSandbox.activePane = 'primary';
    scopeSandbox.syncFindScopeIndicator();
    assert.strictEqual(badgeClasses.has('hidden'), false, 'visible in split-editor mode');
    assert.strictEqual(badge.textContent, 'Left Pane');
    assert.strictEqual(badgeAttrs['data-i18n'], 'findScopeLeftPane');
    assert.strictEqual(barClasses.has('has-scope-badge'), true);
    assert.strictEqual(barClasses.has('is-preview-scope'), false);

    // Split-editor mode, secondary pane active: Right Pane
    scopeSandbox.activePane = 'secondary';
    scopeSandbox.syncFindScopeIndicator();
    assert.strictEqual(badgeClasses.has('hidden'), false);
    assert.strictEqual(badge.textContent, 'Right Pane');
    assert.strictEqual(badgeAttrs['data-i18n'], 'findScopeRightPane');

    // Split-preview mode (secondaryViewMode === 'preview'): hidden
    scopeSandbox.secondaryViewMode = 'preview';
    scopeSandbox.syncFindScopeIndicator();
    assert.strictEqual(badgeClasses.has('hidden'), true, 'hidden when secondary pane is preview');

    // Full preview mode: Preview
    scopeSandbox._preview = true;
    scopeSandbox.syncFindScopeIndicator();
    assert.strictEqual(badgeClasses.has('hidden'), false);
    assert.strictEqual(badge.textContent, 'Preview');
    assert.strictEqual(barClasses.has('is-preview-scope'), true);
    assert.strictEqual(barClasses.has('has-scope-badge'), true);
  }

  // 3h. Passive search refresh updates highlights and findCount without scrolling in editor and preview modes
  {
    const h = makeHarness({
      primaryText: 'alpha one alpha two alpha three',
      query: 'alpha',
    });
    let editorScrollCalls = 0;
    let previewScrollCalls = 0;
    const editorHighlights = [];
    h.editorEl.setSearchMatches = (ranges, activeIndex) => {
      editorHighlights.push({ count: ranges.length, activeIndex });
    };
    h.sandbox.scrollEditorMatchIntoView = () => { editorScrollCalls++; };
    h.sandbox.scrollPreviewMatchIntoView = () => { previewScrollCalls++; };

    // Passive editor refresh does not scroll
    h.sandbox.searchMatches({ passive: true });
    assert.strictEqual(h.findCount.textContent, '1/3', 'passive editor refresh updates findCount');
    assert.deepStrictEqual(editorHighlights[editorHighlights.length - 1], { count: 3, activeIndex: 0 }, 'passive editor refresh updates highlights');
    assert.strictEqual(editorScrollCalls, 0, 'passive editor refresh does not call scrollEditorMatchIntoView');

    // Explicit editor search still scrolls
    h.sandbox.searchMatches();
    assert.strictEqual(editorScrollCalls, 1, 'explicit editor search calls scrollEditorMatchIntoView');

    // Passive preview refresh highlights and updates findCount without scrolling
    const doc = createMockDocument();
    const previewRoot = doc.createElement('div');
    const p = doc.createElement('p');
    p.appendChild(doc.createTextNode('alpha first and alpha second'));
    previewRoot.appendChild(p);
    h.sandbox.previewPane = previewRoot;
    h.sandbox.isPreviewMode = true;
    h.sandbox.searchMatches({ passive: true });
    assert.strictEqual(h.sandbox.previewFindMatches.length, 2, 'passive preview refresh highlights preview matches');
    assert.strictEqual(h.findCount.textContent, '1/2', 'passive preview refresh updates findCount');
    assert.strictEqual(previewScrollCalls, 0, 'passive preview refresh does not scroll preview');
  }

  // 3i. Unified preview pane resolver supports secondaryPreviewPane in split side-preview mode
  {
    const previewHelpersCode = [
      'function getActivePreviewFindPane(',
      'function isPreviewFindActive(',
      'function clearPreviewFindHighlights(',
      'function scrollPreviewMatchIntoView(',
      'function syncFindScopeIndicator(',
    ].map((s) => extractFn(appJs, s)).join('\n\n');

    const doc = createMockDocument();
    const mainPreview = doc.createElement('div');
    const secPreview = doc.createElement('div');
    const secP = doc.createElement('p');
    secP.appendChild(doc.createTextNode('side preview needle and needle again'));
    secPreview.appendChild(secP);
    let secScrolledTo = null;
    secPreview.scrollTop = 0;
    secPreview.clientHeight = 200;
    secPreview.getBoundingClientRect = () => ({ top: 0, bottom: 200, height: 200 });
    secPreview.scrollTo = ({ top }) => { secScrolledTo = top; };

    const badge = {
      textContent: '',
      title: '',
      setAttribute() {},
      classList: createMockClassList(['hidden']),
    };
    const bar = {
      classList: createMockClassList(),
      getBoundingClientRect: () => ({ top: 0, bottom: 40, height: 40 }),
    };
    const badgeClasses = badge.classList._set;
    const barClasses = bar.classList._set;
    const sb = {
      window: { FindReplaceEngine: Engine, matchMedia: () => ({ matches: true }) },
      isPreviewMode: false,
      isSplitMode: true,
      secondaryViewMode: 'preview',
      activePane: 'secondary',
      previewPane: mainPreview,
      secondaryPreviewPane: secPreview,
      editorSecondary: {},
      findScopeBadge: badge,
      findReplaceBar: bar,
      previewFindMatches: [],
      hasPreviewFindHighlights: false,
      overlayInsets: () => ({ top: 0, bottom: 0 }),
      t: (k) => (k === 'findScopePreview' ? 'Preview' : k),
    };
    vm.createContext(sb);
    vm.runInContext(
      `${previewHelpersCode}\nObject.assign(this, { getActivePreviewFindPane, isPreviewFindActive, clearPreviewFindHighlights, scrollPreviewMatchIntoView, syncFindScopeIndicator });`,
      sb
    );

    assert.strictEqual(sb.getActivePreviewFindPane(), secPreview, 'resolves secondaryPreviewPane in split side-preview mode');
    assert.strictEqual(sb.isPreviewFindActive(), true, 'isPreviewFindActive is true when secondaryPreviewPane is active');
    sb.syncFindScopeIndicator();
    assert.strictEqual(badgeClasses.has('hidden'), false, 'shows scope badge for active side preview');
    assert.strictEqual(badge.textContent, 'Preview', 'shows Preview badge text for side preview');
    assert.strictEqual(barClasses.has('is-preview-scope'), true, 'sets is-preview-scope class for side preview');

    // Highlight, scroll, and clear highlights on secondaryPreviewPane
    const marks = Engine.highlightPreviewMatches(secPreview, 'needle', {});
    assert.strictEqual(marks.length, 2);
    sb.previewFindMatches = marks;
    sb.hasPreviewFindHighlights = true;
    marks[1].getBoundingClientRect = () => ({ top: 600, bottom: 624, height: 24 });
    sb.scrollPreviewMatchIntoView(marks[1]);
    assert.ok(typeof secScrolledTo === 'number' && secScrolledTo > 0, 'scrollPreviewMatchIntoView scrolls secondaryPreviewPane');

    sb.clearPreviewFindHighlights();
    assert.strictEqual(secPreview.querySelectorAll('mark.preview-find-match').length, 0, 'clearPreviewFindHighlights clears secondaryPreviewPane marks');

    // Switching focus back to primary pane disables preview find scope
    sb.activePane = 'primary';
    assert.strictEqual(sb.getActivePreviewFindPane(), null, 'returns null when primary editor is active in split side-preview mode');
    assert.strictEqual(sb.isPreviewFindActive(), false);
  }

  // 3j. Static contracts for passive refresh wiring on focus, input, tab switch, and side preview click
  {
    const selectTabSrc = extractFn(appJs, 'function selectTab(');
    const selectSecTabSrc = extractFn(appJs, 'function selectSecondaryTab(');
    const onEditorInputSrc = extractFn(appJs, 'function onEditorInput(');
    assert.ok(selectTabSrc.includes('searchMatches({ passive: true })'), 'selectTab runs passive search refresh');
    assert.ok(selectSecTabSrc.includes('searchMatches({ passive: true })'), 'selectSecondaryTab runs passive search refresh');
    assert.ok(onEditorInputSrc.includes('searchMatchesDebounced({ passive: true })'), 'onEditorInput schedules debounced passive search refresh');
  }

  // 3k. openFindBar(true/false) and toggleReplaceRow() in focused side preview, dual-editor split, and html-mode side preview
  {
    // Focused side preview: openFindBar(false) collapses replaceRow and stays in side preview scope
    const hFind = makeHarness({
      primaryText: 'alpha beta alpha',
      query: 'alpha',
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'preview',
    });
    hFind.replaceRow.classList.remove('hidden');
    hFind.btnToggleReplace.textContent = '▼';
    await hFind.sandbox.openFindBar(false);
    assert.strictEqual(hFind.sandbox.activePane, 'secondary', 'openFindBar(false) preserves focused side preview');
    assert.strictEqual(hFind.sandbox.isPreviewFindActive(), true);
    assert.strictEqual(hFind.replaceRow.classList.contains('hidden'), true, 'openFindBar(false) collapses replaceRow in focused side preview');
    assert.strictEqual(hFind.btnToggleReplace.textContent, '▶');
    assert.strictEqual(hFind.btnToggleReplace.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(hFind.sandbox.previewFindMatches.length, 2, 'openFindBar(false) still highlights side preview matches');

    // Focused side preview: openFindBar(true) switches to primary editor scope without closing split preview
    const hOpenRep = makeHarness({
      primaryText: 'alpha beta alpha',
      query: 'alpha',
      replace: 'gamma',
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'preview',
    });
    hOpenRep.sandbox.searchMatches({ passive: true });
    assert.strictEqual(hOpenRep.sandbox.previewFindMatches.length, 2);
    await hOpenRep.sandbox.openFindBar(true);
    assert.strictEqual(hOpenRep.sandbox.activePane, 'primary', 'openFindBar(true) switches focused side preview to primary');
    assert.strictEqual(hOpenRep.sandbox.isSplitMode, true, 'openFindBar(true) keeps split mode open');
    assert.strictEqual(hOpenRep.sandbox.secondaryViewMode, 'preview', 'openFindBar(true) keeps side preview open');
    assert.strictEqual(hOpenRep.sandbox.isPreviewFindActive(), false);
    assert.strictEqual(hOpenRep.replaceRow.classList.contains('hidden'), false, 'openFindBar(true) reveals replaceRow');
    assert.strictEqual(hOpenRep.btnToggleReplace.textContent, '▼');
    assert.strictEqual(hOpenRep.btnToggleReplace.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(hOpenRep.sandbox.findMatches.length, 2, 'openFindBar(true) populates primary editor findMatches');
    assert.strictEqual(hOpenRep.sandbox.previewFindMatches.length, 0, 'openFindBar(true) clears preview highlights');
    assert.ok(hOpenRep.getStats().paneFocusCalls >= 1, 'openFindBar(true) updates pane focus classes');

    // Focused side preview: toggleReplaceRow() exits side-preview scope into primary editor
    const hToggle = makeHarness({
      primaryText: 'alpha beta alpha',
      query: 'alpha',
      replace: 'delta',
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'preview',
    });
    hToggle.sandbox.searchMatches({ passive: true });
    assert.strictEqual(hToggle.sandbox.findMatches.length, 0);
    assert.strictEqual(hToggle.sandbox.previewFindMatches.length, 2);
    await hToggle.sandbox.toggleReplaceRow();
    assert.strictEqual(hToggle.sandbox.activePane, 'primary', 'toggleReplaceRow() shifts activePane to primary');
    assert.strictEqual(hToggle.sandbox.isSplitMode, true, 'toggleReplaceRow() keeps split mode open');
    assert.strictEqual(hToggle.sandbox.secondaryViewMode, 'preview', 'toggleReplaceRow() keeps side preview open');
    assert.strictEqual(hToggle.replaceRow.classList.contains('hidden'), false, 'toggleReplaceRow() reveals replaceRow');
    assert.strictEqual(hToggle.btnToggleReplace.textContent, '▼');
    assert.strictEqual(hToggle.btnToggleReplace.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(hToggle.sandbox.findMatches.length, 2, 'toggleReplaceRow() refreshes primary editor findMatches');
    assert.strictEqual(hToggle.inputFocusCalls[hToggle.inputFocusCalls.length - 1], 'replaceInput', 'toggleReplaceRow() focuses replaceInput');
    assert.ok(hToggle.getStats().paneFocusCalls >= 1, 'toggleReplaceRow() updates pane focus classes');

    // Dual-editor split mode stays scoped to secondary editor
    const hDual = makeHarness({
      primaryText: 'primary foo',
      secondaryText: 'secondary foo and foo',
      query: 'foo',
      replace: 'bar',
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'editor',
    });
    await hDual.sandbox.openFindBar(true);
    assert.strictEqual(hDual.sandbox.activePane, 'secondary', 'dual-editor split preserves secondary activePane');
    assert.strictEqual(hDual.sandbox.findMatches.length, 2);
    await hDual.sandbox.replaceOne();
    assert.strictEqual(hDual.editorSecondary.value, 'secondary bar and foo', 'replaceOne edits secondary editor in dual-editor split');
    assert.strictEqual(hDual.editorEl.value, 'primary foo', 'primary editor untouched in dual-editor split');
    await hDual.sandbox.replaceAll();
    assert.strictEqual(hDual.editorSecondary.value, 'secondary bar and bar', 'replaceAll edits secondary editor in dual-editor split');

    // Side preview in html-mode targets primary editor directly
    const hHtml = makeHarness({
      primaryText: 'html foo test',
      secondaryText: 'secondary untouched',
      query: 'foo',
      replace: 'bar',
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'preview',
    });
    hHtml.sandbox.secondaryPreviewPane.classList.add('html-mode');
    assert.strictEqual(hHtml.sandbox.isPreviewFindActive(), false, 'html-mode side preview is not preview-find active');
    await hHtml.sandbox.replaceAll();
    assert.strictEqual(hHtml.editorEl.value, 'html bar test', 'html-mode side preview replaces in primary editor');
    assert.strictEqual(hHtml.sandbox.isSplitMode, true, 'html-mode side preview keeps split mode open');
  }

  console.log('All Preview Find tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
