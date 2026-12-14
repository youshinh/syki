'use strict';

const assert = require('assert');
const ImageDraw = require('./image_draw.js');

// 1. Block arrow geometry returns 7 polygon vertices (shaft + triangular head)
{
  const pts = ImageDraw.computeBlockArrowPoints(10, 50, 110, 50, 4);
  assert.strictEqual(pts.length, 7, 'block arrow must have 7 vertices');
  // Tip must be at (110, 50)
  assert.ok(Math.abs(pts[3][0] - 110) < 1e-6 && Math.abs(pts[3][1] - 50) < 1e-6, 'tip at target endpoint');
  // Head width must be wider than shaft width
  const shaftHalf = Math.abs(pts[0][1] - 50);
  const headHalf = Math.abs(pts[2][1] - 50);
  assert.ok(headHalf > shaftHalf, 'arrowhead must be wider than shaft');
}

// 2. Default fill is 'transparent', serialize/parse roundtrip, empty shapes -> ''
{
  const rect = ImageDraw.normalizeShape({ type: 'rect', x: 10, y: 20, w: 40, h: 30, stroke: '#ef4444', strokeWidth: 4 });
  assert.strictEqual(rect.fill, 'transparent', 'default fill must be transparent');
  const json = ImageDraw.serializeDrawing({ width: 400, height: 300, shapes: [rect] });
  assert.ok(json.length > 0);
  const parsed = ImageDraw.parseDrawing(json);
  assert.strictEqual(parsed.shapes.length, 1);
  assert.strictEqual(parsed.shapes[0].fill, 'transparent');
  assert.strictEqual(ImageDraw.serializeDrawing({ width: 400, height: 300, shapes: [] }), '', 'empty shapes serializes to empty string');
}

// 3. Hit testing for all 6 shape types
{
  const rect = ImageDraw.normalizeShape({ type: 'rect', x: 10, y: 10, w: 50, h: 40, strokeWidth: 4 });
  assert.strictEqual(ImageDraw.hitTestShape(rect, 10, 25, 6), true, 'rect border hit');
  assert.strictEqual(ImageDraw.hitTestShape(rect, 35, 30, 6), false, 'transparent rect interior not hit');
  const filledRect = ImageDraw.normalizeShape({ type: 'rect', x: 10, y: 10, w: 50, h: 40, fill: '#3b82f6', strokeWidth: 4 });
  assert.strictEqual(ImageDraw.hitTestShape(filledRect, 35, 30, 6), true, 'filled rect interior hit');

  const ellipse = ImageDraw.normalizeShape({ type: 'ellipse', x: 0, y: 0, w: 100, h: 60, strokeWidth: 4 });
  assert.strictEqual(ImageDraw.hitTestShape(ellipse, 100, 30, 6), true, 'ellipse border hit');
  assert.strictEqual(ImageDraw.hitTestShape(ellipse, 50, 30, 6), false, 'transparent ellipse center not hit');

  const line = ImageDraw.normalizeShape({ type: 'line', x1: 0, y1: 0, x2: 100, y2: 0, strokeWidth: 4 });
  assert.strictEqual(ImageDraw.hitTestShape(line, 50, 3, 6), true, 'line hit');
  assert.strictEqual(ImageDraw.hitTestShape(line, 50, 30, 6), false, 'line miss');

  const arrow = ImageDraw.normalizeShape({ type: 'arrow', x1: 0, y1: 50, x2: 100, y2: 50, strokeWidth: 4 });
  assert.strictEqual(ImageDraw.hitTestShape(arrow, 50, 50, 6), true, 'block arrow shaft hit');

  const pen = ImageDraw.normalizeShape({ type: 'pen', points: [[0, 0], [50, 0], [100, 20]], strokeWidth: 4 });
  assert.strictEqual(ImageDraw.hitTestShape(pen, 25, 2, 6), true, 'pen hit');

  const text = ImageDraw.normalizeShape({ type: 'text', x: 20, y: 30, text: 'Hello', fontSize: 18 });
  assert.strictEqual(ImageDraw.hitTestShape(text, 30, 38, 6), true, 'text hit');
}

