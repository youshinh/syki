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
        removeAttribute: (k) => { delete attrs[k]; },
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

    // Enter edit mode on image 1 -> focuses active tool button in .img-draw-bar, adds 1 capture listener
    btnDraw1.dispatch('click');
    assert.strictEqual(wrap1.classList.contains('is-editing'), true, 'wrap1 enters edit mode');
    assert.strictEqual(wrap1.contains(mockDoc.activeElement), true, 'enterEditMode keeps focus inside wrap1');
    assert.strictEqual(mockDoc.activeElement.classList.contains('img-draw-btn'), true, 'enterEditMode focuses active tool button');
    assert.strictEqual(mockDoc.activeElement.classList.contains('active'), true, 'focused tool button is active');
    assert.strictEqual(svg1.getAttribute('tabindex'), '0', 'enterEditMode sets tabindex="0" on svg1');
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

    // Clicking back on svg1 restores focus to svg1 (inside wrap1) and re-enables shortcuts
    svg1.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 50, clientY: 50, preventDefault() {} });
    svg1.dispatch('pointerup', { pointerId: 2 });
    assert.strictEqual(mockDoc.activeElement, svg1, 'svg pointerdown restores focus to svg1');
    const escHandled = mockDoc.dispatchKeyDown({ key: 'Escape' });
    assert.strictEqual(escHandled.defaultPrevented, true, 'Escape is handled once focus returns to svg1');
    assert.strictEqual(wrap1.classList.contains('tool-select'), true, 'Escape switches tool to select');

    // Opening draw mode on image 2 closes & saves image 1, leaving 1 capture listener
    const savesBeforeSwitch = savedCalls.length;
    btnDraw2.dispatch('click');
    assert.strictEqual(wrap1.classList.contains('is-editing'), false, 'wrap1 exits edit mode when wrap2 opens');
    assert.strictEqual(svg1.getAttribute('tabindex'), null, 'exitEditMode removes tabindex from svg1');
    assert.strictEqual(wrap2.classList.contains('is-editing'), true, 'wrap2 enters edit mode');
    assert.strictEqual(wrap2.contains(mockDoc.activeElement), true, 'enterEditMode focuses inside wrap2');
    assert.strictEqual(mockDoc.activeElement.classList.contains('img-draw-btn'), true, 'enterEditMode focuses active tool button in wrap2');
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
    },
    dispatchEvent(type, evt) {
      const list = (docListeners[type] || []).slice();
      const e = Object.assign({
        preventDefault() {},
        stopPropagation() {}
      }, evt || {});
      for (const fn of list) fn(e);
      return e;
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
  imgDrawLoadFailed: 'Load failed',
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

    // 12. Rejected loadImageDrawing surfaces toast & inline error and blocks saves on draw/flush/exit
    {
      const root = new FakeEl('div');
      const localImg = new FakeEl('img');
      localImg.dataset.localImagePath = 'C:\\notes\\a\\assets\\failed_load.png';
      localImg.dataset.noteDir = 'C:\\notes\\a';
      root.appendChild(localImg);

      const toasts = [];
      const saveCalls = [];
      ImageDraw.enhancePreviewImages(root, {
        t,
        noteDir: 'C:\\notes\\a',
        loadImageDrawing: () => Promise.reject(new Error('permission denied')),
        saveImageDrawing: (p, json, noteDir) => {
          saveCalls.push({ p, json, noteDir });
          return Promise.resolve(true);
        },
        showToast: (msg) => toasts.push(msg)
      });

      await new Promise(r => setTimeout(r, 0));
      assert.strictEqual(toasts.length, 1, 'rejected load must notify via toast');
      assert.strictEqual(toasts[0], 'Load failed: permission denied');

      const wrap = root.querySelector('.img-draw-wrap');
      const btnDraw = wrap.querySelector('.img-draw-hover').querySelectorAll('button')[0];
      btnDraw.click();
      assert.strictEqual(wrap.classList.contains('is-editing'), true);

      const errorEl = wrap.querySelector('.img-draw-error');
      assert.ok(errorEl && errorEl.hidden === false, 'inline error strip must be visible on rejected load');
      assert.strictEqual(wrap.querySelector('.img-draw-error-text').textContent, 'Load failed');
      assert.strictEqual(wrap.querySelector('.img-draw-error-reason').textContent, 'permission denied');

      // Draw a stroke, flush, and exit edit mode -> saveImageDrawing must remain blocked
      const svg = wrap.querySelector('.img-draw-svg');
      svg.dispatchEvent('pointerdown', { clientX: 10, clientY: 10, button: 0 });
      svg.dispatchEvent('pointermove', { clientX: 80, clientY: 60 });
      svg.dispatchEvent('pointerup', { clientX: 80, clientY: 60 });

      await ImageDraw.flushActiveDrawings(root);
      const actBtns = wrap.querySelector('.img-draw-bar').querySelectorAll('.img-draw-group')[5].querySelectorAll('button');
      const btnDone = actBtns[actBtns.length - 1];
      btnDone.click();
      assert.strictEqual(wrap.classList.contains('is-editing'), false);
      assert.strictEqual(saveCalls.length, 0, 'saveImageDrawing must never be called while loadStatus is failed');
    }

    // 13. Delayed load with concurrent strokes defers save, merges loaded shapes ahead of local strokes, preserves undo, and saves merged result
    {
      const root = new FakeEl('div');
      const localImg = new FakeEl('img');
      localImg.dataset.localImagePath = 'C:\\notes\\a\\assets\\delayed_load.png';
      localImg.dataset.noteDir = 'C:\\notes\\a';
      root.appendChild(localImg);

      let resolveLoad;
      const saveCalls = [];
      ImageDraw.enhancePreviewImages(root, {
        t,
        noteDir: 'C:\\notes\\a',
        loadImageDrawing: () => new Promise(res => { resolveLoad = res; }),
        saveImageDrawing: (p, json, noteDir) => {
          saveCalls.push({ p, json, noteDir });
          return Promise.resolve(true);
        }
      });

      const wrap = root.querySelector('.img-draw-wrap');
      const btnDraw = wrap.querySelector('.img-draw-hover').querySelectorAll('button')[0];
      btnDraw.click();

      // Draw a local rectangle while loadImageDrawing is still pending
      const svg = wrap.querySelector('.img-draw-svg');
      svg.dispatchEvent('pointerdown', { clientX: 20, clientY: 20, button: 0 });
      svg.dispatchEvent('pointermove', { clientX: 120, clientY: 90 });
      svg.dispatchEvent('pointerup', { clientX: 120, clientY: 90 });

      assert.strictEqual(saveCalls.length, 0, 'debounced save must be deferred while loadStatus is loading');

      // Resolve delayed load with an existing ellipse shape
      const existingJson = JSON.stringify({
        version: 1,
        width: 800,
        height: 600,
        shapes: [{ id: 'loaded_1', type: 'ellipse', x: 200, y: 150, w: 60, h: 40, stroke: '#3b82f6', fill: 'transparent', strokeWidth: 4 }]
      });
      resolveLoad(existingJson);
      await new Promise(r => setTimeout(r, 0));

      assert.strictEqual(saveCalls.length, 1, 'late load resolution must trigger save for merged dirty shapes');
      const savedParsed = ImageDraw.parseDrawing(saveCalls[0].json);
      assert.strictEqual(savedParsed.shapes.length, 2, 'merged save must include both loaded and local shapes');
      assert.strictEqual(savedParsed.shapes[0].id, 'loaded_1', 'loaded shape must be merged ahead of local shapes');
      assert.strictEqual(savedParsed.shapes[1].type, 'rect', 'local stroke must be preserved after loaded shape');

      // Undo must remove only the local stroke while retaining the loaded shape
      const actBtns = wrap.querySelector('.img-draw-bar').querySelectorAll('.img-draw-group')[5].querySelectorAll('button');
      const btnUndo = actBtns[0];
      assert.strictEqual(btnUndo.disabled, false, 'undo must remain enabled after merging late load');
      btnUndo.click();
      await ImageDraw.flushActiveDrawings(root);
      assert.strictEqual(saveCalls.length, 2);
      const afterUndo = ImageDraw.parseDrawing(saveCalls[1].json);
      assert.strictEqual(afterUndo.shapes.length, 1, 'undo must keep the loaded shape');
      assert.strictEqual(afterUndo.shapes[0].id, 'loaded_1');

      // Cleanup edit mode
      actBtns[actBtns.length - 1].click();
    }

    // 14. Unmodified edit mode exit does not call saveImageDrawing (neither while loading nor after load)
    {
      const root = new FakeEl('div');
      const localImg = new FakeEl('img');
      localImg.dataset.localImagePath = 'C:\\notes\\a\\assets\\unmodified.png';
      root.appendChild(localImg);

      let resolveLoad;
      const saveCalls = [];
      ImageDraw.enhancePreviewImages(root, {
        t,
        loadImageDrawing: () => new Promise(res => { resolveLoad = res; }),
        saveImageDrawing: (p, json) => {
          saveCalls.push({ p, json });
          return Promise.resolve(true);
        }
      });

      const wrap = root.querySelector('.img-draw-wrap');
      const btnDraw = wrap.querySelector('.img-draw-hover').querySelectorAll('button')[0];

      // Enter & exit while load is still pending -> no save
      btnDraw.click();
      let actBtns = wrap.querySelector('.img-draw-bar').querySelectorAll('.img-draw-group')[5].querySelectorAll('button');
      actBtns[actBtns.length - 1].click();
      assert.strictEqual(wrap.classList.contains('is-editing'), false);
      assert.strictEqual(saveCalls.length, 0, 'exiting unmodified edit mode while loading must not save');

      // Resolve load with existing shape, enter & exit without edits -> still no save
      resolveLoad(JSON.stringify({
        version: 1,
        width: 800,
        height: 600,
        shapes: [{ id: 'keep_1', type: 'rect', x: 10, y: 10, w: 50, h: 40, stroke: '#ef4444', fill: 'transparent', strokeWidth: 4 }]
      }));
      await new Promise(r => setTimeout(r, 0));

      btnDraw.click();
      actBtns = wrap.querySelector('.img-draw-bar').querySelectorAll('.img-draw-group')[5].querySelectorAll('button');
      actBtns[actBtns.length - 1].click();
      assert.strictEqual(saveCalls.length, 0, 'exiting unmodified edit mode after load must not save');
    }

    // 15. Detached wrap onEditKeyDown exits edit mode without wiping sidecar and ignores late load resolution
    {
      const root = new FakeEl('div');
      const localImg = new FakeEl('img');
      localImg.dataset.localImagePath = 'C:\\notes\\a\\assets\\detached.png';
      root.appendChild(localImg);

      let resolveLoad;
      const saveCalls = [];
      const toasts = [];
      ImageDraw.enhancePreviewImages(root, {
        t,
        loadImageDrawing: () => new Promise(res => { resolveLoad = res; }),
        saveImageDrawing: (p, json) => {
          saveCalls.push({ p, json });
          return Promise.resolve(true);
        },
        showToast: (msg) => toasts.push(msg)
      });

      const wrap = root.querySelector('.img-draw-wrap');
      const btnDraw = wrap.querySelector('.img-draw-hover').querySelectorAll('button')[0];
      btnDraw.click();
      assert.strictEqual(wrap.classList.contains('is-editing'), true);

      // Simulate split-mode live preview detaching .img-draw-wrap mid-session
      wrap.isConnected = false;
      fakeDoc.dispatchEvent('keydown', { key: 'Escape' });
      assert.strictEqual(wrap.classList.contains('is-editing'), false, 'detached keydown must exit edit mode');
      assert.strictEqual(saveCalls.length, 0, 'detached keydown exit without edits must not call saveImageDrawing');

      // Resolving load after detach must be ignored
      resolveLoad(JSON.stringify({
        version: 1,
        width: 800,
        height: 600,
        shapes: [{ id: 'late_detached', type: 'rect', x: 5, y: 5, w: 30, h: 30, stroke: '#ef4444', fill: 'transparent', strokeWidth: 4 }]
      }));
      await new Promise(r => setTimeout(r, 0));
      assert.strictEqual(saveCalls.length, 0, 'late load on detached wrap must not trigger save');
      assert.strictEqual(toasts.length, 0, 'late load on detached wrap must not emit toast');
    }

    // 16. Load retry recovery reloads shapes, merges local edits, hides error strip, and saves
    {
      const root = new FakeEl('div');
      const localImg = new FakeEl('img');
      localImg.dataset.localImagePath = 'C:\\notes\\a\\assets\\retry_load.png';
      root.appendChild(localImg);

      let loadAttempts = 0;
      let shouldFailLoad = true;
      const saveCalls = [];
      ImageDraw.enhancePreviewImages(root, {
        t,
        loadImageDrawing: () => {
          loadAttempts++;
          if (shouldFailLoad) return Promise.reject(new Error('disk busy'));
          return Promise.resolve(JSON.stringify({
            version: 1,
            width: 800,
            height: 600,
            shapes: [{ id: 'recovered_1', type: 'line', x1: 10, y1: 10, x2: 100, y2: 100, stroke: '#22c55e', fill: 'transparent', strokeWidth: 4 }]
          }));
        },
        saveImageDrawing: (p, json) => {
          saveCalls.push({ p, json });
          return Promise.resolve(true);
        }
      });

      await new Promise(r => setTimeout(r, 0));
      assert.strictEqual(loadAttempts, 1);

      const wrap = root.querySelector('.img-draw-wrap');
      const btnDraw = wrap.querySelector('.img-draw-hover').querySelectorAll('button')[0];
      btnDraw.click();

      const errorEl = wrap.querySelector('.img-draw-error');
      const retryBtn = wrap.querySelector('.img-draw-retry-btn');
      assert.strictEqual(errorEl.hidden, false, 'load error strip must be visible before retry');

      // Draw a local shape while load is failed (must not save yet)
      const svg = wrap.querySelector('.img-draw-svg');
      svg.dispatchEvent('pointerdown', { clientX: 30, clientY: 30, button: 0 });
      svg.dispatchEvent('pointermove', { clientX: 110, clientY: 80 });
      svg.dispatchEvent('pointerup', { clientX: 110, clientY: 80 });
      assert.strictEqual(saveCalls.length, 0, 'local edit while load failed must not save before recovery');

      // Recover backend and click Retry -> reloads, merges, hides error, and saves
      shouldFailLoad = false;
      retryBtn.click();
      await new Promise(r => setTimeout(r, 0));

      assert.strictEqual(loadAttempts, 2, 'Retry button on load error must re-invoke loadImageDrawing');
      assert.strictEqual(errorEl.hidden, true, 'error strip must hide after successful load retry');
      assert.strictEqual(saveCalls.length, 1, 'recovered load with local edits must trigger save');
      const savedParsed = ImageDraw.parseDrawing(saveCalls[0].json);
      assert.strictEqual(savedParsed.shapes.length, 2, 'saved payload after retry must contain both recovered and local shapes');
      assert.strictEqual(savedParsed.shapes[0].id, 'recovered_1', 'recovered shape must precede local shape');
      assert.strictEqual(savedParsed.shapes[1].type, 'rect');

      // Cleanup edit mode
      const actBtns = wrap.querySelector('.img-draw-bar').querySelectorAll('.img-draw-group')[5].querySelectorAll('button');
      actBtns[actBtns.length - 1].click();
    }

    // 17. Intentional deletion of all shapes after a successful load still saves empty payload to delete sidecar
    {
      const root = new FakeEl('div');
      const localImg = new FakeEl('img');
      localImg.dataset.localImagePath = 'C:\\notes\\a\\assets\\delete_all.png';
      root.appendChild(localImg);

      const saveCalls = [];
      ImageDraw.enhancePreviewImages(root, {
        t,
        loadImageDrawing: () => Promise.resolve(JSON.stringify({
          version: 1,
          width: 800,
          height: 600,
          shapes: [{ id: 'del_me', type: 'rect', x: 20, y: 20, w: 80, h: 60, stroke: '#ef4444', fill: 'transparent', strokeWidth: 4 }]
        })),
        saveImageDrawing: (p, json) => {
          saveCalls.push({ p, json });
          return Promise.resolve(true);
        }
      });

      await new Promise(r => setTimeout(r, 0));
      const wrap = root.querySelector('.img-draw-wrap');
      const btnDraw = wrap.querySelector('.img-draw-hover').querySelectorAll('button')[0];
      btnDraw.click();

      // Switch to select tool (index 0), click the rect border to select it, and click Delete
      const toolBtns = wrap.querySelector('.img-draw-bar').querySelector('.img-draw-group').querySelectorAll('button');
      toolBtns[0].click();
      const svg = wrap.querySelector('.img-draw-svg');
      svg.dispatchEvent('pointerdown', { clientX: 20, clientY: 40, button: 0 });
      svg.dispatchEvent('pointerup', { clientX: 20, clientY: 40 });
      assert.strictEqual(saveCalls.length, 0, 'selecting a shape without moving must not trigger save');

      const actBtns = wrap.querySelector('.img-draw-bar').querySelectorAll('.img-draw-group')[5].querySelectorAll('button');
      const btnDel = actBtns[2];
      assert.strictEqual(btnDel.disabled, false, 'Delete button must be enabled once shape is selected');
      btnDel.click();
      actBtns[actBtns.length - 1].click();

      assert.strictEqual(saveCalls.length, 1, 'deleting all shapes after successful load must save');
      assert.strictEqual(saveCalls[0].json, '', 'empty drawing after intentional delete must serialize to empty string');
    }
  } finally {
    global.document = prevDoc;
  }
}

