'use strict';

function createMockClassList(initial = [], opts = {}) {
  const classes = initial instanceof Set
    ? new Set(initial)
    : new Set(Array.isArray(initial) ? initial : String(initial || '').split(/\s+/).filter(Boolean));
  const notify = opts && typeof opts.onChange === 'function' ? opts.onChange : null;
  return {
    _set: classes,
    add: (...cs) => cs.forEach((c) => {
      if (c) {
        classes.add(c);
        if (notify) notify(classes, 'add', c);
      }
    }),
    remove: (...cs) => cs.forEach((c) => {
      classes.delete(c);
      if (notify) notify(classes, 'remove', c);
    }),
    toggle: (c, force) => {
      let next;
      if (force === undefined) {
        if (classes.has(c)) { classes.delete(c); next = false; }
        else { classes.add(c); next = true; }
      } else {
        if (force) classes.add(c);
        else classes.delete(c);
        next = !!force;
      }
      if (notify) notify(classes, 'toggle', c);
      return next;
    },
    contains: (c) => classes.has(c),
    toArray: () => Array.from(classes),
  };
}

function splitSelectorOutsideBrackets(raw, delimiter) {
  const out = [];
  let cur = '';
  let sq = 0;
  let paren = 0;
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        cur += raw[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[') sq++;
    else if (ch === ']' && sq > 0) sq--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    if (sq === 0 && paren === 0 && ch === delimiter) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tokenizeComplexSelector(sel) {
  const tokens = [];
  let cur = '';
  let pendingComb = null;
  let sq = 0;
  let paren = 0;
  let quote = null;
  const s = sel.trim();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < s.length) {
        cur += s[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[') sq++;
    else if (ch === ']' && sq > 0) sq--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    if (sq === 0 && paren === 0) {
      if (ch === '>') {
        if (cur) {
          tokens.push({ sel: cur, comb: pendingComb });
          cur = '';
        }
        pendingComb = '>';
        continue;
      }
      if (/\s/.test(ch)) {
        if (cur) {
          tokens.push({ sel: cur, comb: pendingComb });
          cur = '';
          pendingComb = ' ';
        }
        continue;
      }
    }
    cur += ch;
  }
  if (cur) tokens.push({ sel: cur, comb: pendingComb });
  return tokens;
}

function matchesCompoundSelector(node, sel) {
  if (!node || !sel) return false;
  let remaining = sel.trim();
  if (!remaining) return false;

  // Pseudo-classes like :not([disabled]) or :not(.hidden) or :not([tabindex="-1"])
  const notRe = /:not\(([^)]+)\)/g;
  let nm;
  while ((nm = notRe.exec(remaining))) {
    const inner = nm[1].trim();
    if (inner === '[disabled]' && node.disabled) return false;
    if (inner.startsWith('.') && node.classList && node.classList.contains(inner.slice(1))) return false;
    if (inner.startsWith('[') && matchesCompoundSelector(node, inner)) return false;
  }
  remaining = remaining.replace(notRe, '');

  // Attribute selector(s): [attr] or [attr="val"] or [attr='val']
  const attrRe = /\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let am;
  while ((am = attrRe.exec(remaining))) {
    const attrName = am[1].trim();
    const wantVal = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : am[4]);
    const actual = typeof node.getAttribute === 'function' ? node.getAttribute(attrName) : null;
    if (wantVal === undefined) {
      if (actual === null || actual === undefined) return false;
    } else if (actual !== wantVal) {
      return false;
    }
  }
  remaining = remaining.replace(attrRe, '');

  // ID selector: #id
  const idMatch = remaining.match(/#([A-Za-z0-9_-]+)/);
  if (idMatch) {
    if (node.id !== idMatch[1]) return false;
    remaining = remaining.replace(/#[A-Za-z0-9_-]+/g, '');
  }

  // Class selectors: .a.b
  const clsMatches = remaining.match(/\.([A-Za-z0-9_-]+)/g);
  if (clsMatches) {
    for (const cm of clsMatches) {
      const cls = cm.slice(1);
      const hasCls = (node.classList && typeof node.classList.contains === 'function' && node.classList.contains(cls))
        || String(node.className || '').split(/\s+/).includes(cls);
      if (!hasCls) return false;
    }
    remaining = remaining.replace(/\.[A-Za-z0-9_-]+/g, '');
  }

  // Tag selector
  const tag = remaining.trim();
  if (tag && tag !== '*') {
    if (String(node.tagName || '').toUpperCase() !== tag.toUpperCase()) return false;
  }

  return true;
}

function matchComplexTokens(node, tokens, idx) {
  if (!node || !matchesCompoundSelector(node, tokens[idx].sel)) return false;
  if (idx === 0) return true;
  const comb = tokens[idx].comb;
  if (comb === '>') {
    return matchComplexTokens(node.parentElement || node.parentNode, tokens, idx - 1);
  }
  let cur = node.parentElement || node.parentNode;
  while (cur) {
    if (matchComplexTokens(cur, tokens, idx - 1)) return true;
    cur = cur.parentElement || cur.parentNode;
  }
  return false;
}

function matchesSimpleSelector(node, rawSelector) {
  if (!node || !rawSelector) return false;
  const parts = splitSelectorOutsideBrackets(String(rawSelector), ',');
  for (const part of parts) {
    const tokens = tokenizeComplexSelector(part);
    if (tokens.length === 0) continue;
    if (matchComplexTokens(node, tokens, tokens.length - 1)) return true;
  }
  return false;
}

function createMockNode(tag, doc, opts = {}) {
  const attrs = Object.create(null);
  const initialClasses = Array.isArray(opts.classes)
    ? opts.classes
    : (typeof opts.className === 'string' ? opts.className.split(/\s+/).filter(Boolean) : []);
  const classes = new Set(initialClasses);
  const listeners = Object.create(null);
  const handlers = Object.create(null);
  const counters = opts.counters || null;
  let rectBox = opts.rect || { left: 0, top: 0, width: 400, height: 300 };
  let innerHtmlValue = '';
  let textContentValue = typeof opts.textContent === 'string' ? opts.textContent : '';
  const children = [];

  const node = {
    tagName: opts.namespaceURI ? String(tag) : String(tag || 'DIV').toUpperCase(),
    tag: String(tag || 'div').toLowerCase(),
    namespaceURI: opts.namespaceURI || null,
    id: opts.id || '',
    parentNode: null,
    get parentElement() { return node.parentNode; },
    set parentElement(v) { node.parentNode = v; },
    ownerDocument: doc || null,
    children,
    get childNodes() { return node.children; },
    set childNodes(v) {
      node.children.length = 0;
      if (Array.isArray(v)) {
        for (const c of v) {
          if (c && typeof c === 'object') c.parentNode = node;
          node.children.push(c);
        }
      }
    },
    options: [],
    attrs,
    listeners,
    handlers,
    dataset: Object.create(null),
    style: Object.defineProperties(Object.create(null), {
      setProperty: { value(k, v) { this[k] = String(v); }, writable: true, configurable: true },
      removeProperty: { value(k) { const prev = this[k] || ''; delete this[k]; return prev; }, writable: true, configurable: true },
      getPropertyValue: { value(k) { return this[k] || ''; }, writable: true, configurable: true },
    }),
    isConnected: true,
    complete: true,
    naturalWidth: 400,
    naturalHeight: 300,
    clientWidth: 400,
    clientHeight: 300,
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    checked: false,
    type: opts.type || '',
    title: '',
    placeholder: '',
    get textContent() {
      if (opts.aggregateTextContent && node.children.length > 0) {
        return textContentValue + node.children.map((c) => (c && c.textContent) || '').join('');
      }
      return textContentValue;
    },
    set textContent(v) {
      textContentValue = String(v == null ? '' : v);
      if (opts.clearChildrenOnTextContent || typeof opts.onSetTextContent === 'function') {
        for (const ch of node.children) {
          if (ch && typeof ch === 'object') ch.parentNode = null;
        }
        node.children.length = 0;
        node.options.length = 0;
      }
      if (typeof opts.onSetTextContent === 'function') {
        opts.onSetTextContent(textContentValue, node);
      }
    },
    disabled: false,
    hidden: false,
    open: !!opts.open,
    clicked: 0,
    focused: 0,
    get firstChild() { return node.children[0] || null; },
    get lastChild() { return node.children[node.children.length - 1] || null; },
    get innerHTML() { return innerHtmlValue; },
    set innerHTML(v) {
      innerHtmlValue = String(v == null ? '' : v);
      if (innerHtmlValue === '') {
        for (const ch of node.children) {
          if (ch && typeof ch === 'object') ch.parentNode = null;
        }
        node.children.length = 0;
        node.options.length = 0;
      }
    },
    get className() { return Array.from(classes).join(' '); },
    set className(v) {
      classes.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    classList: {
      _set: classes,
      add: (...cs) => cs.forEach((c) => { if (c) classes.add(c); }),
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
      toArray: () => Array.from(classes),
    },
    setAttribute: (k, v) => {
      if (counters && typeof counters.setAttribute === 'number') counters.setAttribute++;
      if (typeof opts.onSetAttribute === 'function') opts.onSetAttribute(k, v, node);
      attrs[k] = String(v);
      if (k === 'class') node.className = v;
      if (k === 'id') node.id = String(v);
    },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    hasAttribute: (k) => (k in attrs),
    removeAttribute: (k) => {
      if (counters && typeof counters.removeAttribute === 'number') counters.removeAttribute++;
      delete attrs[k];
      if (k === 'class') node.className = '';
    },
    appendChild: (child) => {
      if (counters && typeof counters.appendChild === 'number') counters.appendChild++;
      if (child && child._isFragment && Array.isArray(child.children)) {
        const items = child.children.slice();
        child.children.length = 0;
        for (const item of items) node.appendChild(item);
        return child;
      }
      if (child && child.parentNode && typeof child.parentNode.removeChild === 'function') {
        child.parentNode.removeChild(child);
      }
      if (child && typeof child === 'object') child.parentNode = node;
      node.children.push(child);
      if (node.tagName === 'SELECT' || (child && child.tagName === 'OPTION')) {
        node.options.push(child);
      }
      return child;
    },
    insertBefore: (child, ref) => {
      if (child && child.parentNode && typeof child.parentNode.removeChild === 'function') {
        child.parentNode.removeChild(child);
      }
      if (child && typeof child === 'object') child.parentNode = node;
      const idx = ref ? node.children.indexOf(ref) : -1;
      if (idx === -1) node.children.push(child);
      else node.children.splice(idx, 0, child);
      return child;
    },
    removeChild: (child) => {
      if (counters && typeof counters.removeChild === 'number') counters.removeChild++;
      if (typeof opts.onRemoveChild === 'function') opts.onRemoveChild(child, node);
      const idx = node.children.indexOf(child);
      if (idx !== -1) {
        node.children.splice(idx, 1);
        if (child && typeof child === 'object') child.parentNode = null;
      }
      const optIdx = node.options.indexOf(child);
      if (optIdx !== -1) node.options.splice(optIdx, 1);
      return child;
    },
    replaceChildren: (...newChildren) => {
      for (const ch of node.children) {
        if (ch && typeof ch === 'object') ch.parentNode = null;
      }
      node.children.length = 0;
      node.options.length = 0;
      for (const ch of newChildren) {
        node.appendChild(ch);
      }
    },
    remove: (idx) => {
      if (typeof idx === 'number') {
        const removed = node.options.splice(idx, 1)[0];
        if (removed) {
          const ci = node.children.indexOf(removed);
          if (ci !== -1) node.children.splice(ci, 1);
          if (typeof removed === 'object') removed.parentNode = null;
        }
        return;
      }
      if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
        node.parentNode.removeChild(node);
      }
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
      let cur = node;
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector: (sel) => {
      function walk(cur) {
        for (const ch of cur.children) {
          if (matchesSimpleSelector(ch, sel)) return ch;
          const hit = walk(ch);
          if (hit) return hit;
        }
        return null;
      }
      return walk(node);
    },
    querySelectorAll: (sel) => {
      const out = [];
      function walk(cur) {
        for (const ch of cur.children) {
          if (matchesSimpleSelector(ch, sel)) out.push(ch);
          walk(ch);
        }
      }
      walk(node);
      return out;
    },
    addEventListener: (type, fn) => {
      if (counters && typeof counters.addEventListener === 'number') counters.addEventListener++;
      (listeners[type] = listeners[type] || []).push(fn);
      handlers[type] = fn;
    },
    removeEventListener: (type, fn) => {
      if (counters && typeof counters.removeEventListener === 'number') counters.removeEventListener++;
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
      if (handlers[type] === fn) delete handlers[type];
    },
    dispatch: (type, evt) => {
      const ev = Object.assign({
        type,
        target: node,
        currentTarget: node,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
      }, evt || {});
      for (const fn of (listeners[type] || []).slice()) fn(ev);
      return ev;
    },
    dispatchEvent: (evOrType, evt) => {
      if (typeof evOrType === 'string') {
        return node.dispatch(evOrType, evt);
      }
      const ev = evOrType && typeof evOrType === 'object' ? evOrType : { type: String(evOrType || '') };
      if (!ev.target) ev.target = node;
      if (typeof ev.preventDefault !== 'function') {
        ev.defaultPrevented = false;
        ev.preventDefault = function () { this.defaultPrevented = true; };
      }
      if (typeof ev.stopPropagation !== 'function') {
        ev.propagationStopped = false;
        ev.stopPropagation = function () { this.propagationStopped = true; };
      }
      for (const fn of (listeners[ev.type] || []).slice()) fn(ev);
      return !ev.defaultPrevented;
    },
    onclick: null,
    click: () => {
      node.clicked++;
      if (opts.focusOnClick && doc) doc.activeElement = node;
      const results = [];
      if (typeof node.onclick === 'function') results.push(node.onclick());
      for (const fn of (listeners.click || []).slice()) {
        results.push(fn({
          type: 'click',
          target: node,
          currentTarget: node,
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; },
        }));
      }
      if (results.length === 1) return results[0];
      if (results.some((r) => r && typeof r.then === 'function')) return Promise.all(results);
      return results;
    },
    setSelectionRange: (start, end) => {
      node.selectionStart = start;
      node.selectionEnd = end;
    },
    focus: () => {
      node.focused++;
      if (doc) doc.activeElement = node;
      if (typeof opts.onFocus === 'function') opts.onFocus(node);
    },
    blur: () => {
      if (doc && doc.activeElement === node) doc.activeElement = null;
    },
    setRect: (r) => { rectBox = r; },
    getBoundingClientRect: () => {
      if (counters && typeof counters.getBoundingClientRect === 'number') counters.getBoundingClientRect++;
      return typeof rectBox === 'function' ? rectBox(node) : Object.assign({}, rectBox);
    },
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
  };

  if (opts.attrs && typeof opts.attrs === 'object') {
    for (const [k, v] of Object.entries(opts.attrs)) {
      attrs[k] = String(v);
    }
  }
  if (opts.props && typeof opts.props === 'object') {
    Object.assign(node, opts.props);
  }
  return node;
}

function createMockDocument(opts = {}) {
  const byId = Object.create(null);
  const listeners = Object.create(null);
  const nodeOpts = opts.nodeOpts || {};
  const counters = opts.counters || null;
  const resolveNodeOpts = (tag, ns) => {
    const base = typeof nodeOpts === 'function' ? nodeOpts(tag, ns) : nodeOpts;
    if (counters && (!base || !base.counters)) return Object.assign({}, base, { counters });
    return base;
  };
  const doc = {
    els: byId,
    listeners,
    activeElement: null,
    head: null,
    body: null,
    registerElement: (id, el) => {
      if (el) {
        el.id = id;
        byId[id] = el;
      }
      return el;
    },
    getElementById: (id) => byId[id] || null,
    createElement: (tag) => {
      if (counters && typeof counters.createElement === 'number') counters.createElement++;
      const el = createMockNode(tag, doc, resolveNodeOpts(tag, null));
      if (typeof opts.onCreateElement === 'function') opts.onCreateElement(el, tag, null);
      return el;
    },
    createElementNS: (ns, tag) => {
      if (counters && typeof counters.createElementNS === 'number') counters.createElementNS++;
      const base = resolveNodeOpts(tag, ns);
      const el = createMockNode(tag, doc, Object.assign({}, base, { namespaceURI: ns }));
      if (typeof opts.onCreateElement === 'function') opts.onCreateElement(el, tag, ns);
      return el;
    },
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(c) { this.children.push(c); return c; },
    }),
    createTextNode: (text) => ({
      nodeType: 3,
      textContent: String(text == null ? '' : text),
      parentNode: null,
    }),
    addEventListener: (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    removeEventListener: (type, fn) => {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatch: (type, evt) => {
      const ev = Object.assign({
        type,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
      }, evt || {});
      for (const fn of (listeners[type] || []).slice()) fn(ev);
      return ev;
    },
    querySelector: (sel) => (doc.body ? doc.body.querySelector(sel) : null),
    querySelectorAll: (sel) => (doc.body ? doc.body.querySelectorAll(sel) : []),
  };
  doc.head = createMockNode('head', doc, resolveNodeOpts('head', null));
  doc.body = createMockNode('body', doc, resolveNodeOpts('body', null));
  return doc;
}

class FakeEvent {
  constructor(type, init) {
    this.type = type;
    Object.assign(this, init || {});
  }
}

class FakeInputEvent extends FakeEvent {}

function createMockTextarea(opts) {
  const cfg = opts || {};
  const seen = [];
  const handlers = [];
  const rangeCalls = [];
  const ed = {
    value: typeof cfg.value === 'string' ? cfg.value : '',
    selectionStart: typeof cfg.selectionStart === 'number' ? cfg.selectionStart : 0,
    selectionEnd: typeof cfg.selectionEnd === 'number' ? cfg.selectionEnd : 0,
    selectionDirection: cfg.selectionDirection || 'none',
    scrollTop: typeof cfg.scrollTop === 'number' ? cfg.scrollTop : 0,
    disabled: !!cfg.disabled,
    readOnly: !!cfg.readOnly,
    seen,
    handlers,
    rangeCalls,
    focus() {},
    blur() {},
    addEventListener(type, fn, capture) {
      if (type === 'input') handlers.push({ fn, capture });
    },
    removeEventListener(type, fn) {
      const i = handlers.findIndex((h) => h.fn === fn);
      if (i >= 0) handlers.splice(i, 1);
    },
    dispatchEvent(ev) {
      seen.push(ev);
      handlers.slice().forEach((h) => h.fn(ev));
      return true;
    },
  };
  if (cfg.withSetRangeText !== false) {
    ed.setRangeText = function (replacement, start, end, selectMode) {
      rangeCalls.push({ replacement, start, end, selectMode });
      if (typeof cfg.onSetRangeText === 'function') cfg.onSetRangeText(replacement, start, end, selectMode);
      ed.value = ed.value.slice(0, start) + replacement + ed.value.slice(end);
      const caret = start + replacement.length;
      if (selectMode === 'select') {
        ed.selectionStart = start;
        ed.selectionEnd = caret;
      } else if (selectMode === 'start') {
        ed.selectionStart = start;
        ed.selectionEnd = start;
      } else {
        ed.selectionStart = caret;
        ed.selectionEnd = caret;
      }
    };
  }
  if (cfg.withSetSelectionRange !== false) {
    ed.setSelectionRange = function (start, end) {
      ed.selectionStart = start;
      ed.selectionEnd = end;
    };
  }
  return ed;
}

function createMockControl(opts = {}) {
  const initialClasses = Array.isArray(opts) ? opts : (opts.classes || []);
  const cfg = Array.isArray(opts) ? {} : (opts || {});
  return {
    id: cfg.id || '',
    tagName: (cfg.tagName || 'INPUT').toUpperCase(),
    type: cfg.type !== undefined ? cfg.type : 'text',
    value: cfg.value || '',
    checked: !!cfg.checked,
    disabled: !!cfg.disabled,
    textContent: cfg.textContent || '',
    dataset: {},
    focused: false,
    classList: createMockClassList(initialClasses),
    addEventListener: () => {},
    focus() { this.focused = true; },
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    closest: () => null,
  };
}

function createSettingsControlHarness() {
  const docEls = Object.create(null);
  function makeControl(id, opts = {}) {
    const el = createMockControl(Object.assign({ id }, opts));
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

function createToastDomFixture(opts = {}) {
  const textSetCounts = new WeakMap();
  const nodeOpts = {
    clearChildrenOnTextContent: true,
    focusOnClick: true,
    onSetTextContent: (val, node) => {
      textSetCounts.set(node, (textSetCounts.get(node) || 0) + 1);
      if (typeof node._onTextSet === 'function') node._onTextSet(val, node);
      if (typeof opts.onSetTextContent === 'function') opts.onSetTextContent(val, node);
    },
    onFocus: typeof opts.onFocus === 'function' ? opts.onFocus : undefined,
  };
  const doc = createMockDocument({
    nodeOpts,
    onCreateElement: (el) => {
      Object.defineProperty(el, 'textSetCount', {
        get: () => textSetCounts.get(el) || 0,
        enumerable: true,
        configurable: true,
      });
    },
  });
  doc.documentElement = doc.createElement('html');

  const createRegistered = (tag, id) => {
    const el = doc.createElement(tag);
    if (id) doc.registerElement(id, el);
    return el;
  };

  const editorEl = createRegistered('textarea', 'editor');
  const statMessage = createRegistered('span', 'stat-message');
  statMessage.setAttribute('role', 'status');
  statMessage.setAttribute('aria-live', 'polite');

  const floatingToast = createRegistered('div', 'floating-toast');
  floatingToast.classList.add('hidden');
  floatingToast.setAttribute('aria-hidden', 'true');

  const extras = Object.create(null);
  if (opts.extraElements && typeof opts.extraElements === 'object') {
    for (const [id, tag] of Object.entries(opts.extraElements)) {
      extras[id] = createRegistered(tag, id);
    }
  }

  doc.activeElement = opts.initialActiveElementId
    ? (doc.getElementById(opts.initialActiveElementId) || editorEl)
    : editorEl;

  return {
    doc,
    body: doc.body,
    documentElement: doc.documentElement,
    editorEl,
    statMessage,
    floatingToast,
    extras,
    createElement: (tag, id) => createRegistered(tag, id),
  };
}

module.exports = {
  FakeEvent,
  FakeInputEvent,
  createMockClassList,
  createMockControl,
  createMockDocument,
  createMockNode,
  createMockTextarea,
  createSettingsControlHarness,
  createToastDomFixture,
  matchesSimpleSelector,
};