// 4. Move and resize (corner & endpoint)
{
  const rect = ImageDraw.normalizeShape({ type: 'rect', x: 10, y: 10, w: 40, h: 20 });
  const moved = ImageDraw.moveShape(rect, 5, -5);
  assert.strictEqual(moved.x, 15);
  assert.strictEqual(moved.y, 5);
  const resized = ImageDraw.resizeShape(moved, 'se', 80, 50);
  assert.strictEqual(resized.w, 65);
  assert.strictEqual(resized.h, 45);

  const arrow = ImageDraw.normalizeShape({ type: 'arrow', x1: 10, y1: 10, x2: 50, y2: 50 });
  const endMoved = ImageDraw.resizeShape(arrow, 'end', 90, 60);
  assert.strictEqual(endMoved.x2, 90);
  assert.strictEqual(endMoved.y2, 60);
}

// 5. Undo / Redo history
{
  const h = ImageDraw.createHistory([]);
  assert.strictEqual(h.canUndo(), false);
  const s1 = ImageDraw.normalizeShape({ type: 'line', x1: 0, y1: 0, x2: 10, y2: 10 });
  h.push([s1]);
  assert.strictEqual(h.canUndo(), true);
  assert.strictEqual(h.undo().length, 0);
  assert.strictEqual(h.canRedo(), true);
  assert.strictEqual(h.redo().length, 1);
}

// 6. Modifier-key geometry constraints (Shift 15-deg snap, square/circle, Ctrl center)
{
  const p45 = ImageDraw.constrainLinePoint(0, 0, 100, 95, true);
  assert.ok(Math.abs(p45.x - p45.y) < 1e-6, 'Shift snaps near-45deg line to exact 45deg');

  const sq = ImageDraw.computeBoxFromDrag(10, 20, 60, 40, { square: true, fromCenter: false });
  assert.strictEqual(sq.w, 50);
  assert.strictEqual(sq.h, 50);

  const centeredSq = ImageDraw.computeBoxFromDrag(100, 100, 130, 110, { square: true, fromCenter: true });
  assert.deepStrictEqual(centeredSq, { x: 70, y: 70, w: 60, h: 60 });

  const centeredLine = ImageDraw.computeLineFromDrag(100, 100, 150, 102, { snapAngle: true, fromCenter: true });
  assert.ok(Math.abs(centeredLine.y1 - 100) < 1e-6 && Math.abs(centeredLine.y2 - 100) < 1e-6, 'Shift+Ctrl centers horizontal snapped line');
  assert.ok(Math.abs((centeredLine.x1 + centeredLine.x2) / 2 - 100) < 1e-6, 'line is centered on startX');
}

// 7. Pure focus-eligibility helper (shouldHandleEditKeyDown)
{
  function mkEl(opts) {
    const classes = new Set((opts && opts.classes) || []);
    const el = {
      id: (opts && opts.id) || '',
      parentNode: null,
      children: [],
      classList: {
        contains: (c) => classes.has(c)
      },
      contains: function (node) {
        let cur = node;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      closest: function (sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        let cur = el;
        while (cur) {
          if (cls && cur.classList.contains(cls)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      appendChild: function (child) {
        child.parentNode = el;
        el.children.push(child);
        return child;
      }
    };
    return el;
  }

  const wrap = mkEl({ classes: ['img-draw-wrap'] });
  const toolbarBtn = mkEl({ classes: ['img-draw-btn'] });
  const textEditor = mkEl({ classes: ['img-draw-text-editor'] });
  wrap.appendChild(toolbarBtn);
  wrap.appendChild(textEditor);

  const editor = mkEl({ id: 'editor' });
  const findInput = mkEl({ id: 'findInput' });
  const replaceInput = mkEl({ id: 'replaceInput' });
  const quickPickInput = mkEl({ id: 'quickPickInput' });
  const otherWrap = mkEl({ classes: ['img-draw-wrap'] });

  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(wrap, wrap), true, 'wrap itself is eligible');
  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(wrap, toolbarBtn), true, 'toolbar button inside wrap is eligible');
  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(wrap, textEditor), false, 'text editor inside wrap must yield');
  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(wrap, editor), false, '#editor must yield');
  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(wrap, findInput), false, 'findInput must yield');
  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(wrap, replaceInput), false, 'replaceInput must yield');
  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(wrap, quickPickInput), false, 'quickPickInput must yield');
  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(wrap, otherWrap), false, 'other image wrapper must yield');
  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(wrap, null), false, 'null activeElement must yield');
  assert.strictEqual(ImageDraw.shouldHandleEditKeyDown(null, wrap), false, 'null wrap must yield');
}