// 9. DOM-mocked pointermove performance & correctness regression tests
async function runDomPointermoveTests() {
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const origJsonParse = JSON.parse;
  const origJsonStringify = JSON.stringify;

  function makeMockEnv(opts) {
    const withRaf = !(opts && opts.noRaf);
    const counters = {
      createElementNS: 0,
      removeChild: 0,
      setAttribute: 0,
      getBoundingClientRect: 0,
      jsonParse: 0,
      jsonStringify: 0,
      rafScheduled: 0,
      rafCancelled: 0
    };
    let rectBox = { left: 0, top: 0, width: 800, height: 600 };

    class MockClassList {
      constructor(el) { this.el = el; this.set = new Set(); }
      add(...cls) { cls.forEach(c => this.set.add(c)); this.el.className = [...this.set].join(' '); }
      remove(...cls) { cls.forEach(c => this.set.delete(c)); this.el.className = [...this.set].join(' '); }
      toggle(c, force) {
        const on = force === undefined ? !this.set.has(c) : !!force;
        if (on) this.set.add(c); else this.set.delete(c);
        this.el.className = [...this.set].join(' ');
        return on;
      }
      contains(c) { return this.set.has(c); }
    }

    class MockElement {
      constructor(tag, ns) {
        this.tagName = tag;
        this.namespaceURI = ns || null;
        this.children = [];
        this.parentNode = null;
        this.attrs = Object.create(null);
        this.listeners = Object.create(null);
        this.style = Object.create(null);
        this.dataset = Object.create(null);
        this.className = '';
        this.classList = new MockClassList(this);
        this.isConnected = true;
        this.complete = true;
        this.naturalWidth = 800;
        this.naturalHeight = 600;
        this.clientWidth = 800;
        this.clientHeight = 600;
        this.textContent = '';
      }
      get firstChild() { return this.children[0] || null; }
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      }
      removeChild(child) {
        counters.removeChild++;
        const idx = this.children.indexOf(child);
        if (idx !== -1) {
          this.children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      }
      setAttribute(k, v) {
        counters.setAttribute++;
        this.attrs[k] = String(v);
        if (k === 'class') {
          this.className = String(v);
          this.classList.set = new Set(this.className.split(/\s+/).filter(Boolean));
        }
      }
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
      removeAttribute(k) { delete this.attrs[k]; }
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      }
      removeEventListener(type, fn) {
        const list = this.listeners[type];
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      }
      dispatchEvent(type, evt) {
        const list = this.listeners[type] || [];
        const e = Object.assign({
          target: this,
          preventDefault() {},
          stopPropagation() {},
          button: 0,
          pointerId: 1
        }, evt || {});
        for (const fn of list.slice()) fn(e);
      }
      closest(sel) {
        let cur = this;
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        while (cur) {
          if (cls && cur.classList.contains(cls)) return cur;
          cur = cur.parentNode;
        }
        return null;
      }
      querySelectorAll(tag) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children) {
            if (c.tagName === tag) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      getBoundingClientRect() {
        counters.getBoundingClientRect++;
        return Object.assign({}, rectBox);
      }
      setPointerCapture() {}
      releasePointerCapture() {}
    }

    const docListeners = Object.create(null);
    const winListeners = Object.create(null);
    let rafQueue = [];
    let nextRafId = 1;

    const mockDoc = {
      head: new MockElement('head'),
      body: new MockElement('body'),
      activeElement: null,
      getElementById() { return null; },
      createElement(tag) { return new MockElement(tag); },
      createElementNS(ns, tag) {
        counters.createElementNS++;
        return new MockElement(tag, ns);
      },
      addEventListener(t, fn) {
        if (!docListeners[t]) docListeners[t] = [];
        docListeners[t].push(fn);
      },
      removeEventListener(t, fn) {
        const l = docListeners[t];
        if (!l) return;
        const i = l.indexOf(fn);
        if (i !== -1) l.splice(i, 1);
      }
    };

    const mockWin = {
      addEventListener(t, fn) {
        if (!winListeners[t]) winListeners[t] = [];
        winListeners[t].push(fn);
      },
      removeEventListener(t, fn) {
        const l = winListeners[t];
        if (!l) return;
        const i = l.indexOf(fn);
        if (i !== -1) l.splice(i, 1);
      },
      dispatchWindowEvent(t) {
        const l = winListeners[t] || [];
        for (const fn of l.slice()) fn({});
      }
    };

    if (withRaf) {
      mockWin.requestAnimationFrame = function (cb) {
        counters.rafScheduled++;
        const id = nextRafId++;
        rafQueue.push({ id, cb });
        return id;
      };
      mockWin.cancelAnimationFrame = function (id) {
        counters.rafCancelled++;
        rafQueue = rafQueue.filter(x => x.id !== id);
      };
    }

    function flushRaf() {
      const q = rafQueue;
      rafQueue = [];
      for (const item of q) item.cb(0);
    }

    function resetCounters() {
      for (const k of Object.keys(counters)) counters[k] = 0;
    }

    function setRectBox(box) {
      rectBox = box;
    }

    globalThis.document = mockDoc;
    globalThis.window = mockWin;
    globalThis.requestAnimationFrame = withRaf ? mockWin.requestAnimationFrame : undefined;
    globalThis.cancelAnimationFrame = withRaf ? mockWin.cancelAnimationFrame : undefined;
    JSON.parse = function () { counters.jsonParse++; return origJsonParse.apply(this, arguments); };
    JSON.stringify = function () { counters.jsonStringify++; return origJsonStringify.apply(this, arguments); };

    return { MockElement, counters, docListeners, winListeners, mockWin, flushRaf, resetCounters, setRectBox };
  }

  function restoreEnv() {
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    JSON.parse = origJsonParse;
    JSON.stringify = origJsonStringify;
  }

  try {
    // 7a. Main rAF-coalesced drag tests: create (rect, ellipse, line, arrow, pen), move, resize, cancel, resize/scroll invalidation
    {
      const env = makeMockEnv();
      const root = new env.MockElement('div');
      const img = new env.MockElement('img');
      img.dataset.localImagePath = 'sample.png';
      root.appendChild(img);

      let savedJson = '';
      const seedShapes = [];
      for (let i = 0; i < 10; i++) {
        seedShapes.push(ImageDraw.normalizeShape({
          id: 'seed_' + i,
          type: 'rect',
          x: 20 + i * 30,
          y: 20 + i * 20,
          w: 40,
          h: 30,
          stroke: '#ef4444',
          fill: '#3b82f6',
          strokeWidth: 4
        }));
      }
      const initialSerialized = origJsonStringify({ version: 1, width: 800, height: 600, shapes: seedShapes });

      ImageDraw.enhancePreviewImages(root, {
        t: k => k,
        loadImageDrawing: () => initialSerialized,
        saveImageDrawing: (_p, json) => { savedJson = json; }
      });
      await Promise.resolve();
      await Promise.resolve();

      const wrap = root.children[0];
      const stage = wrap.children[0];
      const svg = stage.children[1];
      const hoverBar = stage.children[2];
      const btnDraw = hoverBar.children[0];
      btnDraw.dispatchEvent('click');

      const toolbar = wrap.children[0];
      const groups = toolbar.children.filter(c => c.className === 'img-draw-group');
      const toolGroup = groups[0];
      const actGroup = groups[groups.length - 1];
      const btnUndo = actGroup.children[0];
      const btnDone = actGroup.children[actGroup.children.length - 1];
      // toolDefs: 0:select, 1:rect, 2:ellipse, 3:line, 4:arrow, 5:pen, 6:text

      // Verify window resize & scroll listeners registered on enterEditMode
      assert.strictEqual((env.winListeners.resize || []).length, 1, 'resize listener attached in edit mode');
      assert.strictEqual((env.winListeners.scroll || []).length, 1, 'scroll listener attached in edit mode');

      // --- Pen creation: sub-2px skips DOM updates, >=2px coalesces into 1 rAF, zero rebuilds/layout/JSON ---
      toolGroup.children[5].dispatchEvent('click');
      svg.dispatchEvent('pointerdown', { clientX: 100, clientY: 100 });
      env.resetCounters();

      // Sub-2px moves must not schedule rAF or set attributes
      svg.dispatchEvent('pointermove', { clientX: 100.5, clientY: 100.5 });
      svg.dispatchEvent('pointermove', { clientX: 101.0, clientY: 100.8 });
      assert.strictEqual(env.counters.rafScheduled, 0, 'sub-2px pen moves skip rAF scheduling');
      assert.strictEqual(env.counters.setAttribute, 0, 'sub-2px pen moves skip attribute updates');

      // Qualifying >= 2px moves coalesce into a single rAF callback
      svg.dispatchEvent('pointermove', { clientX: 110, clientY: 100 });
      svg.dispatchEvent('pointermove', { clientX: 120, clientY: 110 });
      svg.dispatchEvent('pointermove', { clientX: 130, clientY: 120 });
      assert.strictEqual(env.counters.rafScheduled, 1, 'multiple pen moves coalesce into one rAF');
      assert.strictEqual(env.counters.setAttribute, 0, 'no DOM attribute writes before rAF fires');
      env.flushRaf();
      assert.strictEqual(env.counters.createElementNS, 0, 'pen pointermove creates 0 SVG nodes');
      assert.strictEqual(env.counters.removeChild, 0, 'pen pointermove removes 0 SVG nodes');
      assert.strictEqual(env.counters.getBoundingClientRect, 0, 'pen pointermove reads 0 layout rects');
      assert.strictEqual(env.counters.jsonParse, 0, 'pen pointermove runs 0 JSON.parse');
      assert.strictEqual(env.counters.jsonStringify, 0, 'pen pointermove runs 0 JSON.stringify');

      const penNode = svg.children.find(c => c.tagName === 'polyline');
      assert.strictEqual(penNode.getAttribute('points'), '100.0,100.0 110.0,100.0 120.0,110.0 130.0,120.0');

      // Fast final point right before pointerup (before rAF fires) must be flushed synchronously
      svg.dispatchEvent('pointermove', { clientX: 140, clientY: 130 });
      svg.dispatchEvent('pointerup', { clientX: 140, clientY: 130 });
      const penNodeAfterUp = svg.children.find(c => c.tagName === 'polyline');
      assert.strictEqual(penNodeAfterUp.getAttribute('points'), '100.0,100.0 110.0,100.0 120.0,110.0 130.0,120.0 140.0,130.0', 'fast stroke final point preserved on pointerup');

      // --- Rect creation: coalesced in-place update + fast pointerup flush ---
      toolGroup.children[1].dispatchEvent('click');
      svg.dispatchEvent('pointerdown', { clientX: 200, clientY: 200 });
      env.resetCounters();
      svg.dispatchEvent('pointermove', { clientX: 240, clientY: 230 });
      svg.dispatchEvent('pointermove', { clientX: 280, clientY: 260 });
      assert.strictEqual(env.counters.rafScheduled, 1, 'rect pointermove coalesces into one rAF');
      env.flushRaf();
      assert.strictEqual(env.counters.createElementNS, 0, 'rect pointermove creates 0 SVG nodes');
      assert.strictEqual(env.counters.removeChild, 0, 'rect pointermove removes 0 SVG nodes');
      assert.strictEqual(env.counters.getBoundingClientRect, 0, 'rect pointermove reads 0 layout rects');
      assert.strictEqual(env.counters.jsonParse, 0, 'rect pointermove runs 0 JSON.parse');
      assert.strictEqual(env.counters.jsonStringify, 0, 'rect pointermove runs 0 JSON.stringify');
      const rectEls = svg.children.filter(c => c.tagName === 'rect' && c.getAttribute('data-shape-id'));
      const activeRect = rectEls[rectEls.length - 1];
      assert.strictEqual(activeRect.getAttribute('width'), '80');
      assert.strictEqual(activeRect.getAttribute('height'), '60');
      // Pending move before pointerup
      svg.dispatchEvent('pointermove', { clientX: 300, clientY: 290 });
      svg.dispatchEvent('pointerup', { clientX: 300, clientY: 290 });
      const rectElsAfterUp = svg.children.filter(c => c.tagName === 'rect' && c.getAttribute('data-shape-id'));
      const committedRect = rectElsAfterUp[rectElsAfterUp.length - 1];
      assert.strictEqual(committedRect.getAttribute('width'), '100');
      assert.strictEqual(committedRect.getAttribute('height'), '90');

      // --- Move drag: transform="translate(dx, dy)" during drag, committed on pointerup with no stale transform ---
      toolGroup.children[0].dispatchEvent('click'); // select
      svg.dispatchEvent('pointerdown', { clientX: 200, clientY: 200 }); // hits committedRect border
      env.resetCounters();
      svg.dispatchEvent('pointermove', { clientX: 215, clientY: 210 });
      svg.dispatchEvent('pointermove', { clientX: 225, clientY: 220 });
      assert.strictEqual(env.counters.rafScheduled, 1, 'move pointermove coalesces into one rAF');
      env.flushRaf();
      assert.strictEqual(env.counters.createElementNS, 0, 'move pointermove creates 0 SVG nodes');
      assert.strictEqual(env.counters.removeChild, 0, 'move pointermove removes 0 SVG nodes');
      assert.strictEqual(env.counters.getBoundingClientRect, 0, 'move pointermove reads 0 layout rects');
      assert.strictEqual(env.counters.jsonParse, 0, 'move pointermove runs 0 JSON.parse');
      assert.strictEqual(env.counters.jsonStringify, 0, 'move pointermove runs 0 JSON.stringify');

      const movedRectNode = svg.children.filter(c => c.tagName === 'rect' && c.getAttribute('data-shape-id')).pop();
      const selBoxNode = svg.children.find(c => c.getAttribute('data-selection-box') === '1');
      assert.strictEqual(movedRectNode.getAttribute('transform'), 'translate(25, 20)', 'move drag applies translate transform to shape');
      assert.strictEqual(selBoxNode.getAttribute('transform'), 'translate(25, 20)', 'move drag applies translate transform to selection box');

      svg.dispatchEvent('pointerup', { clientX: 225, clientY: 220 });
      const committedMovedRect = svg.children.filter(c => c.tagName === 'rect' && c.getAttribute('data-shape-id')).pop();
      assert.strictEqual(committedMovedRect.getAttribute('transform'), null, 'pointerup clears transform attribute');
      assert.strictEqual(committedMovedRect.getAttribute('x'), '225', 'pointerup commits final x');
      assert.strictEqual(committedMovedRect.getAttribute('y'), '220', 'pointerup commits final y');

      // --- Resize drag: in-place patching with zero rebuilds/layout/JSON ---
      const seHandle = svg.children.find(c => c.getAttribute('data-handle') === 'se');
      assert.ok(seHandle, 'se handle exists on selected rect');
      svg.dispatchEvent('pointerdown', { clientX: 325, clientY: 310, target: seHandle });
      env.resetCounters();
      svg.dispatchEvent('pointermove', { clientX: 350, clientY: 340 });
      env.flushRaf();
      assert.strictEqual(env.counters.createElementNS, 0, 'resize pointermove creates 0 SVG nodes');
      assert.strictEqual(env.counters.removeChild, 0, 'resize pointermove removes 0 SVG nodes');
      assert.strictEqual(env.counters.getBoundingClientRect, 0, 'resize pointermove reads 0 layout rects');
      assert.strictEqual(env.counters.jsonParse, 0, 'resize pointermove runs 0 JSON.parse');
      assert.strictEqual(env.counters.jsonStringify, 0, 'resize pointermove runs 0 JSON.stringify');
      const resizedNode = svg.children.filter(c => c.tagName === 'rect' && c.getAttribute('data-shape-id')).pop();
      assert.strictEqual(resizedNode.getAttribute('width'), '125');
      assert.strictEqual(resizedNode.getAttribute('height'), '120');
      // pointercancel flushes and clears drag cleanly
      svg.dispatchEvent('pointercancel', { clientX: 350, clientY: 340 });
      const seAfterCancel = svg.children.find(c => c.getAttribute('data-handle') === 'se');
      assert.strictEqual(seAfterCancel.getAttribute('cx'), '350');
      assert.strictEqual(seAfterCancel.getAttribute('cy'), '340');

      // --- Window resize/scroll invalidates cached layout metrics ---
      svg.dispatchEvent('pointerdown', { clientX: 225, clientY: 220 });
      env.resetCounters();
      env.setRectBox({ left: 50, top: 40, width: 800, height: 600 });
      env.mockWin.dispatchWindowEvent('scroll');
      svg.dispatchEvent('pointermove', { clientX: 285, clientY: 270 });
      env.flushRaf();
      assert.strictEqual(env.counters.getBoundingClientRect, 1, 'scroll invalidates cached metrics and re-measures once');
      svg.dispatchEvent('pointermove', { clientX: 295, clientY: 280 });
      env.flushRaf();
      assert.strictEqual(env.counters.getBoundingClientRect, 1, 'subsequent move reuses refreshed cached metrics');
      svg.dispatchEvent('pointerup', { clientX: 295, clientY: 280 });

      // Undo works after pointer drags
      btnUndo.dispatchEvent('click');

      // exitEditMode saves immediately, removes resize/scroll/keydown listeners, and clears transforms
      btnDone.dispatchEvent('click');
      assert.strictEqual((env.winListeners.resize || []).length, 0, 'resize listener removed on exitEditMode');
      assert.strictEqual((env.winListeners.scroll || []).length, 0, 'scroll listener removed on exitEditMode');
      assert.strictEqual((env.docListeners.keydown || []).length, 0, 'keydown listener removed on exitEditMode');
      assert.ok(savedJson.length > 0, 'serializeDrawing output saved on exitEditMode');
      const parsedSaved = ImageDraw.parseDrawing(savedJson);
      assert.strictEqual(parsedSaved.shapes.length, 12, '10 seed + 1 pen + 1 rect saved');
    }

    // 7b. Synchronous fallback when requestAnimationFrame is absent & detached element safety
    {
      const env = makeMockEnv({ noRaf: true });
      const root = new env.MockElement('div');
      const img = new env.MockElement('img');
      img.dataset.localImagePath = 'sample.png';
      root.appendChild(img);

      ImageDraw.enhancePreviewImages(root, { t: k => k });
      const wrap = root.children[0];
      const stage = wrap.children[0];
      const svg = stage.children[1];
      const btnDraw = stage.children[2].children[0];
      btnDraw.dispatchEvent('click');

      const toolGroup = wrap.children[0].children[0];
      toolGroup.children[1].dispatchEvent('click'); // rect
      svg.dispatchEvent('pointerdown', { clientX: 50, clientY: 50 });
      env.resetCounters();
      svg.dispatchEvent('pointermove', { clientX: 120, clientY: 100 });
      assert.strictEqual(env.counters.createElementNS, 0, 'sync fallback creates 0 SVG nodes on pointermove');
      assert.strictEqual(env.counters.getBoundingClientRect, 0, 'sync fallback reads 0 layout rects on pointermove');
      const rectEl = svg.children.find(c => c.tagName === 'rect' && c.getAttribute('data-shape-id'));
      assert.strictEqual(rectEl.getAttribute('width'), '70', 'sync fallback patches width immediately');
      assert.strictEqual(rectEl.getAttribute('height'), '50', 'sync fallback patches height immediately');

      // Detach wrap mid-drag and verify no throw + listeners cleaned up
      wrap.isConnected = false;
      svg.dispatchEvent('pointermove', { clientX: 150, clientY: 130 });
      assert.strictEqual((env.winListeners.resize || []).length, 0, 'detached wrap cleans up resize listener');
      assert.strictEqual((env.winListeners.scroll || []).length, 0, 'detached wrap cleans up scroll listener');
      assert.strictEqual((env.docListeners.keydown || []).length, 0, 'detached wrap cleans up keydown listener');
    }
  } finally {
    restoreEnv();
  }
}

