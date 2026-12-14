// Unit tests for mermaid_tone.js: tone choice, the Mermaid configuration behind each tone, and the
// card decoration (with a tiny fake DOM; the real look is checked in a browser).
const assert = require('assert');

global.window = global;
const MT = require('./mermaid_tone.js');

(function testNormalizeTone() {
  assert.deepStrictEqual(MT.TONES, ['auto', 'dark', 'light', 'neutral', 'forest']);
  for (const t of MT.TONES) assert.strictEqual(MT.normalizeTone(t), t, 'the four tones of before are kept, and auto is new');
  assert.strictEqual(MT.normalizeTone(undefined), 'auto', 'no setting yet follows the look (the dark tone on the ink look the app always had)');
  assert.strictEqual(MT.normalizeTone(''), 'auto');
  assert.strictEqual(MT.normalizeTone('sepia'), 'auto', 'a value from a newer or older version falls back');
  assert.strictEqual(MT.normalizeTone(null), 'auto');
})();

(function testResolveTone() {
  assert.strictEqual(MT.resolveTone('auto', 'ink'), 'dark');
  assert.strictEqual(MT.resolveTone('auto', 'paper'), 'light', 'on paper the default tone is a light diagram');
  assert.strictEqual(MT.resolveTone('auto'), 'dark', 'no look given counts as ink');
  assert.strictEqual(MT.resolveTone(undefined, 'paper'), 'light');
  for (const t of ['dark', 'light', 'neutral', 'forest']) {
    assert.strictEqual(MT.resolveTone(t, 'ink'), t, t + ' is a fixed tone on ink');
    assert.strictEqual(MT.resolveTone(t, 'paper'), t, t + ' is a fixed tone on paper');
  }
})();

(function testToneToSave() {
  // a config saved before 'auto' existed holds 'dark'; switching to paper with the select untouched means "follow the look"
  assert.strictEqual(MT.toneToSave('dark', 'dark', 'ink', 'paper'), 'auto');
  assert.strictEqual(MT.toneToSave('dark', 'dark', 'ink', 'ink'), 'dark', 'no change of look: what the select says');
  assert.strictEqual(MT.toneToSave('dark', 'dark', 'paper', 'paper'), 'dark', 'a person who picked Dark on paper keeps it');
  assert.strictEqual(MT.toneToSave('dark', 'dark', 'paper', 'ink'), 'dark');
  assert.strictEqual(MT.toneToSave('light', 'dark', 'ink', 'paper'), 'light', 'a tone the person chose in this dialog is kept');
  assert.strictEqual(MT.toneToSave('forest', 'forest', 'ink', 'paper'), 'forest');
  assert.strictEqual(MT.toneToSave('auto', 'auto', 'ink', 'paper'), 'auto');
  assert.strictEqual(MT.toneToSave('dark', 'light', 'ink', 'paper'), 'dark', 'dark chosen now, after something else was saved, is a choice');
  assert.strictEqual(MT.toneToSave('bogus', 'dark', 'ink', 'paper'), 'auto');
  assert.strictEqual(MT.toneToSave(undefined, undefined, 'ink', 'paper'), 'auto');
})();

(function testFlip() {
  assert.strictEqual(MT.flipTone('dark'), 'light');
  assert.strictEqual(MT.flipTone('light'), 'dark');
  assert.strictEqual(MT.flipTone('neutral'), 'dark', 'a light tone flips back to dark');
  assert.strictEqual(MT.flipTone('forest'), 'dark');
  assert.strictEqual(MT.flipTone(undefined), 'light', 'auto on ink is dark, so it flips to light');
  assert.strictEqual(MT.flipTone('auto', 'ink'), 'light');
  assert.strictEqual(MT.flipTone('auto', 'paper'), 'dark', 'auto on paper is light, so it flips to dark');
})();

