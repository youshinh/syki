'use strict';

function createMockClassList(initial = []) {
  const classes = new Set(initial);
  return {
    add: (...cs) => cs.forEach((c) => classes.add(c)),
    remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (classes.has(c)) { classes.delete(c); return false; }
        classes.add(c);
        return true;
      }
      if (force) classes.add(c);
      else classes.delete(c);
      return !!force;
    },
    contains: (c) => classes.has(c),
  };
}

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
      String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) { classes.delete(c); return false; }
          classes.add(c);
          return true;
        }
        if (force) classes.add(c);
        else classes.delete(c);
        return !!force;
      },
      contains: (c) => classes.has(c),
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
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatch: (type, evt) => {
      const ev = Object.assign({
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
      }, evt || {});
      for (const fn of (listeners[type] || []).slice()) fn(ev);
      return ev;
    },
    focus: () => {
      doc.activeElement = node;
    },
    setRect: (r) => { rectBox = r; },
    getBoundingClientRect: () => rectBox,
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
  };
  return node;
}

function createSettingsControlHarness() {
  const docEls = Object.create(null);
  function makeControl(id, opts = {}) {
    const el = {
      id,
      tagName: (opts.tagName || 'INPUT').toUpperCase(),
      type: opts.type || 'text',
      value: opts.value || '',
      checked: !!opts.checked,
      disabled: false,
      dataset: {},
      focused: false,
      classList: createMockClassList(opts.classes || []),
      addEventListener: () => {},
      focus() { this.focused = true; },
      querySelector: () => null,
      querySelectorAll: () => [],
      contains: () => false,
      closest: () => null,
    };
    docEls[id] = el;
    return el;
  }
  const settingsModal = makeControl('settings-modal', { tagName: 'DIV', type: '', classes: ['hidden'] });
  const document = {
    getElementById: (id) => docEls[id] || null,
    activeElement: null,
  };
  return { docEls, document, makeControl, settingsModal };
}

module.exports = {
  createMockClassList,
  createMockNode,
  createSettingsControlHarness,
};