(async () => {
  await runDomTests();
  await runDomPointermoveTests();

// 9. Toolbar ARIA semantics, localized labels, aria-pressed sync, --target-min CSS, and SVG handle hit targets
{
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const i18nSrc = fs.readFileSync(path.join(__dirname, 'i18n.js'), 'utf8');
  const I18N = vm.runInNewContext(i18nSrc + '\n;I18N;', {});

  const requiredKeys = [
    'imgDrawToolbar',
    'imgDrawTools',
    'imgDrawActions',
    'imgDrawStrokeCustom',
    'imgDrawFillCustom',
    'imgDrawTextInput',
    'imgDrawColorRed',
    'imgDrawColorBlue',
    'imgDrawColorYellow',
    'imgDrawColorGreen',
    'imgDrawColorBlack',
    'imgDrawColorWhite'
  ];
  for (const key of requiredKeys) {
    assert.ok(typeof I18N.en[key] === 'string' && I18N.en[key].length > 0, 'en i18n must define ' + key);
    assert.ok(typeof I18N.ja[key] === 'string' && I18N.ja[key].length > 0, 'ja i18n must define ' + key);
  }

  const prevDocument = global.document;
  try {
    function createMockNode(tag, doc) {
      const attrs = Object.create(null);
      const classes = new Set();
      const listeners = Object.create(null);
      let rectBox = { left: 0, top: 0, width: 400, height: 300 };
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
        title: '',
        placeholder: '',
        textContent: '',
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
        removeAttribute: (k) => { delete attrs[k]; },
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
        setRect: (r) => { rectBox = r; },
        getBoundingClientRect: () => rectBox,
        setPointerCapture: () => {},
        releasePointerCapture: () => {}
      };
      return node;
    }

    for (const lang of ['en', 'ja']) {
      const t = (k) => (I18N[lang] && I18N[lang][k]) || k;
      const mockDoc = {
        activeElement: null,
        head: null,
        getElementById: (id) => mockDoc.head.children.find(c => c.id === id) || null,
        createElement: (tag) => createMockNode(tag, mockDoc),
        createElementNS: (_ns, tag) => createMockNode(tag, mockDoc),
        addEventListener: () => {},
        removeEventListener: () => {}
      };
      mockDoc.head = createMockNode('head', mockDoc);
      global.document = mockDoc;

      const root = createMockNode('div', mockDoc);
      const img = createMockNode('img', mockDoc);
      img.dataset.localImagePath = 'a11y-' + lang + '.png';
      root.appendChild(img);

      ImageDraw.enhancePreviewImages(root, { t });

      // Check injected stylesheet rules for --target-min and 4px group gap
      const styleEl = mockDoc.getElementById('syki-img-draw-style');
      assert.ok(styleEl && styleEl.textContent, 'injectStyles must append style element');
      assert.ok(styleEl.textContent.includes('.img-draw-group{display:inline-flex;align-items:center;gap:4px;}'), 'img-draw-group must use 4px gap');
      assert.ok(styleEl.textContent.includes('.img-draw-swatch{position:relative;width:var(--target-min,24px);height:var(--target-min,24px);min-width:var(--target-min,24px);min-height:var(--target-min,24px);'), 'swatch must enforce --target-min');
      assert.ok(styleEl.textContent.includes('.img-draw-color-input{width:var(--target-min,24px);height:var(--target-min,24px);min-width:var(--target-min,24px);min-height:var(--target-min,24px);'), 'color input must enforce --target-min');
      assert.ok(styleEl.textContent.includes('.img-draw-wbtn{display:inline-flex;align-items:center;justify-content:center;width:var(--target-min,24px);height:var(--target-min,24px);min-width:var(--target-min,24px);min-height:var(--target-min,24px);'), 'width button must enforce --target-min');

      const wrap = root.children[0];
      const stage = wrap.children[0];
      const svg = stage.children[1];
      const btnDraw = stage.children[2].children[0];
      btnDraw.dispatch('click');

      const bar = wrap.children[0];
      assert.strictEqual(bar.className, 'img-draw-bar');
      assert.strictEqual(bar.getAttribute('role'), 'toolbar', lang + ': toolbar role');
      assert.strictEqual(bar.getAttribute('aria-label'), t('imgDrawToolbar'), lang + ': toolbar label');

      const groups = bar.children.filter(c => c.classList.contains('img-draw-group'));
      assert.strictEqual(groups.length, 6, lang + ': 6 toolbar groups');
      const labeledGroups = groups.filter(g => g.getAttribute('role') === 'group');
      assert.strictEqual(labeledGroups.length, 5, lang + ': 5 labeled toolbar groups');
      const expectedGroupLabels = [
        t('imgDrawTools'),
        t('imgDrawStroke'),
        t('imgDrawFill'),
        t('imgDrawWidth'),
        t('imgDrawActions')
      ];
      labeledGroups.forEach((g, idx) => {
        assert.strictEqual(g.getAttribute('role'), 'group', lang + ': group ' + idx + ' role');
        assert.strictEqual(g.getAttribute('aria-label'), expectedGroupLabels[idx], lang + ': group ' + idx + ' label');
      });

      const seps = bar.children.filter(c => c.classList.contains('img-draw-sep'));
      assert.strictEqual(seps.length, 5, lang + ': 5 separators');
      seps.forEach(sep => assert.strictEqual(sep.getAttribute('aria-hidden'), 'true', lang + ': separator aria-hidden'));

      const [toolGroup, strokeGroup, fillGroup, widthGroup, _resizeGroup, actGroup] = groups;
      assert.strictEqual(strokeGroup.children[0].getAttribute('aria-hidden'), 'true', lang + ': stroke icon aria-hidden');
      assert.strictEqual(fillGroup.children[0].getAttribute('aria-hidden'), 'true', lang + ': fill icon aria-hidden');

      const toolButtons = toolGroup.children.filter(c => c.tagName === 'BUTTON');
      const strokeSwatches = strokeGroup.children.filter(c => c.tagName === 'BUTTON');
      const strokeInput = strokeGroup.children.find(c => c.tagName === 'INPUT');
      const fillButtons = fillGroup.children.filter(c => c.tagName === 'BUTTON');
      const fillInput = fillGroup.children.find(c => c.tagName === 'INPUT');
      const widthButtons = widthGroup.children.filter(c => c.tagName === 'BUTTON');
      const actionButtons = actGroup.children.filter(c => c.tagName === 'BUTTON');

      assert.strictEqual(toolButtons.length, 7);
      assert.strictEqual(strokeSwatches.length, 6);
      assert.strictEqual(fillButtons.length, 5); // 1 transparent + 4 palette
      assert.strictEqual(widthButtons.length, 5);
      assert.strictEqual(actionButtons.length, 6);

      // Unique aria-label matching title on all controls
      const namedControls = [...toolButtons, ...strokeSwatches, strokeInput, ...fillButtons, fillInput, ...widthButtons, ...actionButtons];
      const labels = new Set();
      for (const ctrl of namedControls) {
        const al = ctrl.getAttribute('aria-label');
        assert.ok(al && al.length > 0, lang + ': control must have aria-label');
        assert.strictEqual(al, ctrl.title, lang + ': aria-label must match title for ' + al);
        assert.ok(!labels.has(al), lang + ': duplicate aria-label ' + al);
        labels.add(al);
      }

      // All 23 stateful buttons expose synchronized aria-pressed
      const statefulButtons = [...toolButtons, ...strokeSwatches, ...fillButtons, ...widthButtons];
      assert.strictEqual(statefulButtons.length, 23, lang + ': 23 stateful buttons');
      const checkPressedSync = (msg) => {
        for (const btn of statefulButtons) {
          const isActive = btn.classList.contains('active');
          assert.strictEqual(btn.getAttribute('aria-pressed'), isActive ? 'true' : 'false', lang + ': ' + msg);
        }
      };
      checkPressedSync('initial state');
      assert.strictEqual(toolButtons[1].getAttribute('aria-pressed'), 'true', 'rect tool initially pressed');
      assert.strictEqual(strokeSwatches[0].getAttribute('aria-pressed'), 'true', 'red stroke initially pressed');
      assert.strictEqual(fillButtons[0].getAttribute('aria-pressed'), 'true', 'transparent fill initially pressed');
      assert.strictEqual(widthButtons[1].getAttribute('aria-pressed'), 'true', '4px width initially pressed');

      // Clicking controls updates aria-pressed
      toolButtons[2].dispatch('click'); // ellipse
      strokeSwatches[1].dispatch('click'); // blue
      fillButtons[2].dispatch('click'); // blue fill
      widthButtons[3].dispatch('click'); // 8px
      checkPressedSync('after selecting ellipse, blue stroke/fill, 8px width');
      assert.strictEqual(toolButtons[2].getAttribute('aria-pressed'), 'true');
      assert.strictEqual(toolButtons[1].getAttribute('aria-pressed'), 'false');
      assert.strictEqual(strokeSwatches[1].getAttribute('aria-pressed'), 'true');
      assert.strictEqual(fillButtons[2].getAttribute('aria-pressed'), 'true');
      assert.strictEqual(widthButtons[3].getAttribute('aria-pressed'), 'true');

      // Custom hex colors outside PALETTE clear aria-pressed on all palette swatches
      strokeInput.value = '#123456';
      strokeInput.dispatch('input');
      fillInput.value = '#abcdef';
      fillInput.dispatch('input');
      checkPressedSync('after custom colors');
      strokeSwatches.forEach(sw => assert.strictEqual(sw.getAttribute('aria-pressed'), 'false', lang + ': custom stroke clears palette aria-pressed'));
      fillButtons.forEach(sw => assert.strictEqual(sw.getAttribute('aria-pressed'), 'false', lang + ': custom fill clears palette aria-pressed'));

      // Inline text editor textarea has localized aria-label
      toolButtons[6].dispatch('click'); // text tool
      svg.dispatch('pointerdown', { button: 0, pointerId: 10, clientX: 50, clientY: 60, preventDefault() {} });
      const textEditor = stage.children.find(c => c.tagName === 'TEXTAREA');
      assert.ok(textEditor, lang + ': text editor textarea created');
      assert.strictEqual(textEditor.getAttribute('aria-label'), t('imgDrawTextInput'), lang + ': textarea aria-label');
      textEditor.dispatch('keydown', { key: 'Escape' });

      // SVG resize handle hit targets at 1:1 scale (r >= 12) and 4x downscaled high-res image (r >= 48)
      toolButtons[1].dispatch('click'); // rect tool
      svg.dispatch('pointerdown', { button: 0, pointerId: 11, clientX: 20, clientY: 20, preventDefault() {} });
      svg.dispatch('pointermove', { pointerId: 11, clientX: 120, clientY: 100 });
      svg.dispatch('pointerup', { pointerId: 11 });

      const circles1x = svg.children.filter(c => c.tagName === 'CIRCLE');
      const hitCircles1x = circles1x.filter(c => c.getAttribute('data-handle'));
      const visCircles1x = circles1x.filter(c => !c.getAttribute('data-handle'));
      assert.strictEqual(hitCircles1x.length, 4, lang + ': 4 hit-target handle circles');
      assert.strictEqual(visCircles1x.length, 4, lang + ': 4 visible handle circles');
      visCircles1x.forEach(c => {
        assert.strictEqual(Number(c.getAttribute('r')), 5, 'visible handle keeps r=5');
        assert.strictEqual(c.getAttribute('pointer-events'), 'none', 'visible handle passes pointer events');
      });
      hitCircles1x.forEach(c => {
        assert.ok(Number(c.getAttribute('r')) >= 12, '1x hit handle r >= 12');
        assert.strictEqual(c.getAttribute('fill'), 'transparent', 'hit handle is transparent');
      });

      // Downscaled high-res image (1600x1200 displayed in 400x300) scales hit radius by 4x -> r >= 48
      img.naturalWidth = 1600;
      img.naturalHeight = 1200;
      svg.setRect({ left: 0, top: 0, width: 400, height: 300 });
      // Drag se handle via its transparent hit circle to verify pointerdown resize works and re-renders at 4x scale
      const seHit = hitCircles1x.find(c => c.getAttribute('data-handle') === 'se');
      svg.dispatch('pointerdown', { button: 0, pointerId: 12, clientX: 120, clientY: 100, target: seHit, preventDefault() {} });
      svg.dispatch('pointermove', { pointerId: 12, clientX: 150, clientY: 120 });
      svg.dispatch('pointerup', { pointerId: 12 });

      const hitCircles4x = svg.children.filter(c => c.tagName === 'CIRCLE' && c.getAttribute('data-handle'));
      assert.strictEqual(hitCircles4x.length, 4);
      hitCircles4x.forEach(c => {
        assert.ok(Number(c.getAttribute('r')) >= 48, '4x downscaled hit handle r >= 48 (got ' + c.getAttribute('r') + ')');
      });

      // Exit edit mode cleanly
      actionButtons[actionButtons.length - 1].dispatch('click'); // Done
    }
  } finally {
    global.document = prevDocument;
  }
}

// 9. Pure nudgeResizeShape and createCenteredShape clamping & geometry
{
  const bounds = { w: 400, h: 300 };
  const rect = ImageDraw.normalizeShape({ type: 'rect', x: 350, y: 260, w: 40, h: 30 });
  const grown = ImageDraw.nudgeResizeShape(rect, 50, 50, bounds);
  assert.strictEqual(grown.x + grown.w, 400, 'rect width clamped to image right edge');
  assert.strictEqual(grown.y + grown.h, 300, 'rect height clamped to image bottom edge');

  const shrunk = ImageDraw.nudgeResizeShape(rect, -200, -200, bounds);
  assert.strictEqual(shrunk.w, 8, 'rect width clamped to minimum 8px');
  assert.strictEqual(shrunk.h, 8, 'rect height clamped to minimum 8px');

  const arrow = ImageDraw.normalizeShape({ type: 'arrow', x1: 100, y1: 100, x2: 140, y2: 100 });
  const arrowGrown = ImageDraw.nudgeResizeShape(arrow, 20, 15, bounds);
  assert.strictEqual(arrowGrown.x2, 160);
  assert.strictEqual(arrowGrown.y2, 115);
  const arrowShrunk = ImageDraw.nudgeResizeShape(arrow, -40, 0, bounds);
  assert.ok(Math.hypot(arrowShrunk.x2 - arrowShrunk.x1, arrowShrunk.y2 - arrowShrunk.y1) >= 8 - 1e-6, 'arrow length cannot collapse below 8px');

  const pen = ImageDraw.normalizeShape({ type: 'pen', points: [[0, 0], [10, 10]] });
  assert.strictEqual(ImageDraw.nudgeResizeShape(pen, 10, 10, bounds), null, 'pen is not resizable via nudgeResizeShape');

  const txt = ImageDraw.normalizeShape({ type: 'text', x: 10, y: 10, text: 'hi' });
  assert.strictEqual(ImageDraw.nudgeResizeShape(txt, 10, 10, bounds), null, 'text is not resizable via nudgeResizeShape');

  for (const tool of ['rect', 'ellipse', 'line', 'arrow']) {
    const sh = ImageDraw.createCenteredShape(tool, bounds, { stroke: '#ef4444', fill: 'transparent', strokeWidth: 4 });
    assert.strictEqual(sh.type, tool, 'createCenteredShape creates ' + tool);
    const b = ImageDraw.getShapeBounds(sh);
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= bounds.w && b.y + b.h <= bounds.h, tool + ' fits inside bounds');
    assert.ok(b.w >= 8, tool + ' has non-zero width');
  }
}