(function testMermaidConfig() {
  const dark = MT.mermaidConfig('dark');
  assert.strictEqual(dark.theme, 'dark');
  assert.strictEqual(dark.startOnLoad, false);
  assert.strictEqual(dark.securityLevel, 'strict', 'the security level must never depend on the tone');
  assert.deepStrictEqual(dark.themeVariables, { darkMode: true }, 'without a page to read the tokens from, Mermaid keeps its own dark colors');
  // the three colors come from the page's tokens (app.js: readMermaidPalette), values as the card has them on the ink look
  const palette = { background: '#252526', primary: '#007acc', text: '#d4d4d4' };
  assert.deepStrictEqual(MT.mermaidConfig('dark', palette).themeVariables, {
    darkMode: true, background: '#252526', primaryColor: '#007acc', textColor: '#d4d4d4'
  }, 'the dark tone is the configuration the app has always used');
  assert.deepStrictEqual(Object.keys(MT.mermaidConfig('dark', palette).themeVariables), ['darkMode', 'background', 'primaryColor', 'textColor']);
  assert.deepStrictEqual(MT.mermaidConfig('auto', palette, 'ink'), MT.mermaidConfig('dark', palette), 'auto on ink is the dark tone');
  assert.strictEqual(MT.mermaidConfig('auto', palette, 'paper').theme, 'default', 'auto on paper is the light tone');
  assert.strictEqual(MT.mermaidConfig('auto', palette, 'paper').themeVariables, undefined);
  assert.strictEqual(MT.mermaidConfig('dark', palette, 'paper').theme, 'dark', 'an explicit dark tone stays dark on paper');
  assert.strictEqual(MT.mermaidConfig('light').theme, 'default');
  assert.strictEqual(MT.mermaidConfig('neutral').theme, 'neutral');
  assert.strictEqual(MT.mermaidConfig('forest').theme, 'forest');
  for (const t of ['light', 'neutral', 'forest']) {
    const c = MT.mermaidConfig(t);
    assert.strictEqual(c.themeVariables, undefined, t + ': no dark overrides on a light tone');
    assert.strictEqual(c.securityLevel, 'strict');
    assert.strictEqual(c.startOnLoad, false);
  }
  assert.strictEqual(MT.mermaidConfig('bogus').theme, 'dark', 'a bogus tone is auto, which is dark on the default (ink) look');
})();

(function testCardClasses() {
  assert.deepStrictEqual(MT.cardClasses('light'), ['mermaid-card', 'tone-light']);
  assert.deepStrictEqual(MT.cardClasses('nope'), ['mermaid-card', 'tone-dark']);
  assert.deepStrictEqual(MT.cardClasses('auto', 'paper'), ['mermaid-card', 'tone-light'], 'the card carries the tone that is drawn, never "auto" (print_preview.js looks for tone-dark)');
  assert.deepStrictEqual(MT.cardClasses('auto', 'ink'), ['mermaid-card', 'tone-dark']);
})();

