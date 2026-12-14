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
      assert.strictEqual(groups.length, 5, lang + ': 5 toolbar groups');
      const expectedGroupLabels = [
        t('imgDrawTools'),
        t('imgDrawStroke'),
        t('imgDrawFill'),
        t('imgDrawWidth'),
        t('imgDrawActions')
      ];
      groups.forEach((g, idx) => {
        assert.strictEqual(g.getAttribute('role'), 'group', lang + ': group ' + idx + ' role');
        assert.strictEqual(g.getAttribute('aria-label'), expectedGroupLabels[idx], lang + ': group ' + idx + ' label');
      });

      const seps = bar.children.filter(c => c.classList.contains('img-draw-sep'));
      assert.strictEqual(seps.length, 4, lang + ': 4 separators');
      seps.forEach(sep => assert.strictEqual(sep.getAttribute('aria-hidden'), 'true', lang + ': separator aria-hidden'));

      const [toolGroup, strokeGroup, fillGroup, widthGroup, actGroup] = groups;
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
      assert.strictEqual(actionButtons.length, 5);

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
      actionButtons[4].dispatch('click'); // Done
    }
  } finally {
    global.document = prevDocument;
  }
}

console.log('PASS: image_draw_test.js');