// 10. Focus restoration, injectStyles focus-visible rules, IME guard, keyboard insertion, cycling, text edit, and resize controls
{
  const prevDocument = global.document;
  try {
    const captureKeyDownListeners = [];
    let injectedStyleEl = null;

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
        textContent: '',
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
        removeAttribute: (k) => {
          delete attrs[k];
          if (k === 'class') node.className = '';
        },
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
          const ev = Object.assign({
            defaultPrevented: false,
            propagationStopped: false,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this.propagationStopped = true; }
          }, evt || {});
          for (const fn of (listeners[type] || []).slice()) fn(ev);
          return ev;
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
      body: null,
      head: null,
      getElementById: (id) => (id === 'syki-img-draw-style' ? injectedStyleEl : null),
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
          keyCode: 0,
          isComposing: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          target: mockDoc.activeElement,
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; }
        }, opts);
        for (const fn of captureKeyDownListeners.slice()) fn(evt);
        return evt;
      }
    };
    mockDoc.body = createMockNode('body', mockDoc);
    mockDoc.head = createMockNode('head', mockDoc);
    const origAppend = mockDoc.head.appendChild;
    mockDoc.head.appendChild = (ch) => {
      if (ch.id === 'syki-img-draw-style') injectedStyleEl = ch;
      return origAppend(ch);
    };
    global.document = mockDoc;

    const root = createMockNode('div', mockDoc);
    const img = createMockNode('img', mockDoc);
    img.dataset.localImagePath = 'a11y.png';
    root.appendChild(img);

    let lastSavedJson = '';
    ImageDraw.enhancePreviewImages(root, {
      t: (k) => 'T:' + k,
      saveImageDrawing: (_p, json) => { lastSavedJson = json; return Promise.resolve(true); }
    });

    // Verify injected CSS focus-visible rules
    assert.ok(injectedStyleEl && injectedStyleEl.textContent, 'injectStyles must inject stylesheet');
    const css = injectedStyleEl.textContent;
    assert.ok(/\.img-draw-swatch\.active\{[^}]*box-shadow:/.test(css), '.img-draw-swatch.active must use box-shadow');
    assert.ok(!/\.img-draw-swatch\.active\{[^}]*outline:/.test(css), '.img-draw-swatch.active must not set outline');
    assert.ok(/\.img-draw-swatch\.active:focus-visible[^{]*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/.test(css), '.img-draw-swatch.active:focus-visible must use --focus-ring');
    assert.ok(/\.img-draw-svg:focus-visible[^{]*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/.test(css), '.img-draw-svg:focus-visible must use --focus-ring');
    assert.ok(!/\.img-draw-text-editor\{[^}]*outline:\s*none/.test(css), '.img-draw-text-editor must not set outline:none');

    const wrap = root.children[0];
    const stage = wrap.children[0];
    const svg = stage.children[1];
    const btnDraw = stage.children[2].children[0];

    // Enter edit mode -> active tool button focused, svg has tabindex="0" and localized aria-label
    btnDraw.dispatch('click');
    const bar = wrap.children[0];
    const allButtons = bar.querySelectorAll('button');
    const findBtnByAria = (label) => allButtons.find(b => b.getAttribute('aria-label') === label);
    const findBtnByResize = (kind) => allButtons.find(b => b.getAttribute('data-resize') === kind);

    const btnRect = findBtnByAria('T:imgDrawRect');
    const btnSelect = findBtnByAria('T:imgDrawSelect');
    const btnText = findBtnByAria('T:imgDrawText');
    const btnDone = findBtnByAria('T:imgDrawDone');
    const btnWiden = findBtnByResize('widen');
    const btnNarrow = findBtnByResize('narrow');
    const btnTaller = findBtnByResize('taller');
    const btnShorter = findBtnByResize('shorter');

    assert.strictEqual(mockDoc.activeElement, btnRect, 'enterEditMode focuses active rect tool button');
    assert.strictEqual(svg.getAttribute('tabindex'), '0', 'svg has tabindex="0" in edit mode');
    assert.strictEqual(svg.getAttribute('aria-label'), 'T:imgDrawCanvas', 'svg has localized aria-label in edit mode');
    assert.strictEqual(btnWiden.disabled, true, 'resize buttons disabled when no shape selected');

    // IME composition must be ignored
    svg.focus();
    const imeEv1 = mockDoc.dispatchKeyDown({ key: 'Enter', isComposing: true });
    assert.strictEqual(imeEv1.defaultPrevented, false, 'isComposing keydown must be ignored');
    const imeEv2 = mockDoc.dispatchKeyDown({ key: 'Enter', keyCode: 229 });
    assert.strictEqual(imeEv2.defaultPrevented, false, 'keyCode 229 keydown must be ignored');

    // Keyboard shape insertion on svg (Enter inserts centered rect)
    const insertRectEv = mockDoc.dispatchKeyDown({ key: 'Enter' });
    assert.strictEqual(insertRectEv.defaultPrevented, true, 'Enter on svg inserts rect');
    assert.strictEqual(btnWiden.disabled, false, 'resize buttons enabled when rect is selected');
    const initialRectEl = svg.children[0];
    const initialW = Number(initialRectEl.getAttribute('width'));
    const initialH = Number(initialRectEl.getAttribute('height'));
    assert.ok(initialW >= 24 && initialH >= 24, 'inserted rect has default size');

    // Keyboard resize nudging: Alt+ArrowRight (+1) and Shift+Alt+ArrowDown (+10)
    const altResize1 = mockDoc.dispatchKeyDown({ key: 'ArrowRight', altKey: true });
    assert.strictEqual(altResize1.defaultPrevented, true, 'Alt+ArrowRight resizes rect');
    assert.strictEqual(Number(svg.children[0].getAttribute('width')), initialW + 1, 'Alt+ArrowRight widens by 1px');

    const altResize2 = mockDoc.dispatchKeyDown({ key: 'ArrowDown', altKey: true, shiftKey: true });
    assert.strictEqual(altResize2.defaultPrevented, true, 'Shift+Alt+ArrowDown resizes rect');
    assert.strictEqual(Number(svg.children[0].getAttribute('height')), initialH + 10, 'Shift+Alt+ArrowDown increases height by 10px');

    // Single-pointer resize buttons in toolbar
    btnWiden.dispatch('click', {});
    assert.strictEqual(Number(svg.children[0].getAttribute('width')), initialW + 11, 'Widen button increases width by 10px');
    btnNarrow.dispatch('click', {});
    assert.strictEqual(Number(svg.children[0].getAttribute('width')), initialW + 1, 'Narrow button decreases width by 10px');
    btnTaller.dispatch('click', {});
    assert.strictEqual(Number(svg.children[0].getAttribute('height')), initialH + 20, 'Taller button increases height by 10px');
    btnShorter.dispatch('click', {});
    assert.strictEqual(Number(svg.children[0].getAttribute('height')), initialH + 10, 'Shorter button decreases height by 10px');

    // Undo reverts last resize button click
    const undoEv = mockDoc.dispatchKeyDown({ key: 'z', ctrlKey: true });
    assert.strictEqual(undoEv.defaultPrevented, true, 'Ctrl+Z undoes resize');
    assert.strictEqual(Number(svg.children[0].getAttribute('height')), initialH + 20, 'Undo restores previous height');

    // Insert a text shape via keyboard (Space on svg with text tool)
    btnText.dispatch('click');
    svg.focus();
    const insertTextEv = mockDoc.dispatchKeyDown({ key: ' ' });
    assert.strictEqual(insertTextEv.defaultPrevented, true, 'Space on svg with text tool opens text editor');
    const ta1 = stage.querySelectorAll('textarea')[0];
    assert.ok(ta1 && ta1.classList.contains('img-draw-text-editor'), 'text editor textarea created');
    assert.strictEqual(mockDoc.activeElement, ta1, 'text editor receives focus');

    // Escape in text editor cancels and restores focus to svg
    ta1.dispatch('keydown', { key: 'Escape' });
    assert.strictEqual(stage.querySelectorAll('textarea').length, 0, 'Escape removes text editor');
    assert.strictEqual(mockDoc.activeElement, svg, 'Escape in text editor restores focus to svg');

    // Open text editor again and commit with Ctrl+Enter -> restores focus to svg
    mockDoc.dispatchKeyDown({ key: 'Enter' });
    const ta2 = stage.querySelectorAll('textarea')[0];
    ta2.value = 'Note A';
    ta2.dispatch('keydown', { key: 'Enter', ctrlKey: true });
    assert.strictEqual(stage.querySelectorAll('textarea').length, 0, 'Ctrl+Enter removes text editor');
    assert.strictEqual(mockDoc.activeElement, svg, 'Ctrl+Enter commit restores focus to svg');
    assert.strictEqual(btnWiden.disabled, true, 'resize buttons disabled when text shape is selected');

    // Switch to select tool and test Tab / Shift+Tab bounded cycling (2 shapes: rect at 0, text at 1)
    btnSelect.dispatch('click');
    svg.focus();
    // Currently text (index 1, last shape) is selected -> forward Tab must NOT preventDefault (no keyboard trap!)
    const tabAtLast = mockDoc.dispatchKeyDown({ key: 'Tab' });
    assert.strictEqual(tabAtLast.defaultPrevented, false, 'Tab on last shape leaves svg without trapping focus');

    // Shift+Tab from index 1 selects index 0 (rect)
    const shiftTabToFirst = mockDoc.dispatchKeyDown({ key: 'Tab', shiftKey: true });
    assert.strictEqual(shiftTabToFirst.defaultPrevented, true, 'Shift+Tab selects previous shape');
    assert.strictEqual(btnWiden.disabled, false, 'rect is now selected so resize buttons are enabled');

    // Shift+Tab at index 0 must NOT preventDefault (no keyboard trap!)
    const shiftTabAtFirst = mockDoc.dispatchKeyDown({ key: 'Tab', shiftKey: true });
    assert.strictEqual(shiftTabAtFirst.defaultPrevented, false, 'Shift+Tab on first shape leaves svg without trapping focus');

    // Tab from index 0 selects index 1 (text)
    const tabToSecond = mockDoc.dispatchKeyDown({ key: 'Tab' });
    assert.strictEqual(tabToSecond.defaultPrevented, true, 'Tab advances to next shape');
    assert.strictEqual(btnWiden.disabled, true, 'text shape is now selected');

    // Enter on selected text shape opens text editor (keyboard equivalent of dblclick)
    const editTextEv = mockDoc.dispatchKeyDown({ key: 'Enter' });
    assert.strictEqual(editTextEv.defaultPrevented, true, 'Enter on selected text shape opens text editor');
    const ta3 = stage.querySelectorAll('textarea')[0];
    assert.strictEqual(ta3.value, 'Note A', 'text editor opens with existing text');
    ta3.value = 'Note B';
    // Blur without relatedTarget commits and restores focus to svg
    ta3.dispatch('blur', { relatedTarget: null });
    assert.strictEqual(mockDoc.activeElement, svg, 'blur commit without relatedTarget restores focus to svg');

    // Bracket cycling '[' and ']' wraps around
    const prevCycle = mockDoc.dispatchKeyDown({ key: '[' });
    assert.strictEqual(prevCycle.defaultPrevented, true, '[ cycles to previous shape');
    assert.strictEqual(btnWiden.disabled, false, '[ selected rect');
    const nextCycle = mockDoc.dispatchKeyDown({ key: ']' });
    assert.strictEqual(nextCycle.defaultPrevented, true, '] cycles to next shape');
    assert.strictEqual(btnWiden.disabled, true, '] selected text');

    // Escape deselects shape, then ArrowRight selects first shape when none selected
    mockDoc.dispatchKeyDown({ key: 'Escape' });
    const arrowSelect = mockDoc.dispatchKeyDown({ key: 'ArrowRight' });
    assert.strictEqual(arrowSelect.defaultPrevented, true, 'ArrowRight selects first shape when none selected');
    assert.strictEqual(btnWiden.disabled, false, 'ArrowRight selected rect');

    // Target scoping: event with e.target inside wrap is handled even if activeElement is null
    mockDoc.activeElement = null;
    const targetScopedEv = mockDoc.dispatchKeyDown({ key: ']', target: svg });
    assert.strictEqual(targetScopedEv.defaultPrevented, true, 'e.target inside wrap is handled');

    // Exit edit mode via Done button restores focus to btnDraw
    btnDone.focus();
    btnDone.dispatch('click');
    assert.strictEqual(wrap.classList.contains('is-editing'), false, 'Done exits edit mode');
    assert.strictEqual(mockDoc.activeElement, btnDraw, 'exitEditMode restores focus to btnDraw');
    assert.strictEqual(svg.getAttribute('tabindex'), null, 'exitEditMode removes tabindex from svg');
    assert.ok(lastSavedJson.includes('Note B'), 'edited text persisted on exit');

    // Cross-image copy/paste (and IME keyCode 229 + KeyV fallback)
    const root2 = createMockNode('div', mockDoc);
    const img2 = createMockNode('img', mockDoc);
    img2.dataset.localImagePath = 'copy-target.png';
    root2.appendChild(img2);
    let saved2 = '';
    ImageDraw.enhancePreviewImages(root2, {
      t: k => 'T:' + k,
      saveImageDrawing: (_p, json) => { saved2 = json; }
    });
    const wrap2 = root2.children[0];
    const svg2 = wrap2.children[0].children[1];
    const btnDraw2 = wrap2.children[0].children[2].children[0];

    // Copy selected shape from wrap1
    btnDraw.dispatch('click');
    mockDoc.dispatchKeyDown({ key: ']' }); // selects first shape
    const copyEv = mockDoc.dispatchKeyDown({ key: 'c', ctrlKey: true });
    assert.strictEqual(copyEv.defaultPrevented, true, 'Ctrl+C copies selected shape');
    wrap.querySelectorAll('button').find(b => b.getAttribute('aria-label') === 'T:imgDrawDone').dispatch('click');

    // Paste into wrap2 even with IME keyCode 229 and code='KeyV'
    btnDraw2.dispatch('click');
    const pasteEv = mockDoc.dispatchKeyDown({ key: 'Process', code: 'KeyV', keyCode: 229, ctrlKey: true });
    assert.strictEqual(pasteEv.defaultPrevented, true, 'Ctrl+V pastes copied shape into another image');
    assert.ok(svg2.querySelectorAll('rect').length + svg2.querySelectorAll('circle').length + svg2.querySelectorAll('ellipse').length + svg2.querySelectorAll('line').length + svg2.querySelectorAll('path').length + svg2.querySelectorAll('text').length >= 1, 'pasted shape rendered in wrap2');

    // Toolbar copy & paste icon buttons work for shapes as well
    const btnCopyWrap2 = wrap2.querySelectorAll('button').find(b => b.getAttribute('aria-label') === 'T:imgDrawCopy');
    const btnPasteWrap2 = wrap2.querySelectorAll('button').find(b => b.getAttribute('aria-label') === 'T:imgDrawPaste');
    assert.ok(btnCopyWrap2 && btnPasteWrap2, 'toolbar has both copy and paste icon buttons');
    assert.strictEqual(btnPasteWrap2.disabled, false, 'paste button is enabled when shapeClipboard is populated');
    btnCopyWrap2.dispatch('click');
    const countBeforeBtnPaste = svg2.children.length;
    btnPasteWrap2.dispatch('click');
    assert.ok(svg2.children.length > countBeforeBtnPaste, 'clicking toolbar paste button inserts copied shape');

    // Right-click context menu hooks (_imgDrawCopy / _imgDrawCut / _imgDrawPaste)
    const countBeforeHookPaste = svg2.children.length;
    assert.strictEqual(wrap2._imgDrawCopy(), true, '_imgDrawCopy copies selected shape');
    assert.strictEqual(wrap2._imgDrawPaste(), true, '_imgDrawPaste pastes copied shape');
    assert.ok(svg2.children.length > countBeforeHookPaste, '_imgDrawPaste renders pasted shape');

    const countBeforeCut = svg2.children.length;
    assert.strictEqual(wrap2._imgDrawCut(), true, '_imgDrawCut removes and copies selected shape');
    assert.ok(svg2.children.length < countBeforeCut, '_imgDrawCut removes cut shape from canvas');
    assert.strictEqual(wrap2._imgDrawPaste(), true, '_imgDrawPaste restores cut shape');
    assert.strictEqual(svg2.children.length, countBeforeCut, 'cut then paste restores shape count');

    wrap2.querySelectorAll('button').find(b => b.getAttribute('aria-label') === 'T:imgDrawDone').dispatch('click');
    assert.ok(saved2.length > 0, 'pasted shape persisted on wrap2 exit');
  } finally {
    global.document = prevDocument;
  }
}