(function testDecorate() {
  function makeFakeDom() {
    const docListeners = {};
    const makeEl = (tag) => {
      const el = {
        tag,
        className: '',
        id: '',
        textContent: '',
        innerHTML: '',
        hidden: false,
        style: {},
        attrs: {},
        children: [],
        parentNode: null,
        handlers: {},
        focused: 0,
        isConnected: true,
        classList: {
          _set: new Set(),
          add(...ns) { ns.forEach((n) => this._set.add(n)); },
          remove(...ns) { ns.forEach((n) => this._set.delete(n)); },
          contains(n) { return this._set.has(n); }
        },
        get firstChild() { return this.children[0] || null; },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k]; },
        addEventListener(type, fn) { this.handlers[type] = fn; },
        focus() { this.focused++; },
        appendChild(c) {
          if (c.parentNode) c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
          c.parentNode = this;
          this.children.push(c);
          return c;
        },
        insertBefore(c, ref) {
          if (c.parentNode) c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
          c.parentNode = this;
          const idx = this.children.indexOf(ref);
          if (idx >= 0) this.children.splice(idx, 0, c);
          else this.children.unshift(c);
          return c;
        },
        contains(target) {
          if (this === target) return true;
          return this.children.some((c) => c.contains(target));
        },
        querySelector(sel) {
          const cls = sel.startsWith('.') ? sel.slice(1) : null;
          const walk = (node) => {
            for (const c of node.children) {
              if (cls && c.className.split(/\s+/).includes(cls)) return c;
              const hit = walk(c);
              if (hit) return hit;
            }
            return null;
          };
          return walk(this);
        },
        querySelectorAll(sel) {
          const cls = sel.startsWith('.') ? sel.slice(1) : null;
          const out = [];
          const walk = (node) => {
            for (const c of node.children) {
              if (cls && c.className.split(/\s+/).includes(cls)) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
        remove() {
          if (this.parentNode) {
            this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
            this.parentNode = null;
          }
        }
      };
      return el;
    };
    const doc = {
      createElement: makeEl,
      addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
      removeEventListener(type, fn) {
        if (!docListeners[type]) return;
        docListeners[type] = docListeners[type].filter((f) => f !== fn);
      },
      dispatch(type, evt) {
        (docListeners[type] || []).slice().forEach((fn) => fn(evt));
      }
    };
    const container = makeEl('pre');
    container.ownerDocument = doc;
    return { doc, container, makeEl };
  }

  // resolveSurfaceSelection unifies mermaidTone and mermaidBgStyle
  assert.strictEqual(MT.resolveSurfaceSelection('auto', 'auto'), 'auto');
  assert.strictEqual(MT.resolveSurfaceSelection('dark', 'auto'), 'dark');
  assert.strictEqual(MT.resolveSurfaceSelection('light', 'auto'), 'light');
  assert.strictEqual(MT.resolveSurfaceSelection('neutral', 'auto'), 'gray');
  assert.strictEqual(MT.resolveSurfaceSelection('forest', 'auto'), 'auto');
  assert.strictEqual(MT.resolveSurfaceSelection('dark', 'grid'), 'grid');
  assert.strictEqual(MT.resolveSurfaceSelection('auto', 'transparent'), 'transparent');

  // Bidirectional sync helpers between settings tone and style surface
  assert.strictEqual(MT.surfaceToTone('auto', 'dark'), 'auto');
  assert.strictEqual(MT.surfaceToTone('light', 'dark'), 'light');
  assert.strictEqual(MT.surfaceToTone('gray', 'dark'), 'neutral');
  assert.strictEqual(MT.surfaceToTone('dark', 'light'), 'dark');
  assert.strictEqual(MT.surfaceToTone('grid', 'dark'), 'light');
  assert.strictEqual(MT.toneToBgStyle('neutral'), 'gray');
  assert.strictEqual(MT.toneToBgStyle('light'), 'light');
  assert.strictEqual(MT.toneToBgStyle('dark'), 'dark');
  assert.strictEqual(MT.toneToBgStyle('forest'), 'auto');
  assert.strictEqual(MT.resolveToneForSettingsSelect('auto', 'gray'), 'neutral');
  assert.strictEqual(MT.resolveToneForSettingsSelect('forest', 'transparent'), 'forest');

  // decorate() wraps existing SVG in .mermaid-card-body and prepends .mermaid-card-header
  const { doc, container, makeEl } = makeFakeDom();
  container.classList.add('tone-dark');
  const existingSvg = makeEl('svg');
  container.appendChild(existingSvg);

  let selectedSurface = null;
  let selectedText = null;
  let selectedFlow = null;
  let copyClicks = 0;
  let saveClicks = 0;

  MT.decorate(container, 'light', 'Diagram style options', null, 'paper', {
    caption: 'Mermaid',
    styleLabel: 'Style',
    copyLabel: 'Copy PNG',
    saveLabel: 'Save PNG',
    surface: 'light',
    bgStyle: 'light',
    onSelectSurface: (v) => { selectedSurface = v; },
    textStyle: 'bold',
    onSelectTextStyle: (v) => { selectedText = v; },
    isFlowchart: true,
    flowDirection: 'LR',
    onSelectFlowDirection: (v) => { selectedFlow = v; },
    onCopy: () => { copyClicks++; },
    onSave: () => { saveClicks++; },
    scopeNote: 'Applies to all preview diagrams'
  });

  assert.ok(container.classList.contains('tone-light') && container.classList.contains('mermaid-card'));
  assert.ok(!container.classList.contains('tone-dark'), 'the previous tone class is removed');
  assert.strictEqual(container.children.length, 2, 'header followed by body');
  assert.strictEqual(container.children[0].className, 'mermaid-card-header');
  assert.strictEqual(container.children[1].className, 'mermaid-card-body');
  assert.strictEqual(container.children[1].children[0], existingSvg, 'existing SVG moved into .mermaid-card-body');

  const header = container.children[0];
  const styleBtn = header.querySelector('.mermaid-style-btn');
  const copyBtn = header.querySelector('.mermaid-copy-btn');
  const saveBtn = header.querySelector('.mermaid-save-btn');
  const popover = header.querySelector('.mermaid-style-popover');
  assert.ok(styleBtn && copyBtn && saveBtn && popover, 'header has Style, Copy PNG, Save PNG and popover');
  assert.strictEqual(styleBtn.attrs['aria-haspopup'], 'dialog');
  assert.strictEqual(styleBtn.attrs['aria-expanded'], 'false');
  assert.strictEqual(popover.hidden, true, 'popover starts closed');
  assert.ok(popover.classList.contains('hidden'), 'popover starts with .hidden class');

  // WCAG 2.2 SC 2.5.3 Label in Name: omit aria-label when visible label text is present, keep title for hover tooltip
  assert.strictEqual(styleBtn.attrs['aria-label'], undefined, 'Style button omits aria-label when visible label is present');
  assert.strictEqual(styleBtn.title, 'Diagram style options', 'Style button keeps tooltip title');
  assert.strictEqual(copyBtn.attrs['aria-label'], undefined, 'Copy PNG button omits aria-label when visible label is present');
  assert.strictEqual(copyBtn.title, 'Copy diagram as PNG image to clipboard', 'Copy PNG button keeps tooltip title');
  assert.strictEqual(saveBtn.attrs['aria-label'], undefined, 'Save PNG button omits aria-label when visible label is present');
  assert.strictEqual(saveBtn.title, 'Save diagram as PNG file', 'Save PNG button keeps tooltip title');

  const evt = () => ({ preventDefault() {}, stopPropagation() {} });
  copyBtn.handlers.click(evt());
  saveBtn.handlers.click(evt());
  assert.strictEqual(copyClicks, 1);
  assert.strictEqual(saveClicks, 1);

  // Open popover via Style button
  styleBtn.handlers.click(evt());
  assert.strictEqual(popover.hidden, false);
  assert.ok(!popover.classList.contains('hidden'));
  assert.strictEqual(styleBtn.attrs['aria-expanded'], 'true');
  assert.ok(styleBtn.classList.contains('is-open'));

  // Verify 3 labeled groups (Surface, Text, Flow) + scope note
  const groups = popover.querySelectorAll('.mermaid-style-group');
  assert.strictEqual(groups.length, 3, 'flowchart popover shows Surface, Text, and Flow groups');
  const note = popover.querySelector('.mermaid-style-note');
  assert.strictEqual(note.textContent, 'Applies to all preview diagrams');

  // Verify active pills
  const pills = popover.querySelectorAll('.mermaid-style-pill');
  const activeValues = pills.filter((p) => p.attrs['aria-pressed'] === 'true').map((p) => p.attrs['data-style-value']);
  assert.deepStrictEqual(activeValues, ['light', 'bold', 'LR']);

  // Tab and Shift+Tab wrap inside popover in fallback mode
  const firstPill = pills[0];
  const lastPill = pills[pills.length - 1];
  const firstFocusedBefore = firstPill.focused;
  const lastFocusedBefore = lastPill.focused;
  let tabPrevented = false;
  doc.activeElement = lastPill;
  popover.handlers.keydown({ key: 'Tab', shiftKey: false, target: lastPill, preventDefault() { tabPrevented = true; } });
  assert.strictEqual(tabPrevented, true, 'Tab at last pill prevents default');
  assert.strictEqual(firstPill.focused, firstFocusedBefore + 1, 'Tab wraps from last pill to first pill');

  let shiftTabPrevented = false;
  doc.activeElement = firstPill;
  popover.handlers.keydown({ key: 'Tab', shiftKey: true, target: firstPill, preventDefault() { shiftTabPrevented = true; } });
  assert.strictEqual(shiftTabPrevented, true, 'Shift+Tab at first pill prevents default');
  assert.strictEqual(lastPill.focused, lastFocusedBefore + 1, 'Shift+Tab wraps from first pill to last pill');
  doc.activeElement = null;

  // focusout stays open when focus moves within popover or trigger, closes when moving outside
  popover.handlers.focusout({ relatedTarget: pills[1] });
  assert.strictEqual(popover.hidden, false, 'focusout to sibling pill keeps popover open');
  popover.handlers.focusout({ relatedTarget: styleBtn });
  assert.strictEqual(popover.hidden, false, 'focusout to trigger keeps popover open');
  popover.handlers.focusout({ relatedTarget: makeEl('button') });
  assert.strictEqual(popover.hidden, true, 'focusout outside popover closes it');
  assert.ok(popover.classList.contains('hidden'));
  assert.strictEqual(styleBtn.attrs['aria-expanded'], 'false');

  // Escape closes popover and returns focus to Style button
  styleBtn.handlers.click(evt());
  const focusBefore = styleBtn.focused;
  doc.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.strictEqual(popover.hidden, true);
  assert.strictEqual(styleBtn.attrs['aria-expanded'], 'false');
  assert.strictEqual(styleBtn.focused, focusBefore + 1, 'Escape returns focus to Style button');

  // Outside click closes popover
  styleBtn.handlers.click(evt());
  assert.strictEqual(popover.hidden, false);
  doc.dispatch('mousedown', { target: makeEl('div') });
  assert.strictEqual(popover.hidden, true, 'outside click closes popover');

  // Clicking pills invokes callbacks, closes popover, and returns focus to Style button via closeFn(true)
  styleBtn.handlers.click(evt());
  const focusBeforePill = styleBtn.focused;
  const gridPill = pills.find((p) => p.attrs['data-style-value'] === 'grid');
  gridPill.handlers.click(evt());
  assert.strictEqual(selectedSurface, 'grid');
  assert.strictEqual(popover.hidden, true);
  assert.strictEqual(styleBtn.focused, focusBeforePill + 1, 'selecting a pill returns focus to Style button');

  styleBtn.handlers.click(evt());
  const monoPill = pills.find((p) => p.attrs['data-style-value'] === 'mono');
  monoPill.handlers.click(evt());
  assert.strictEqual(selectedText, 'mono');

  styleBtn.handlers.click(evt());
  const tdPill = pills.find((p) => p.attrs['data-style-value'] === 'TD');
  tdPill.handlers.click(evt());
  assert.strictEqual(selectedFlow, 'TD');

  // Icon-only button (empty label) still receives aria-label from title
  const iconOnlyDom = makeFakeDom();
  MT.decorate(iconOnlyDom.container, 'dark', 'Diagram style options', () => {}, 'ink', {
    styleLabel: '',
    styleTitle: 'Diagram style options'
  });
  const iconOnlyStyleBtn = iconOnlyDom.container.querySelector('.mermaid-style-btn');
  assert.strictEqual(iconOnlyStyleBtn.attrs['aria-label'], 'Diagram style options', 'empty label falls back to aria-label from title');

  // Non-flowchart diagram hides Flow group
  const seqDom = makeFakeDom();
  MT.decorate(seqDom.container, 'dark', 'Diagram style options', null, 'ink', {
    surface: 'dark',
    bgStyle: 'dark',
    onSelectSurface: () => {},
    textStyle: 'default',
    onSelectTextStyle: () => {},
    isFlowchart: false,
    flowDirection: 'auto',
    onSelectFlowDirection: () => {}
  });
  const seqGroups = seqDom.container.querySelector('.mermaid-style-popover').querySelectorAll('.mermaid-style-group');
  assert.strictEqual(seqGroups.length, 2, 'non-flowchart omits Flow group');

  MT.decorate(null, 'dark', 't', () => {}); // must not throw
})();

(function testDecorateWithA11yBindPopover() {
  const prevA11y = global.A11y;
  const A11y = require('./a11y.js');
  global.A11y = A11y;

  try {
    function makeA11yFakeDom() {
      const docListeners = {};
      const winListeners = {};
      const doc = {
        activeElement: null,
        body: { tag: 'body' },
        documentElement: { lang: 'en', getBoundingClientRect() { return { left: 0, right: 800, width: 800, height: 600 }; } },
        defaultView: {
          addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
          removeEventListener(type, fn) {
            if (!winListeners[type]) return;
            winListeners[type] = winListeners[type].filter((f) => f !== fn);
          }
        },
        addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
        removeEventListener(type, fn) {
          if (!docListeners[type]) return;
          docListeners[type] = docListeners[type].filter((f) => f !== fn);
        },
        dispatch(type, evt) {
          (docListeners[type] || []).slice().forEach((fn) => fn(evt));
        }
      };

      const makeEl = (tag) => {
        const listeners = {};
        const el = {
          tag,
          className: '',
          id: '',
          textContent: '',
          innerHTML: '',
          hidden: false,
          disabled: false,
          style: {},
          attrs: {},
          children: [],
          parentNode: null,
          ownerDocument: doc,
          focused: 0,
          isConnected: true,
          classList: {
            _set: new Set(),
            add(...ns) { ns.forEach((n) => this._set.add(n)); },
            remove(...ns) { ns.forEach((n) => this._set.delete(n)); },
            contains(n) { return this._set.has(n); }
          },
          get firstChild() { return this.children[0] || null; },
          setAttribute(k, v) { this.attrs[k] = String(v); },
          getAttribute(k) { return this.attrs[k]; },
          hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
          addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
          removeEventListener(type, fn) {
            if (!listeners[type]) return;
            listeners[type] = listeners[type].filter((f) => f !== fn);
          },
          dispatch(type, evt) {
            (listeners[type] || []).slice().forEach((fn) => fn(evt));
          },
          focus() {
            this.focused++;
            doc.activeElement = this;
          },
          getBoundingClientRect() {
            if (this.hidden || this.classList.contains('hidden')) return { left: 0, right: 0, width: 0, height: 0 };
            return { left: 100, right: 200, width: 100, height: 28 };
          },
          appendChild(c) {
            if (c.parentNode) c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
            c.parentNode = this;
            this.children.push(c);
            return c;
          },
          insertBefore(c, ref) {
            if (c.parentNode) c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
            c.parentNode = this;
            const idx = this.children.indexOf(ref);
            if (idx >= 0) this.children.splice(idx, 0, c);
            else this.children.unshift(c);
            return c;
          },
          contains(target) {
            if (this === target) return true;
            return this.children.some((c) => c.contains(target));
          },
          querySelector(sel) {
            const cls = sel.startsWith('.') ? sel.slice(1) : null;
            const walk = (node) => {
              for (const c of node.children) {
                if (cls && c.className.split(/\s+/).includes(cls)) return c;
                const hit = walk(c);
                if (hit) return hit;
              }
              return null;
            };
            return walk(this);
          },
          querySelectorAll(sel) {
            const out = [];
            const wantButtons = sel.includes('button');
            const cls = sel.startsWith('.') ? sel.slice(1) : null;
            const walk = (node) => {
              for (const c of node.children) {
                if (cls && c.className.split(/\s+/).includes(cls)) out.push(c);
                else if (wantButtons && c.tag === 'button' && !c.disabled) out.push(c);
                walk(c);
              }
            };
            walk(this);
            return out;
          },
          remove() {
            if (this.parentNode) {
              this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
              this.parentNode = null;
            }
          }
        };
        return el;
      };

      doc.createElement = makeEl;
      const container = makeEl('pre');
      return { doc, container, makeEl, docListeners };
    }

    const { doc, container, makeEl, docListeners } = makeA11yFakeDom();
    let chosenSurface = null;
    MT.decorate(container, 'light', 'Diagram style options', null, 'paper', {
      styleLabel: 'Style',
      surface: 'light',
      bgStyle: 'light',
      onSelectSurface: (v) => { chosenSurface = v; },
      textStyle: 'bold',
      onSelectTextStyle: () => {}
    });

    const styleBtn = container.querySelector('.mermaid-style-btn');
    const popover = container.querySelector('.mermaid-style-popover');
    const pills = popover.querySelectorAll('.mermaid-style-pill');
    const lightPill = pills.find((p) => p.attrs['data-style-value'] === 'light');

    assert.strictEqual(styleBtn.attrs['aria-label'], undefined, 'Style button omits aria-label under A11y.bindPopover');
    assert.strictEqual(popover.hidden, true);
    assert.ok(popover.classList.contains('hidden'));
    assert.strictEqual(styleBtn.attrs['aria-expanded'], 'false');

    // Open via click: syncs hidden + .hidden + .is-open and focuses active pill
    styleBtn.dispatch('click', { stopPropagation() {} });
    assert.strictEqual(popover.hidden, false);
    assert.ok(!popover.classList.contains('hidden'));
    assert.strictEqual(styleBtn.attrs['aria-expanded'], 'true');
    assert.ok(styleBtn.classList.contains('is-open'));
    assert.strictEqual(doc.activeElement, lightPill, 'A11y.bindPopover focuses active pill via initialFocus');

    // Tab wraps from last pill to first pill
    const firstPill = pills[0];
    const lastPill = pills[pills.length - 1];
    lastPill.focus();
    let tabWrapped = false;
    popover.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault() { tabWrapped = true; }, stopPropagation() {} });
    assert.strictEqual(tabWrapped, true);
    assert.strictEqual(doc.activeElement, firstPill, 'A11y.bindPopover wraps Tab to first pill');

    // focusout to external element dismisses popover and syncs hidden + .hidden + .is-open
    popover.dispatch('focusout', { relatedTarget: makeEl('button') });
    assert.strictEqual(popover.hidden, true);
    assert.ok(popover.classList.contains('hidden'));
    assert.strictEqual(styleBtn.attrs['aria-expanded'], 'false');
    assert.ok(!styleBtn.classList.contains('is-open'));

    // Re-open and pick a pill: closes popover, restores focus to Style button, invokes callback
    styleBtn.dispatch('click', { stopPropagation() {} });
    const darkPill = pills.find((p) => p.attrs['data-style-value'] === 'dark');
    darkPill.dispatch('click', { preventDefault() {}, stopPropagation() {} });
    assert.strictEqual(chosenSurface, 'dark');
    assert.strictEqual(popover.hidden, true);
    assert.ok(popover.classList.contains('hidden'));
    assert.strictEqual(doc.activeElement, styleBtn, 'pill selection returns focus to Style button');

    // Re-decorating while open destroys prior controller and detaches document listeners
    styleBtn.dispatch('click', { stopPropagation() {} });
    assert.strictEqual(popover.hidden, false);
    assert.ok((docListeners.pointerdown || []).length > 0);
    MT.decorate(container, 'dark', 'Diagram style options', null, 'ink', {
      styleLabel: 'Style',
      surface: 'dark',
      bgStyle: 'dark',
      onSelectSurface: () => {}
    });
    assert.strictEqual((docListeners.pointerdown || []).length, 0, 're-decorate destroys previous bindPopover controller');
    assert.strictEqual((docListeners.keydown || []).length, 0, 're-decorate detaches previous document keydown listener');
  } finally {
    if (prevA11y === undefined) delete global.A11y;
    else global.A11y = prevA11y;
  }
})();

