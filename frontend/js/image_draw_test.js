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
  } finally {
    global.document = prevDocument;
  }
}

console.log('PASS: image_draw_test.js');