// 18. Regression: pane-scoped flushActiveDrawings prunes detached controllers, avoids duplicate flushes, and detaches edit listeners
{
  const prevDoc = global.document;
  const prevWin = global.window;
  const { document: fakeDoc, FakeEl } = createFakeDom();
  const docListenerCounts = Object.create(null);
  const origDocAdd = fakeDoc.addEventListener.bind(fakeDoc);
  const origDocRemove = fakeDoc.removeEventListener.bind(fakeDoc);
  fakeDoc.addEventListener = (type, fn, cap) => {
    docListenerCounts[type] = (docListenerCounts[type] || 0) + 1;
    return origDocAdd(type, fn, cap);
  };
  fakeDoc.removeEventListener = (type, fn, cap) => {
    docListenerCounts[type] = Math.max(0, (docListenerCounts[type] || 0) - 1);
    return origDocRemove(type, fn, cap);
  };
  const winListenerCounts = Object.create(null);
  const fakeWin = {
    addEventListener: (type) => { winListenerCounts[type] = (winListenerCounts[type] || 0) + 1; },
    removeEventListener: (type) => { winListenerCounts[type] = Math.max(0, (winListenerCounts[type] || 0) - 1); }
  };
  global.document = fakeDoc;
  global.window = fakeWin;

  try {
    const baselineCount = ImageDraw._getActiveControllerCount();
    const pane = new FakeEl('div');

    // Simulate 50 preview renders of 5 images each, flushing pane on every render
    for (let renderIdx = 0; renderIdx < 50; renderIdx++) {
      // Detach previous wraps as preview innerHTML replacement does
      for (const oldWrap of pane.querySelectorAll('.img-draw-wrap')) {
        oldWrap.isConnected = false;
      }
      pane.childNodes.length = 0;
      await ImageDraw.flushActiveDrawings(pane);

      for (let i = 0; i < 5; i++) {
        const img = new FakeEl('img');
        img.dataset.localImagePath = `assets/r${renderIdx}_img${i}.png`;
        pane.appendChild(img);
      }
      ImageDraw.enhancePreviewImages(pane, {
        t,
        loadImageDrawing: () => Promise.resolve(null),
        saveImageDrawing: () => Promise.resolve(true)
      });
    }
    await ImageDraw.flushActiveDrawings(pane);
    assert.strictEqual(
      ImageDraw._getActiveControllerCount() - baselineCount,
      5,
      'pane-scoped flushActiveDrawings must prune detached controllers across repeated renders'
    );

    // Detach an editing wrap with a pending save -> flushActiveDrawings(pane) flushes once & detaches listeners
    const pendingSaves = [];
    for (const oldWrap of pane.querySelectorAll('.img-draw-wrap')) oldWrap.isConnected = false;
    pane.childNodes.length = 0;
    await ImageDraw.flushActiveDrawings(pane);

    const editImg = new FakeEl('img');
    editImg.dataset.localImagePath = 'assets/detached_edit.png';
    pane.appendChild(editImg);
    ImageDraw.enhancePreviewImages(pane, {
      t,
      loadImageDrawing: () => Promise.resolve(null),
      saveImageDrawing: (p, json) => {
        pendingSaves.push({ p, json });
        return Promise.resolve(true);
      }
    });
    const editWrap = pane.querySelector('.img-draw-wrap');
    editWrap.querySelector('.img-draw-hover').querySelectorAll('button')[0].click();
    assert.strictEqual(docListenerCounts.keydown, 1, 'keydown listener attached in edit mode');
    assert.strictEqual(winListenerCounts.resize, 1, 'resize listener attached in edit mode');
    const editSvg = editWrap.querySelector('.img-draw-svg');
    editSvg.dispatchEvent('pointerdown', { clientX: 10, clientY: 10, button: 0 });
    editSvg.dispatchEvent('pointermove', { clientX: 80, clientY: 60 });
    editSvg.dispatchEvent('pointerup', { clientX: 80, clientY: 60 });

    // Simulate wrap detaching from DOM before pane-scoped flush
    editWrap.isConnected = false;
    pane.removeChild(editWrap);
    await ImageDraw.flushActiveDrawings(pane);
    assert.strictEqual(pendingSaves.length, 1, 'detached wrap pending save must be flushed once');
    assert.strictEqual(docListenerCounts.keydown, 0, 'detached wrap keydown listener must be removed');
    assert.strictEqual(docListenerCounts.paste, 0, 'detached wrap paste listener must be removed');
    assert.strictEqual(winListenerCounts.resize, 0, 'detached wrap resize listener must be removed');
    assert.strictEqual(winListenerCounts.scroll, 0, 'detached wrap scroll listener must be removed');
    assert.strictEqual(ImageDraw._getActiveControllerCount() - baselineCount, 0, 'detached wrap controller must be pruned');

    // No duplicate flush when detached wrap is still inside root passed to flushActiveDrawings(root)
    const detachedRoot = new FakeEl('div');
    const dupImg = new FakeEl('img');
    dupImg.dataset.localImagePath = 'assets/no_dup_flush.png';
    detachedRoot.appendChild(dupImg);
    let dupSaveCount = 0;
    ImageDraw.enhancePreviewImages(detachedRoot, {
      t,
      loadImageDrawing: () => Promise.resolve(null),
      saveImageDrawing: () => { dupSaveCount++; return Promise.resolve(true); }
    });
    const dupWrap = detachedRoot.querySelector('.img-draw-wrap');
    dupWrap.querySelector('.img-draw-hover').querySelectorAll('button')[0].click();
    const dupSvg = dupWrap.querySelector('.img-draw-svg');
    dupSvg.dispatchEvent('pointerdown', { clientX: 15, clientY: 15, button: 0 });
    dupSvg.dispatchEvent('pointermove', { clientX: 65, clientY: 55 });
    dupSvg.dispatchEvent('pointerup', { clientX: 65, clientY: 55 });
    dupWrap.isConnected = false;
    await ImageDraw.flushActiveDrawings(detachedRoot);
    assert.strictEqual(dupSaveCount, 1, 'detached wrap inside root must not be flushed twice');
    assert.strictEqual(ImageDraw._getActiveControllerCount() - baselineCount, 0, 'detached wrap inside root must be pruned');
  } finally {
    global.document = prevDoc;
    global.window = prevWin;
  }
}