// sanitizeSource regressions (sub-graph, Unicode arrows, missing [] brackets, smart quotes)
(() => {
  const input1 = [
    'flowchart TD',
    '  sub-graph S1["[1] 事前チェック初回稼働 (05:40-05:42)"]',
    '    S1_Start([初回稼働確認]) ──> S1_Res{結果判定}',
    '    S1_Res ──>|一部問題あり| S1_Check6[6つのタスク]',
    '    S5_Verify ──> S5_Jdg[残りは外部倉庫側の反映待ちと推定<br>→ 本日の対応は不要と判断]',
    '  end'
  ].join('\n');
  const out1 = MT.sanitizeSource(input1);
  assert.ok(out1.includes('  subgraph S1["[1] 事前チェック初回稼働 (05:40-05:42)"]'));
  assert.ok(!out1.includes('sub-graph'));
  assert.ok(out1.includes('S1_Start([初回稼働確認]) --> S1_Res{結果判定}'));
  assert.ok(out1.includes('S1_Res -->|一部問題あり| S1_Check6[6つのタスク]'));
  assert.ok(out1.includes('S5_Verify --> S5_Jdg[残りは外部倉庫側の反映待ちと推定<br>→ 本日の対応は不要と判断]'));

  const input2 = [
    'flowchart TD',
    '  subgraph S1 "タイトル"',
    '  end',
    '  subgraph "タイトルのみ"',
    '  end',
    '  subgraph [1] 事前チェック初回稼働 (05:40-05:42)',
    '  end',
    '  subgraph S2[事前チェック (05:40)]',
    '  end',
    '  subgraph S3[\u201D[1] 事前チェック\u201D]',
    '  end'
  ].join('\n');
  const out2 = MT.sanitizeSource(input2);
  assert.ok(out2.includes('subgraph S1["タイトル"]'));
  assert.ok(out2.includes('subgraph sg_1["タイトルのみ"]'));
  assert.ok(out2.includes('subgraph sg_2["[1] 事前チェック初回稼働 (05:40-05:42)"]'));
  assert.ok(out2.includes('subgraph S2["事前チェック (05:40)"]'));
  assert.ok(out2.includes('subgraph S3["[1] 事前チェック"]'));
})();