// 8. Focus scoping, pointerdown focus restore, and single active overlay enforcement
{
  const prevDocument = global.document;
  try {
    const captureKeyDownListeners = [];

    function createMockNode(tag, doc) {
      const attrs = Object.create(null);
      const classes = new Set();
      const listeners = Object.create(null);
      const node = {
        tagName: String(tag).toUpperCase(),
        parentNode: null,
        children: [],
        dataset: Object.create(null),
        style: Object.create(null),
        isConnected: true,
        complete: true,
        naturalWidth: 400,
        naturalHeight: 300,
        clientWidth: 400,
        clientHeight: 300,
        value: '',
        disabled: false,
        get firstChild() { return node.children[0] || null; },
        get className() { return Array.from(classes).join(' '); },
        set className(v) {
          classes.clear();
          String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
        },
        classList: {
          add: (...cs) => cs.forEach(c => classes.add(c)),
          remove: (...cs) => cs.forEach(c => classes.delete(c)),
          toggle: (c, force) => {
            if (force === undefined) {
              if (classes.has(c)) { classes.delete(c); return false; }
              classes.add(c); return true;
            }
            if (force) classes.add(c); else classes.delete(c);
            return !!force;
          },
          contains: (c) => classes.has(c)
        },
        setAttribute: (k, v) => {
          attrs[k] = String(v);
          if (k === 'class') node.className = v;
        },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        removeAttribute: (k) => { delete attrs[k]; },
        appendChild: (child) => {
          if (child.parentNode) child.parentNode.removeChild(child);
          child.parentNode = node;
          node.children.push(child);
          return child;
        },
        insertBefore: (child, ref) => {
          if (child.parentNode) child.parentNode.removeChild(child);
          child.parentNode = node;
          const idx = node.children.indexOf(ref);
          if (idx === -1) node.children.push(child);
          else node.children.splice(idx, 0, child);
          return child;
        },
        removeChild: (child) => {
          const idx = node.children.indexOf(child);
          if (idx !== -1) {
            node.children.splice(idx, 1);
            child.parentNode = null;
          }
          return child;
        },
        remove: () => {
          if (node.parentNode) node.parentNode.removeChild(node);
        },
        contains: (other) => {
          let cur = other;
          while (cur) {
            if (cur === node) return true;
            cur = cur.parentNode;
          }
          return false;
        },
        closest: (sel) => {
          const cls = sel.startsWith('.') ? sel.slice(1) : null;
          let cur = node;
          while (cur) {
            if (cls && cur.classList.contains(cls)) return cur;
            cur = cur.parentNode;
          }
          return null;
        },
        querySelectorAll: (sel) => {
          const out = [];
          const wantTag = sel.toUpperCase();
          (function walk(cur) {
            for (const ch of cur.children) {
              if (ch.tagName === wantTag) out.push(ch);
              walk(ch);
            }
          })(node);
          return out;
        },
        addEventListener: (type, fn) => {
          (listeners[type] = listeners[type] || []).push(fn);
        },
        removeEventListener: (type, fn) => {
          if (!listeners[type]) return;
          listeners[type] = listeners[type].filter(f => f !== fn);
        },
        dispatch: (type, evt) => {
          for (const fn of (listeners[type] || []).slice()) fn(evt || {});
        },
        focus: () => {
          doc.activeElement = node;
        },
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
        setPointerCapture: () => {},
        releasePointerCapture: () => {}
      };
      return node;
    }

    const mockDoc = {
      activeElement: null,
      head: null,
      getElementById: () => null,
      createElement: (tag) => createMockNode(tag, mockDoc),
      createElementNS: (_ns, tag) => createMockNode(tag, mockDoc),
      addEventListener: (type, fn, capture) => {
        if (type === 'keydown' && capture) captureKeyDownListeners.push(fn);
      },
      removeEventListener: (type, fn, capture) => {
        if (type === 'keydown' && capture) {
          const idx = captureKeyDownListeners.indexOf(fn);
          if (idx !== -1) captureKeyDownListeners.splice(idx, 1);
        }
      },
      dispatchKeyDown: (opts) => {
        const evt = Object.assign({
          key: '',
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; }
        }, opts);
        for (const fn of captureKeyDownListeners.slice()) fn(evt);
        return evt;
      }
    };
    mockDoc.head = createMockNode('head', mockDoc);
    global.document = mockDoc;

    const root = createMockNode('div', mockDoc);
    const img1 = createMockNode('img', mockDoc);
    img1.dataset.localImagePath = 'img1.png';
    const img2 = createMockNode('img', mockDoc);
    img2.dataset.localImagePath = 'img2.png';
    root.appendChild(img1);
    root.appendChild(img2);

    const savedCalls = [];
    ImageDraw.enhancePreviewImages(root, {
      saveImageDrawing: (path, json) => {
        savedCalls.push({ path, json });
        return Promise.resolve(true);
      }
    });

    const wrap1 = root.children[0];
    const wrap2 = root.children[1];
    assert.strictEqual(wrap1.getAttribute('tabindex'), '-1', 'wrap1 must have tabindex="-1"');
    assert.strictEqual(wrap2.getAttribute('tabindex'), '-1', 'wrap2 must have tabindex="-1"');

    const stage1 = wrap1.children[0];
    const svg1 = stage1.children[1];
    const btnDraw1 = stage1.children[2].children[0];

    const stage2 = wrap2.children[0];
    const btnDraw2 = stage2.children[2].children[0];

    // Enter edit mode on image 1 -> focuses wrap1, adds 1 capture listener
    btnDraw1.dispatch('click');
    assert.strictEqual(wrap1.classList.contains('is-editing'), true, 'wrap1 enters edit mode');
    assert.strictEqual(mockDoc.activeElement, wrap1, 'enterEditMode focuses wrap1');
    assert.strictEqual(captureKeyDownListeners.length, 1, 'exactly 1 capture keydown listener active');

    // Draw a rectangle on svg1 so a shape is selected
    svg1.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 20, clientY: 20, preventDefault() {} });
    svg1.dispatch('pointermove', { pointerId: 1, clientX: 120, clientY: 90 });
    svg1.dispatch('pointerup', { pointerId: 1 });

    // Move focus to external inputs -> overlay must yield every shortcut
    for (const externalId of ['editor', 'findInput', 'replaceInput', 'quickPickInput']) {
      const ext = createMockNode(externalId === 'editor' ? 'textarea' : 'input', mockDoc);
      ext.id = externalId;
      ext.focus();
      for (const keyEvt of [
        { key: 'Backspace' },
        { key: 'Delete' },
        { key: 'Escape' },
        { key: 'ArrowRight' },
        { key: 'z', ctrlKey: true },
        { key: 'c', ctrlKey: true }
      ]) {
        const ev = mockDoc.dispatchKeyDown(keyEvt);
        assert.strictEqual(ev.defaultPrevented, false, externalId + ' must not have ' + keyEvt.key + ' prevented');
        assert.strictEqual(ev.propagationStopped, false, externalId + ' must not have ' + keyEvt.key + ' stopped');
      }
      assert.strictEqual(wrap1.classList.contains('is-editing'), true, 'overlay stays open when ' + externalId + ' handles Escape');
    }

    // Clicking back on svg1 restores focus to wrap1 and re-enables shortcuts
    svg1.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 50, clientY: 50, preventDefault() {} });
    svg1.dispatch('pointerup', { pointerId: 2 });
    assert.strictEqual(mockDoc.activeElement, wrap1, 'svg pointerdown restores focus to wrap1');
    const escHandled = mockDoc.dispatchKeyDown({ key: 'Escape' });
    assert.strictEqual(escHandled.defaultPrevented, true, 'Escape is handled once focus returns to wrap1');
    assert.strictEqual(wrap1.classList.contains('tool-select'), true, 'Escape switches tool to select');

    // Opening draw mode on image 2 closes & saves image 1, leaving 1 capture listener
    const savesBeforeSwitch = savedCalls.length;
    btnDraw2.dispatch('click');
    assert.strictEqual(wrap1.classList.contains('is-editing'), false, 'wrap1 exits edit mode when wrap2 opens');
    assert.strictEqual(wrap2.classList.contains('is-editing'), true, 'wrap2 enters edit mode');
    assert.strictEqual(mockDoc.activeElement, wrap2, 'enterEditMode focuses wrap2');
    assert.strictEqual(captureKeyDownListeners.length, 1, 'at most 1 capture keydown listener active across overlays');
    assert.ok(savedCalls.length > savesBeforeSwitch && savedCalls[savedCalls.length - 1].path === 'img1.png', 'wrap1 saves immediately on auto-exit');

    // Disconnecting active wrap cleans up listener and session on keydown
    wrap2.isConnected = false;
    mockDoc.dispatchKeyDown({ key: 'Escape' });
    assert.strictEqual(captureKeyDownListeners.length, 0, 'disconnected wrap removes its capture listener');
    assert.strictEqual(wrap2.classList.contains('is-editing'), false, 'disconnected wrap exits edit mode');
  } finally {
    global.document = prevDocument;
  }
}