// 19. Regression: incremental SVG updates, zero post-mutation getBoundingClientRect, text fill toggle, z-order, fallback, and 80-step undo/redo parity
{
  const prevDoc = global.document;
  const prevWin = global.window;
  const { document: fakeDoc, FakeEl } = createFakeDom();
  const captureKeyDown = [];
  const origDocAdd = fakeDoc.addEventListener.bind(fakeDoc);
  const origDocRemove = fakeDoc.removeEventListener.bind(fakeDoc);
  fakeDoc.addEventListener = (type, fn, cap) => {
    if (type === 'keydown' && cap) captureKeyDown.push(fn);
    return origDocAdd(type, fn, cap);
  };
  fakeDoc.removeEventListener = (type, fn, cap) => {
    if (type === 'keydown' && cap) {
      const idx = captureKeyDown.indexOf(fn);
      if (idx !== -1) captureKeyDown.splice(idx, 1);
    }
    return origDocRemove(type, fn, cap);
  };
  fakeDoc.dispatchKeyDown = (opts) => {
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
    for (const fn of captureKeyDown.slice()) fn(evt);
    return evt;
  };
  // Provide contains on FakeEl so shouldHandleEditKeyDown works
  FakeEl.prototype.contains = function (other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  };
  let createNsCount = 0;
  const origCreateNs = fakeDoc.createElementNS.bind(fakeDoc);
  fakeDoc.createElementNS = (ns, tag) => {
    createNsCount++;
    return origCreateNs(ns, tag);
  };

  global.document = fakeDoc;
  global.window = { addEventListener() {}, removeEventListener() {} };

  try {
    const seedShapes = [];
    for (let i = 0; i < 25; i++) {
      seedShapes.push(ImageDraw.normalizeShape({
        id: 'rect_' + i,
        type: 'rect',
        x: 10 + (i % 5) * 20,
        y: 10 + Math.floor(i / 5) * 20,
        w: 30,
        h: 20,
        stroke: '#ef4444',
        fill: 'transparent',
        strokeWidth: 4
      }));
    }
    seedShapes.push(ImageDraw.normalizeShape({ id: 'ell_1', type: 'ellipse', x: 200, y: 20, w: 40, h: 30, stroke: '#3b82f6', strokeWidth: 4 }));
    seedShapes.push(ImageDraw.normalizeShape({ id: 'line_1', type: 'line', x1: 20, y1: 200, x2: 120, y2: 200, stroke: '#22c55e', strokeWidth: 4 }));
    seedShapes.push(ImageDraw.normalizeShape({ id: 'arr_1', type: 'arrow', x1: 20, y1: 230, x2: 120, y2: 230, stroke: '#eab308', strokeWidth: 4 }));
    seedShapes.push(ImageDraw.normalizeShape({ id: 'pen_1', type: 'pen', points: [[150, 200], [170, 210], [190, 205]], stroke: '#111827', strokeWidth: 4 }));
    seedShapes.push(ImageDraw.normalizeShape({ id: 'txt_1', type: 'text', x: 220, y: 120, text: 'Hello\nWorld', stroke: '#ef4444', fill: 'transparent', fontSize: 18 }));

    const initialJson = ImageDraw.serializeDrawing({ width: 400, height: 300, shapes: seedShapes });
    const root = new FakeEl('div');
    const img = new FakeEl('img');
    img.dataset.localImagePath = 'assets/incremental.png';
    root.appendChild(img);

    let lastSaved = '';
    ImageDraw.enhancePreviewImages(root, {
      t,
      loadImageDrawing: () => Promise.resolve(initialJson),
      saveImageDrawing: (_p, json) => { lastSaved = json; return Promise.resolve(true); }
    });
    await new Promise(r => setTimeout(r, 0));

    const wrap = root.querySelector('.img-draw-wrap');
    const svg = wrap.querySelector('.img-draw-svg');

    // Instrument SVG DOM mutation and layout read counters
    let removeChildCount = 0;
    let appendChildCount = 0;
    let insertBeforeCount = 0;
    let bcrCount = 0;
    let postMutationBcrCount = 0;
    let mutatedThisCycle = false;

    const origRemoveChild = svg.removeChild.bind(svg);
    const origAppendChild = svg.appendChild.bind(svg);
    const origInsertBefore = svg.insertBefore.bind(svg);
    const origSetAttr = svg.setAttribute.bind(svg);
    const origBcr = svg.getBoundingClientRect.bind(svg);

    svg.removeChild = (c) => { mutatedThisCycle = true; removeChildCount++; return origRemoveChild(c); };
    svg.appendChild = (c) => { mutatedThisCycle = true; appendChildCount++; return origAppendChild(c); };
    svg.insertBefore = (c, r) => { mutatedThisCycle = true; insertBeforeCount++; return origInsertBefore(c, r); };
    svg.setAttribute = (k, v) => { mutatedThisCycle = true; return origSetAttr(k, v); };
    svg.getBoundingClientRect = () => {
      bcrCount++;
      if (mutatedThisCycle) postMutationBcrCount++;
      return origBcr();
    };

    // Enter edit mode and select rect_0
    wrap.querySelector('.img-draw-hover').querySelectorAll('button')[0].click();
    svg.focus();
    fakeDoc.dispatchKeyDown({ key: ']', target: svg });

    const untouchedRefs = new Map();
    for (const ch of svg.childNodes) {
      const sid = ch.getAttribute('data-shape-id');
      if (sid && sid !== 'rect_0') untouchedRefs.set(sid, ch);
    }
    const selRectNodeBefore = svg.childNodes.find(c => c.getAttribute('data-shape-id') === 'rect_0');
    assert.ok(selRectNodeBefore, 'rect_0 SVG node must exist');

    // Reset counters and run 50 arrow-key nudges + Alt+Arrow resize nudges
    createNsCount = 0;
    removeChildCount = 0;
    appendChildCount = 0;
    insertBeforeCount = 0;
    bcrCount = 0;
    postMutationBcrCount = 0;

    for (let i = 0; i < 50; i++) {
      mutatedThisCycle = false;
      fakeDoc.dispatchKeyDown({ key: 'ArrowRight', target: svg });
    }
    assert.strictEqual(createNsCount, 0, 'arrow nudges must perform zero createElementNS calls');
    assert.strictEqual(removeChildCount, 0, 'arrow nudges must perform zero removeChild calls');
    assert.strictEqual(appendChildCount, 0, 'arrow nudges must perform zero appendChild calls');
    assert.strictEqual(insertBeforeCount, 0, 'arrow nudges must perform zero insertBefore calls');
    assert.strictEqual(postMutationBcrCount, 0, 'arrow nudges must perform zero post-mutation getBoundingClientRect calls');
    assert.strictEqual(bcrCount, 0, 'arrow nudges must reuse cachedMetrics with zero getBoundingClientRect calls');
    assert.strictEqual(
      svg.childNodes.find(c => c.getAttribute('data-shape-id') === 'rect_0'),
      selRectNodeBefore,
      'nudged shape SVG node must be reused in place'
    );
    assert.strictEqual(selRectNodeBefore.getAttribute('x'), '60', 'rect_0 x must be updated to 10 + 50 = 60');
    for (const [sid, prevNode] of untouchedRefs.entries()) {
      assert.strictEqual(
        svg.childNodes.find(c => c.getAttribute('data-shape-id') === sid),
        prevNode,
        `untouched shape ${sid} must retain exact SVG node reference`
      );
    }

    // 80-step undo/redo parity: push 35 more nudges (total 85 pushes > 80-entry cap -> 79 undo steps)
    for (let i = 0; i < 35; i++) {
      fakeDoc.dispatchKeyDown({ key: 'ArrowRight', target: svg });
    }
    assert.strictEqual(selRectNodeBefore.getAttribute('x'), '95', 'rect_0 x must be 10 + 85 = 95');

    let undoSteps = 0;
    for (let i = 0; i < 90; i++) {
      const beforeX = Number(selRectNodeBefore.getAttribute('x'));
      fakeDoc.dispatchKeyDown({ key: 'z', ctrlKey: true, target: svg });
      const afterX = Number(selRectNodeBefore.getAttribute('x'));
      if (afterX !== beforeX) {
        assert.strictEqual(afterX, beforeX - 1, 'each undo step must decrement x by 1');
        undoSteps++;
      }
    }
    assert.strictEqual(undoSteps, 79, '80-entry history stack must support exactly 79 undo steps');
    assert.strictEqual(selRectNodeBefore.getAttribute('x'), '16', 'after 79 undos from 95, x must be 16');

    let redoSteps = 0;
    for (let i = 0; i < 90; i++) {
      const beforeX = Number(selRectNodeBefore.getAttribute('x'));
      fakeDoc.dispatchKeyDown({ key: 'y', ctrlKey: true, target: svg });
      const afterX = Number(selRectNodeBefore.getAttribute('x'));
      if (afterX !== beforeX) {
        assert.strictEqual(afterX, beforeX + 1, 'each redo step must increment x by 1');
        redoSteps++;
      }
    }
    assert.strictEqual(redoSteps, 79, '80-entry history stack must support exactly 79 redo steps');
    assert.strictEqual(selRectNodeBefore.getAttribute('x'), '95', 'after 79 redos, x must return to 95');

    // Text shape fill toggle: transparent -> color inserts bg <rect> before <text>, color -> transparent removes bg <rect>
    fakeDoc.dispatchKeyDown({ key: '[', target: svg }); // wraps to last shape: txt_1
    const txtNodeBefore = svg.childNodes.find(c => c.getAttribute('data-shape-id') === 'txt_1' && c.tagName === 'TEXT');
    assert.ok(txtNodeBefore, 'txt_1 text element must exist');
    assert.strictEqual(
      svg.childNodes.filter(c => c.getAttribute('data-shape-id') === 'txt_1').length,
      1,
      'transparent text has only <text> node'
    );
    // Click a non-transparent fill swatch in toolbar
    const fillSwatches = wrap.querySelector('.img-draw-bar').querySelectorAll('.img-draw-swatch');
    const coloredFillSwatch = fillSwatches[fillSwatches.length - 1];
    coloredFillSwatch.click();
    const txtNodesFilled = svg.childNodes.filter(c => c.getAttribute('data-shape-id') === 'txt_1');
    assert.strictEqual(txtNodesFilled.length, 2, 'colored text fill must render bg <rect> and <text>');
    assert.strictEqual(txtNodesFilled[0].tagName, 'RECT', 'bg <rect> must precede <text>');
    assert.strictEqual(txtNodesFilled[1], txtNodeBefore, '<text> node must be reused in place');

    // Undo text fill change -> verifies applyStyle cloned shape and bg <rect> is removed cleanly
    fakeDoc.dispatchKeyDown({ key: 'z', ctrlKey: true, target: svg });
    const txtNodesAfterUndo = svg.childNodes.filter(c => c.getAttribute('data-shape-id') === 'txt_1');
    assert.strictEqual(txtNodesAfterUndo.length, 1, 'undoing text fill must remove bg <rect>');
    assert.strictEqual(txtNodesAfterUndo[0], txtNodeBefore, '<text> node remains reused after undo');

    // Z-order preservation on duplicate + undo + redo
    fakeDoc.dispatchKeyDown({ key: ']', target: svg }); // select rect_0
    fakeDoc.dispatchKeyDown({ key: 'd', ctrlKey: true, target: svg }); // duplicate rect_0 -> appended at end
    const shapeIdsAfterDup = svg.childNodes
      .filter(c => c.getAttribute('data-shape-id'))
      .map(c => c.getAttribute('data-shape-id'));
    assert.strictEqual(shapeIdsAfterDup[0], 'rect_0', 'first shape remains rect_0');
    const dupId = shapeIdsAfterDup[shapeIdsAfterDup.length - 1];
    assert.ok(dupId !== 'txt_1' && dupId !== 'rect_0', 'duplicated shape appears last in SVG order');
    fakeDoc.dispatchKeyDown({ key: 'z', ctrlKey: true, target: svg });
    assert.strictEqual(
      svg.childNodes.some(c => c.getAttribute('data-shape-id') === dupId),
      false,
      'undo removes duplicated shape node'
    );
    fakeDoc.dispatchKeyDown({ key: 'y', ctrlKey: true, target: svg });
    const shapeIdsAfterRedo = svg.childNodes
      .filter(c => c.getAttribute('data-shape-id'))
      .map(c => c.getAttribute('data-shape-id'));
    assert.strictEqual(shapeIdsAfterRedo[shapeIdsAfterRedo.length - 1], dupId, 'redo restores duplicated shape at exact z-order');

    // Fallback when getBoundingClientRect is missing or returns zero dimensions
    const rootFallback = new FakeEl('div');
    const imgFallback = new FakeEl('img');
    imgFallback.dataset.localImagePath = 'assets/zero_bcr.png';
    rootFallback.appendChild(imgFallback);
    ImageDraw.enhancePreviewImages(rootFallback, {
      t,
      loadImageDrawing: () => Promise.resolve(ImageDraw.serializeDrawing({
        width: 400, height: 300,
        shapes: [ImageDraw.normalizeShape({ id: 'r_fb', type: 'rect', x: 10, y: 10, w: 50, h: 40 })]
      })),
      saveImageDrawing: () => Promise.resolve(true)
    });
    await new Promise(r => setTimeout(r, 0));
    const wrapFb = rootFallback.querySelector('.img-draw-wrap');
    const svgFb = wrapFb.querySelector('.img-draw-svg');
    svgFb.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
    wrapFb.querySelector('.img-draw-hover').querySelectorAll('button')[0].click();
    svgFb.focus();
    fakeDoc.dispatchKeyDown({ key: ']', target: svgFb });
    const hitCirclesZero = svgFb.querySelectorAll('.img-draw-handle-hit');
    assert.strictEqual(hitCirclesZero.length, 4, 'zero-dimension rect still renders 4 handle hit circles');
    assert.strictEqual(hitCirclesZero[0].getAttribute('r'), '12', 'zero-dimension getBoundingClientRect falls back to scale 1 (hitR=12)');

    // Also test missing getBoundingClientRect
    svgFb.getBoundingClientRect = undefined;
    wrapFb.querySelector('.img-draw-bar').querySelectorAll('button').find(b => b.title === 'Done').click();
    wrapFb.querySelector('.img-draw-hover').querySelectorAll('button')[0].click();
    svgFb.focus();
    fakeDoc.dispatchKeyDown({ key: ']', target: svgFb });
    const hitCirclesMissing = svgFb.querySelectorAll('.img-draw-handle-hit');
    assert.strictEqual(hitCirclesMissing.length, 4, 'missing getBoundingClientRect still renders 4 handle hit circles');
    assert.strictEqual(hitCirclesMissing[0].getAttribute('r'), '12', 'missing getBoundingClientRect falls back to scale 1 (hitR=12)');

    // Clean up wraps from this test
    wrap.isConnected = false;
    wrapFb.isConnected = false;
    await ImageDraw.flushActiveDrawings(root);
    assert.ok(lastSaved !== undefined);

    // 14. exitActiveSession scopes to target root, commits text editor, clears chrome, and injects @media print hide rules
    {
      // Ensure clean state before test
      ImageDraw.exitActiveSession();
      assert.strictEqual(ImageDraw.exitActiveSession(), false, 'returns false cleanly when no session is active');

      const paneA = new FakeEl('div');
      const paneB = new FakeEl('div');
      const imgA = new FakeEl('img');
      imgA.dataset.localImagePath = 'assets/print_check.png';
      paneA.appendChild(imgA);

      const savedPayloads = [];
      ImageDraw.enhancePreviewImages(paneA, {
        t,
        loadImageDrawing: () => Promise.resolve(ImageDraw.serializeDrawing({
          width: 400, height: 300,
          shapes: [ImageDraw.normalizeShape({ id: 'rect_keep', type: 'rect', x: 10, y: 10, w: 60, h: 40 })]
        })),
        saveImageDrawing: (_p, json) => {
          savedPayloads.push(json);
          return Promise.resolve(true);
        }
      });
      await new Promise(r => setTimeout(r, 0));

      const styleEl = fakeDoc.getElementById('syki-img-draw-style');
      assert.ok(styleEl, 'injectStyles must create #syki-img-draw-style');
      assert.ok(styleEl.textContent.includes('@media print{'), 'injected styles must include @media print rule');
      for (const sel of ['.img-draw-bar', '.img-draw-hover', '.img-draw-local-tooltip', '.img-draw-text-editor', '.img-draw-error', '[data-selection-box]', '.img-draw-handle-hit', '.img-draw-handle']) {
        assert.ok(styleEl.textContent.includes(sel), 'injected @media print rule must include ' + sel);
      }

      const wrapA = paneA.querySelector('.img-draw-wrap');
      const svgA = wrapA.querySelector('.img-draw-svg');
      // Enter edit mode and select existing rect to verify .img-draw-handle class
      wrapA.querySelector('.img-draw-hover').querySelectorAll('button')[0].click();
      svgA.focus();
      fakeDoc.dispatchKeyDown({ key: ']', target: svgA });
      assert.strictEqual(svgA.querySelectorAll('.img-draw-handle').length, 4, 'visible handle circles must have class img-draw-handle');
      assert.ok(svgA.childNodes.some(c => c.getAttribute('data-selection-box') === '1'), 'selection box must exist while editing');

      // Open text editor without blurring
      const toolBtnsA = wrapA.querySelector('.img-draw-bar').querySelector('.img-draw-group').querySelectorAll('button');
      toolBtnsA[6].click();
      svgA.dispatchEvent('pointerdown', { clientX: 80, clientY: 90, button: 0 });
      const taA = wrapA.querySelector('.img-draw-text-editor');
      assert.ok(taA, 'text editor must be open before print');
      taA.value = 'Print label';

      // Exiting with another pane must NOT affect paneA's active session
      assert.strictEqual(ImageDraw.exitActiveSession(paneB), false, 'exitActiveSession(otherPane) must not exit session in paneA');
      assert.strictEqual(wrapA.classList.contains('is-editing'), true, 'paneA must remain in edit mode');
      assert.ok(wrapA.querySelector('.img-draw-bar'), 'toolbar must remain when another pane is targeted');
      assert.ok(wrapA.querySelector('.img-draw-text-editor'), 'text editor must remain when another pane is targeted');

      // Exiting with paneA commits text, closes toolbar and selection chrome, keeps SVG shapes
      assert.strictEqual(ImageDraw.exitActiveSession(paneA), true, 'exitActiveSession(paneA) must exit active session');
      assert.strictEqual(wrapA.classList.contains('is-editing'), false, 'is-editing class must be removed');
      assert.strictEqual(wrapA.querySelector('.img-draw-bar'), null, 'toolbar must be removed');
      assert.strictEqual(wrapA.querySelector('.img-draw-text-editor'), null, 'text editor must be committed and removed');
      assert.strictEqual(svgA.querySelectorAll('.img-draw-handle').length, 0, 'selection handles must be removed');
      assert.strictEqual(svgA.childNodes.some(c => c.getAttribute('data-selection-box') === '1'), false, 'selection box must be removed');
      assert.ok(svgA.childNodes.some(c => c.getAttribute('data-shape-id') === 'rect_keep'), 'existing SVG shape must remain visible');
      assert.ok(savedPayloads.some(j => j.includes('Print label')), 'committed text must be saved');

      // Second call returns false cleanly
      assert.strictEqual(ImageDraw.exitActiveSession(paneA), false, 'subsequent exitActiveSession returns false cleanly');

      wrapA.isConnected = false;
      await ImageDraw.flushActiveDrawings(paneA);
    }
  } finally {
    global.document = prevDoc;
    global.window = prevWin;
  }
}

  console.log('PASS: image_draw_test.js');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