// sanitizeSource mindmap regressions (flowchart-style id["..."], <br/>, multiple roots, tabs)
(() => {
  const realMindmap = [
    'mindmap',
    '  root["ノートアプリ仕様"]',
    '    UI["UIデザインと質感"]',
    '      Paper["紙のような質感と立体感<br/>枠線排除・シャドウ・綴じ目陰影"]',
    '      CtrlL["Ctrl+L<br/>カーソル位置のAI (高速)"]'
  ].join('\n');
  const out = MT.sanitizeSource(realMindmap);
  assert.ok(out.includes('  root((ノートアプリ仕様))'), 'root["..."] becomes root((...))');
  assert.ok(out.includes('    UI[UIデザインと質感]'), 'id["..."] drops quotes');
  assert.ok(!out.includes('<br/>'), '<br/> is replaced for htmlLabels:false mindmap');
  assert.ok(!out.includes('"'), 'no double quotes left in mindmap nodes');
  assert.ok(out.includes('（高速）'), 'ASCII parens inside label become fullwidth');

  const multiRoot = [
    'mindmap',
    '\tTopicA',
    '\t\tSub1',
    '\tTopicB'
  ].join('\n');
  const fixedMulti = MT.sanitizeSource(multiRoot);
  assert.ok(fixedMulti.includes('  root((Mindmap))'), 'multiple roots wrapped in single root');
  assert.ok(fixedMulti.includes('    TopicA'));
  assert.ok(fixedMulti.includes('      Sub1'));
  assert.ok(fixedMulti.includes('    TopicB'));

  // sequenceDiagram redundant deactivate across alt/else branches
  const seqWithDupDeact = [
    'sequenceDiagram',
    '  activate AuthAPI',
    '  alt OK',
    '    deactivate AuthAPI',
    '  else NG',
    '    deactivate AuthAPI',
    '  end'
  ].join('\n');
  const fixedSeq = MT.sanitizeSource(seqWithDupDeact);
  assert.strictEqual((fixedSeq.match(/deactivate AuthAPI/g) || []).length, 1, 'drops redundant second deactivate');
})();