// 7. Persistable local image path gating (matches assets_store.rs is_allowed_draw_image_ext)
{
  const ok = [
    'C:\\notes\\assets\\diagram.png',
    '/Users/me/Application Support/diagram.PNG',
    'assets/photo.jpg',
    'assets/photo.JPEG',
    'assets/anim.gif',
    'assets/pic.webp',
    'assets/vec.svg',
    'assets/raw.bmp',
    'assets/fav.ico'
  ];
  for (const p of ok) {
    assert.strictEqual(ImageDraw.isPersistableLocalImagePath(p), true, `expected persistable: ${p}`);
  }
  const bad = [
    '',
    '   ',
    null,
    undefined,
    'http://example.com/diagram.png',
    'https://example.com/diagram.png',
    'data:image/png;base64,AAAA',
    'C:\\notes\\assets\\photo.avif',
    'C:\\notes\\assets\\photo.tiff',
    'C:\\notes\\assets\\evil.exe',
    'C:\\notes\\assets\\noext',
    'C:\\notes\\assets\\.hidden'
  ];
  for (const p of bad) {
    assert.strictEqual(ImageDraw.isPersistableLocalImagePath(p), false, `expected non-persistable: ${p}`);
  }
}

// Minimal DOM harness for behavioral tests of enhancePreviewImages, retry UI, flushActiveDrawings, and copyCompositePng
function createFakeDom() {
  const docListeners = {};
  class FakeEl {
    constructor(tag, ns) {
      this.tagName = String(tag).toUpperCase();
      this.namespaceURI = ns || null;
      this.parentNode = null;
      this.childNodes = [];
      this.attributes = {};
      this.dataset = {};
      this.style = {};
      this.listeners = {};
      this.disabled = false;
      this.hidden = false;
      this.title = '';
      this.value = '';
      this.type = '';
      this.placeholder = '';
      this._textContent = '';
      this._innerHTML = '';
      this._classes = new Set();
      this.isConnected = true;
      this.naturalWidth = 400;
      this.naturalHeight = 300;
      this.clientWidth = 400;
      this.clientHeight = 300;
      this.complete = true;
      this.classList = {
        add: (...cs) => cs.forEach(c => this._classes.add(c)),
        remove: (...cs) => cs.forEach(c => this._classes.delete(c)),
        contains: (c) => this._classes.has(c),
        toggle: (c, force) => {
          const want = force === undefined ? !this._classes.has(c) : !!force;
          if (want) this._classes.add(c);
          else this._classes.delete(c);
          return want;
        }
      };
    }
    get firstChild() { return this.childNodes[0] || null; }
    get className() { return Array.from(this._classes).join(' '); }
    set className(v) {
      this._classes.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach(c => this._classes.add(c));
    }
    get textContent() { return this._textContent; }
    set textContent(v) { this._textContent = String(v); }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) { this._innerHTML = String(v); }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'class') this.className = v;
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    }
    removeAttribute(k) { delete this.attributes[k]; }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (matchesSimpleSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }
    dispatchEvent(type, evt) {
      const list = this.listeners[type] || [];
      const event = Object.assign({
        target: this,
        button: 0,
        pointerId: 1,
        clientX: 0,
        clientY: 0,
        preventDefault() {},
        stopPropagation() {}
      }, evt);
      for (const fn of list.slice()) fn(event);
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent('click');
    }
    focus() { fakeDoc.activeElement = this; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 300 }; }
    setPointerCapture() {}
    releasePointerCapture() {}
    getContext() {
      return {
        drawImage() {},
        save() {},
        restore() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        closePath() {},
        stroke() {},
        fill() {},
        strokeRect() {},
        fillRect() {},
        ellipse() {},
        fillText() {}
      };
    }
  }

  function matchesSimpleSelector(el, sel) {
    if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
    return el.tagName === sel.toUpperCase();
  }

  const head = new FakeEl('head');
  const fakeDoc = {
    head,
    activeElement: null,
    getElementById(id) {
      return head.childNodes.find(c => c.id === id) || null;
    },
    createElement(tag) { return new FakeEl(tag); },
    createElementNS(ns, tag) { return new FakeEl(tag, ns); },
    addEventListener(type, fn) {
      if (!docListeners[type]) docListeners[type] = [];
      docListeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!docListeners[type]) return;
      docListeners[type] = docListeners[type].filter(f => f !== fn);
    }
  };
  return { document: fakeDoc, FakeEl };
}