// UTF-8 SVG Base64 encoding parity (TextEncoder + byte loop + btoa vs legacy unescape)
(() => {
  const fs = require('fs');
  const path = require('path');

  function encodeSvgUtf8Base64(svgXml) {
    const svgBytes = new TextEncoder().encode(svgXml);
    let svgBin = '';
    for (let i = 0; i < svgBytes.length; i++) svgBin += String.fromCharCode(svgBytes[i]);
    return btoa(svgBin);
  }

  const samples = [
    '',
    '<svg xmlns="http://www.w3.org/2000/svg"><text>Hello Mermaid 123</text></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><text>事前チェック → 結果判定（日本語）</text></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><text>🚀 Status 📊 日本語 &amp; ASCII 🎉</text></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg">' + '<rect width="10" height="10"/>'.repeat(5000) + '</svg>'
  ];

  for (const svg of samples) {
    const expected = Buffer.from(svg, 'utf8').toString('base64');
    assert.strictEqual(encodeSvgUtf8Base64(svg), expected, 'TextEncoder + btoa matches UTF-8 Base64');
    assert.strictEqual(
      encodeSvgUtf8Base64(svg),
      btoa(unescape(encodeURIComponent(svg))),
      'TextEncoder + btoa matches legacy unescape(encodeURIComponent) output'
    );
  }

  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(!/\bunescape\s*\(/.test(appSrc), 'app.js must not call deprecated unescape()');
})();

(function testStyleChangeInvalidatesIncrementalPreview() {
  // Changing the diagram style leaves the note text untouched: the incremental preview must be reset first,
  // or every section is "clean" and the diagrams are never redrawn (the Style buttons would do nothing).
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const m = src.match(/function redrawAllMermaidPreviews\(\) \{[\s\S]*?\n  \}\r?\n/);
  assert.ok(m, 'redrawAllMermaidPreviews must exist');
  const body = m[0];
  const resetAt = body.indexOf('resetPaneState(previewPane)');
  const renderAt = body.indexOf('renderPreview()');
  assert.ok(resetAt !== -1 && renderAt !== -1 && resetAt < renderAt,
    'redrawAllMermaidPreviews must reset the incremental preview cache before renderPreview()');
})();


(function testPreviewDirectionTextBackgroundControls() {
  // Flow direction helpers
  assert.strictEqual(MT.normalizeFlowDirection('LR'), 'LR');
  assert.strictEqual(MT.normalizeFlowDirection('tb'), 'TD');
  assert.strictEqual(MT.normalizeFlowDirection('invalid'), 'auto');
  assert.strictEqual(MT.flipFlowDirection('auto', 'TD'), 'LR');
  assert.strictEqual(MT.flipFlowDirection('LR', 'TD'), 'TD');
  assert.strictEqual(MT.detectFlowDirection('flowchart TD\n  A --> B'), 'TD');
  assert.strictEqual(MT.isFlowchartSource('graph LR\n  A --> B'), true);
  assert.strictEqual(MT.isFlowchartSource('sequenceDiagram\n  A->>B: hi'), false);
  assert.strictEqual(
    MT.applyFlowDirection('flowchart TD\n  A --> B', 'LR'),
    'flowchart LR\n  A --> B'
  );
  assert.strictEqual(
    MT.applyFlowDirection('sequenceDiagram\n  A->>B: hi', 'LR'),
    'sequenceDiagram\n  A->>B: hi'
  );

  // Text style cycling & mermaidConfig integration
  assert.strictEqual(MT.cycleTextStyle('default'), 'large');
  assert.strictEqual(MT.cycleTextStyle('large'), 'bold');
  assert.strictEqual(MT.cycleTextStyle('bold'), 'mono');
  assert.strictEqual(MT.cycleTextStyle('mono'), 'accent');
  assert.strictEqual(MT.cycleTextStyle('accent'), 'default');

  const cfgLarge = MT.mermaidConfig('light', null, 'paper', { textStyle: 'large', bgStyle: 'light' });
  assert.strictEqual(cfgLarge.theme, 'default');
  assert.strictEqual(cfgLarge.themeVariables.fontSize, '18px');

  const cfgGridOnDark = MT.mermaidConfig('dark', null, 'ink', { textStyle: 'mono', bgStyle: 'grid' });
  assert.strictEqual(cfgGridOnDark.theme, 'default', 'grid background uses readable light diagram theme');
  assert.ok(cfgGridOnDark.themeVariables.fontFamily.includes('monospace'));

  // Background style cycling & cardClasses
  assert.strictEqual(MT.cycleBgStyle('auto'), 'light');
  assert.strictEqual(MT.cycleBgStyle('light'), 'gray');
  assert.strictEqual(MT.cycleBgStyle('gray'), 'dark');
  assert.strictEqual(MT.cycleBgStyle('dark'), 'grid');
  assert.strictEqual(MT.cycleBgStyle('grid'), 'transparent');
  assert.strictEqual(MT.cycleBgStyle('transparent'), 'auto');

  const classes = MT.cardClasses('dark', 'ink', { bgStyle: 'grid', textStyle: 'bold' });
  assert.deepStrictEqual(classes, ['mermaid-card', 'tone-light', 'mermaid-bg-grid', 'mermaid-text-bold']);

  // Gray surface uses neutral theme with high-contrast dark text, and transparent adapts to window look
  const cfgGray = MT.mermaidConfig('dark', null, 'ink', { bgStyle: 'gray' });
  assert.strictEqual(cfgGray.theme, 'neutral');
  assert.strictEqual(cfgGray.themeVariables.textColor, '#111827');
  assert.deepStrictEqual(MT.cardClasses('dark', 'ink', { bgStyle: 'gray' }), ['mermaid-card', 'tone-neutral', 'mermaid-bg-gray']);

  assert.strictEqual(MT.resolveEffectiveTone('light', 'ink', { bgStyle: 'transparent' }), 'dark');
  assert.strictEqual(MT.resolveEffectiveTone('dark', 'paper', { bgStyle: 'transparent' }), 'light');
})();

console.log('mermaid_tone tests passed');