const LABELS = {
  imgDrawOpen: 'Draw',
  imgDrawLocalOnly: 'Draw requires a local image',
  imgDrawCopy: 'Copy image',
  imgDrawCopied: 'Copied image to clipboard',
  imgDrawCopyFailed: 'Failed to copy image',
  imgDrawCopyCrossOrigin: 'Cannot copy cross-origin web image',
  imgDrawSaveFailed: 'Save failed',
  imgDrawRetry: 'Retry',
  imgDrawDone: 'Done',
  imgDrawSelect: 'Select',
  imgDrawRect: 'Rectangle',
  imgDrawEllipse: 'Ellipse',
  imgDrawLine: 'Line',
  imgDrawArrow: 'Arrow',
  imgDrawPen: 'Pen',
  imgDrawText: 'Text',
  imgDrawStroke: 'Stroke color',
  imgDrawFill: 'Fill color',
  imgDrawTransparent: 'Transparent',
  imgDrawWidth: 'Stroke width',
  imgDrawUndo: 'Undo (Ctrl+Z)',
  imgDrawRedo: 'Redo (Ctrl+Y)',
  imgDrawDelete: 'Delete',
  imgDrawTextPlaceholder: 'Type text...'
};
const t = (k) => LABELS[k] || k;

async function runDomTests() {
  const prevDoc = global.document;
  const { document: fakeDoc, FakeEl } = createFakeDom();
  global.document = fakeDoc;

  try {
    // 8. Non-persistable images (web, data:, unsupported ext) disable Draw with tooltip, keep Copy active
    {
      const root = new FakeEl('div');
      const webImg = new FakeEl('img');
      webImg.src = 'https://example.com/diagram.png';
      const dataImg = new FakeEl('img');
      dataImg.src = 'data:image/png;base64,AAAA';
      const avifImg = new FakeEl('img');
      avifImg.dataset.localImagePath = 'C:\\notes\\assets\\photo.avif';
      root.appendChild(webImg);
      root.appendChild(dataImg);
      root.appendChild(avifImg);

      let loadCalled = 0;
      ImageDraw.enhancePreviewImages(root, {
        t,
        loadImageDrawing: () => { loadCalled++; return Promise.resolve(null); },
        saveImageDrawing: () => Promise.resolve(true)
      });

      assert.strictEqual(loadCalled, 0, 'loadImageDrawing must not run for non-persistable images');
      const wraps = root.querySelectorAll('.img-draw-wrap');
      assert.strictEqual(wraps.length, 3);
      for (const wrap of wraps) {
        const hover = wrap.querySelector('.img-draw-hover');
        const btns = hover.querySelectorAll('button');
        assert.strictEqual(btns.length, 2, 'hover bar must contain disabled Draw + Copy');
        const [btnDraw, btnCopy] = btns;
        assert.strictEqual(btnDraw.disabled, true, 'Draw button must be disabled for non-persistable image');
        assert.strictEqual(btnDraw.title, 'Draw requires a local image');
        assert.strictEqual(btnDraw.getAttribute('aria-label'), 'Draw requires a local image');
        const tip = hover.querySelector('.img-draw-local-tooltip');
        assert.ok(tip && tip.textContent === 'Draw requires a local image', 'visual tooltip must explain local requirement');
        assert.strictEqual(btnCopy.disabled, false, 'Copy button must remain enabled');
        // Attempting click does not enter edit mode
        btnDraw.dispatchEvent('click');
        assert.strictEqual(wrap.classList.contains('is-editing'), false);
        assert.strictEqual(wrap.querySelector('.img-draw-bar'), null);
      }
    }

    // 9. Save failure shows inline error + Retry without clearing shapes; Retry succeeds and clears error
    {
      const root = new FakeEl('div');
      const localImg = new FakeEl('img');
      localImg.dataset.localImagePath = 'C:\\notes\\a\\assets\\diagram.png';
      localImg.dataset.noteDir = 'C:\\notes\\a';
      root.appendChild(localImg);

      let shouldFail = 'reject';
      const saveCalls = [];
      ImageDraw.enhancePreviewImages(root, {
        t,
        noteDir: 'C:\\notes\\a',
        loadImageDrawing: () => Promise.resolve(null),
        saveImageDrawing: (p, json, noteDir) => {
          saveCalls.push({ p, json, noteDir });
          if (shouldFail === 'reject') return Promise.reject(new Error('drawing JSON exceeds size limit'));
          if (shouldFail === 'false') return Promise.resolve(false);
          return Promise.resolve(true);
        }
      });

      const wrap = root.querySelector('.img-draw-wrap');
      const btnDraw = wrap.querySelector('.img-draw-hover').querySelectorAll('button')[0];
      assert.strictEqual(btnDraw.disabled, false, 'local PNG must allow drawing');
      btnDraw.click();
      assert.strictEqual(wrap.classList.contains('is-editing'), true);

      // Draw a rectangle on the SVG
      const svg = wrap.querySelector('.img-draw-svg');
      svg.dispatchEvent('pointerdown', { clientX: 20, clientY: 20, button: 0 });
      svg.dispatchEvent('pointermove', { clientX: 120, clientY: 90 });
      svg.dispatchEvent('pointerup', { clientX: 120, clientY: 90 });

      // Flush immediately to trigger the failing save
      await ImageDraw.flushActiveDrawings(root);
      assert.strictEqual(saveCalls.length, 1);
      assert.strictEqual(saveCalls[0].noteDir, 'C:\\notes\\a');

      const errorEl = wrap.querySelector('.img-draw-error');
      const retryBtn = wrap.querySelector('.img-draw-retry-btn');
      assert.ok(errorEl && errorEl.hidden === false, 'inline error strip must be visible on rejected save');
      assert.strictEqual(wrap.querySelector('.img-draw-error-text').textContent, 'Save failed');
      assert.strictEqual(wrap.querySelector('.img-draw-error-reason').textContent, 'drawing JSON exceeds size limit');
      assert.strictEqual(retryBtn.textContent, 'Retry');
      assert.ok(svg.querySelectorAll('rect').length >= 1, 'shapes must remain in memory on save failure');

      // Also verify resolving to false keeps error visible
      shouldFail = 'false';
      retryBtn.click();
      await new Promise(r => setTimeout(r, 0));
      assert.strictEqual(saveCalls.length, 2);
      assert.strictEqual(errorEl.hidden, false, 'inline error strip must stay visible when save resolves false');

      // Recover backend and click Retry -> saves and clears error
      shouldFail = null;
      retryBtn.click();
      await new Promise(r => setTimeout(r, 0));
      assert.strictEqual(saveCalls.length, 3);
      assert.strictEqual(errorEl.hidden, true, 'inline error strip must hide after successful retry');
      assert.ok(saveCalls[2].json.includes('"type":"rect"'), 'retried payload must still include drawn rect');
    }

    // 10. flushActiveDrawings commits open .img-draw-text-editor and cancels pending timer with originating noteDir
    {
      const root = new FakeEl('div');
      const localImg = new FakeEl('img');
      localImg.dataset.localImagePath = 'assets/callout.png';
      localImg.dataset.noteDir = 'C:\\notes\\origin_note';
      root.appendChild(localImg);

      const saveCalls = [];
      ImageDraw.enhancePreviewImages(root, {
        t,
        noteDir: 'C:\\notes\\origin_note',
        loadImageDrawing: () => Promise.resolve(null),
        saveImageDrawing: (p, json, noteDir) => {
          saveCalls.push({ p, json, noteDir });
          return Promise.resolve(true);
        }
      });

      const wrap = root.querySelector('.img-draw-wrap');
      wrap.querySelector('.img-draw-hover').querySelectorAll('button')[0].click();

      // Switch to text tool (index 6 in tool group)
      const toolBtns = wrap.querySelector('.img-draw-bar').querySelector('.img-draw-group').querySelectorAll('button');
      toolBtns[6].click();

      // Open text editor without blurring
      const svg = wrap.querySelector('.img-draw-svg');
      svg.dispatchEvent('pointerdown', { clientX: 50, clientY: 60, button: 0 });
      const ta = wrap.querySelector('.img-draw-text-editor');
      assert.ok(ta, 'text editor must be open');
      ta.value = 'WAL bottleneck';

      // Flush synchronously (simulating note switch or preview re-render before blur)
      const flushPromise = ImageDraw.flushActiveDrawings(root);
      assert.strictEqual(wrap.querySelector('.img-draw-text-editor'), null, 'text editor must be committed and removed');
      assert.strictEqual(saveCalls.length, 1, 'saveImageDrawing must be called immediately on flush');
      assert.strictEqual(saveCalls[0].p, 'assets/callout.png');
      assert.strictEqual(saveCalls[0].noteDir, 'C:\\notes\\origin_note');
      assert.ok(saveCalls[0].json.includes('WAL bottleneck'), 'committed text must be serialized in flushed save');
      await flushPromise;
    }

    // 11. copyCompositePng detects SecurityError and displays cross-origin toast
    {
      const root = new FakeEl('div');
      const webImg = new FakeEl('img');
      webImg.src = 'https://remote.example/diagram.png';
      root.appendChild(webImg);

      const toasts = [];
      let copyError = Object.assign(new Error('Tainted canvases may not be exported.'), { name: 'SecurityError' });
      ImageDraw.enhancePreviewImages(root, {
        t,
        copyCanvasToClipboard: () => Promise.reject(copyError),
        showToast: (msg) => toasts.push(msg)
      });

      const btnCopy = root.querySelector('.img-draw-hover').querySelectorAll('button')[1];
      btnCopy.click();
      await new Promise(r => setTimeout(r, 0));
      assert.strictEqual(toasts[0], 'Cannot copy cross-origin web image', 'SecurityError must show specific cross-origin toast');

      copyError = new Error('Clipboard unavailable');
      btnCopy.click();
      await new Promise(r => setTimeout(r, 0));
      assert.strictEqual(toasts[1], 'Failed to copy image', 'generic errors keep generic copy-failed toast');
    }

    console.log('PASS: image_draw_test.js');
  } finally {
    global.document = prevDoc;
  }
}

runDomTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
