// syki::sok chrome layout: which toolbar icons and right-click menu items are shown, and in what order.
//
// Cost model (this runs on every start-up, so it must stay out of the way):
//  * A layout that was never customised is a no-op: apply() returns before it touches the DOM.
//  * Items and their groups are read from the markup itself (a group is the run of items between two
//    dividers), so there is no registry to keep in sync and new buttons become customisable for free.
//  * The settings editor is only built when the user opens it (see renderEditor); nothing here
//    runs while typing or when the context menu opens.
(function (global) {
  'use strict';

  const HIDDEN_CLASS = 'layout-hidden';
  const OVERFLOW_CLASS = 'header-overflow-hidden';
  const OVERFLOW_ACTIVE_CLASS = 'header-overflow-active';
  const toolbarChangeListeners = [];

  // Drops a trailing "(Ctrl+O)" / "（Ctrl+O）" from a tooltip so it reads as a plain label.
  function stripShortcut(text) {
    return String(text || '').replace(/\s*[(（][^()（）]*[)）]\s*$/, '').trim();
  }

  // Extracts a trailing "(Ctrl+O)" / "（Ctrl+O）" shortcut hint from a tooltip, or '' if absent.
  function extractShortcut(text) {
    const m = String(text || '').match(/[(（]([^()（）]+)[)）]\s*$/);
    return m ? m[1].trim() : '';
  }

  const SURFACES = {
    toolbar: {
      key: 'toolbarLayout',
      containerId: 'header-actions',
      dividerClass: 'header-divider',
      isItem: (el) => el.tagName === 'BUTTON' && !!el.id && el.id !== 'btn-header-overflow',
      // The way back into the very dialog that customises this: it can be moved but never hidden.
      locked: { 'btn-settings': true },
      label: (el) => stripShortcut(el.getAttribute('title')) || el.id
    },
    context: {
      key: 'contextMenuLayout',
      containerId: 'context-menu',
      dividerClass: 'menu-divider',
      isItem: (el) => !!el.classList && el.classList.contains('menu-item') && !!el.id,
      locked: {},
      label: (el) => {
        const span = el.querySelector('.menu-label');
        return (span && span.textContent) || el.id;
      }
    }
  };

  // The header a profile with nothing saved starts with (docs/design/ux-review-2026-09.md, A5): New (the "+" beside the tabs),
  // Open, Save, Find & Replace, Ask AI, Preview and Settings (7 icons total: 5 in #header-actions + 2 in #tab-index-left).
  // Everything else is hidden through the ordinary layout, so it is one step away: each has a command in the palette
  // (or the right-click menu), and the Settings list ticks it back in. Only a profile with no saved config gets this;
  // a saved layout, even an empty one, is never touched.
  const CALM_TOOLBAR_HIDDEN = [
    'btn-new-file', 'btn-open-file', 'btn-open-folder', 'btn-search-scraps',
    'btn-voice-input', 'btn-quick-capture',
    'btn-toggle-split', 'btn-preview-side', 'btn-agent-side', 'btn-zen', 'btn-fullscreen',
    'btn-help'
  ];

  function calmToolbarLayout() {
    return { order: [], hidden: CALM_TOOLBAR_HIDDEN.slice() };
  }

  // The right-click menu a profile with nothing saved starts with: 11 core editing items
  // (Undo, Redo, Cut, Copy, Paste, Select All, Find..., Replace..., Ask AI..., Proofread Text, Preview).
  // Agent/harness items are gated dynamically by active session/loop presence (terminal_pane.js).
  // Every hidden command remains in the Command Palette and can be restored from Settings > Layout.
  const CALM_CONTEXT_MENU_HIDDEN = [
    'ctx-goto-line', 'ctx-quick-pick', 'ctx-open-folder', 'ctx-switch-tab',
    'ctx-command-bar', 'ctx-voice-input', 'ctx-convert-mermaid', 'ctx-mermaid-to-image',
    'ctx-save-txt', 'ctx-insert-date', 'ctx-preview-side', 'ctx-open-to-side',
    'ctx-save-as', 'ctx-copy-rich-text', 'ctx-format', 'ctx-zen', 'ctx-fullscreen', 'ctx-settings'
  ];

  function calmContextMenuLayout() {
    return { order: [], hidden: CALM_CONTEXT_MENU_HIDDEN.slice() };
  }

  function defaultLayout(name) {
    if (name === 'toolbar') return calmToolbarLayout();
    if (name === 'context') return calmContextMenuLayout();
    return { order: [], hidden: [] };
  }

  // Per surface: the pristine order (captured before the first change, so "reset" can restore it),
  // the signature of the layout last applied, and whether the DOM currently differs from pristine.
  const state = {
    toolbar: { defaults: null, applied: null, dirty: false, visible: null },
    context: { defaults: null, applied: null, dirty: false, visible: null }
  };

  function hasClass(el, name) {
    return !!el.classList && el.classList.contains(name);
  }

  // groups[i] are the items before dividers[i]; the last group has no divider after it.
  function readGroups(surface, container) {
    const groups = [[]];
    const dividers = [];
    const kids = container.children;
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i];
      if (hasClass(el, surface.dividerClass)) {
        dividers.push(el);
        groups.push([]);
      } else if (surface.isItem(el)) {
        groups[groups.length - 1].push(el);
      }
    }
    return { groups, dividers };
  }

  function strings(list) {
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  }

  function normalize(layout) {
    return { order: strings(layout && layout.order), hidden: strings(layout && layout.hidden) };
  }

  // Ids the saved order does not mention (a button added in a newer version) keep their default
  // relative position, after the ones it does.
  function buildRank(defaults, order) {
    const rank = new Map();
    order.forEach((id) => { if (!rank.has(id)) rank.set(id, rank.size); });
    defaults.forEach((id) => { if (!rank.has(id)) rank.set(id, rank.size); });
    return rank;
  }

  // Returns true when the DOM was (re)arranged.
  function apply(name, layoutInput, doc, opts) {
    const surface = SURFACES[name];
    const st = state[name];
    const layout = normalize(layoutInput);
    const signature = JSON.stringify(layout);
    if (signature === st.applied) return false;

    const isDefault = layout.order.length === 0 && layout.hidden.length === 0;
    if (isDefault && !st.dirty) {
      st.applied = signature; // never customised: leave the markup alone
      return false;
    }

    const container = (doc || global.document).getElementById(surface.containerId);
    if (!container) return false;

    const { groups, dividers } = readGroups(surface, container);
    if (!st.defaults) st.defaults = groups.flat().map((el) => el.id);
    const rank = buildRank(st.defaults, layout.order);
    const rankOf = (el) => (rank.has(el.id) ? rank.get(el.id) : Number.MAX_SAFE_INTEGER);
    const hidden = new Set(layout.hidden.filter((id) => !surface.locked[id]));

    let visible = 0;
    groups.forEach((group, gi) => {
      const sorted = group.slice().sort((a, b) => rankOf(a) - rankOf(b)); // stable
      if (sorted.some((el, i) => el !== group[i])) {
        const reference = dividers[gi] || null;
        sorted.forEach((el) => container.insertBefore(el, reference));
      }
      sorted.forEach((el) => {
        const hide = hidden.has(el.id);
        el.classList.toggle(HIDDEN_CLASS, hide);
        if (!hide) visible++;
      });
    });

    // A divider is shown only between two visible runs, and never twice in a row.
    syncDividersInContainer(surface, container, doc || global.document);

    st.applied = signature;
    st.dirty = !isDefault;
    st.visible = visible;
    if (name === 'toolbar') {
      if (!(opts && opts.deferOverflow)) {
        recomputeToolbarOverflow(doc || global.document);
      }
      for (let i = 0; i < toolbarChangeListeners.length; i++) {
        try { toolbarChangeListeners[i](); } catch (_) {}
      }
    }
    return true;
  }

  function isTabsTopForcedVisible(el, doc) {
    if (!el || (el.id !== 'btn-new-file' && el.id !== 'btn-open-file')) return false;
    const d = doc || global.document;
    return !!(d && d.body && hasClass(d.body, 'tabs-top'));
  }

  function isLayoutHiddenItem(el, doc) {
    return hasClass(el, HIDDEN_CLASS) && !isTabsTopForcedVisible(el, doc);
  }

  function isItemVisible(el, doc) {
    return !isLayoutHiddenItem(el, doc) && !hasClass(el, 'hidden');
  }

  function syncDividersInContainer(surface, container, doc) {
    let pendingDivider = null;
    let seenVisible = false;
    let visibleCount = 0;
    const kids = container.children;
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i];
      if (hasClass(el, surface.dividerClass)) {
        el.classList.add(HIDDEN_CLASS);
        if (seenVisible) pendingDivider = el;
      } else if (surface.isItem(el) && isItemVisible(el, doc)) {
        if (pendingDivider) {
          pendingDivider.classList.remove(HIDDEN_CLASS);
          pendingDivider = null;
        }
        seenVisible = true;
        visibleCount++;
      }
    }
    return visibleCount;
  }

  function syncDividers(name, doc) {
    const surface = SURFACES[name];
    if (!surface) return 0;
    const d = doc || global.document;
    const container = d.getElementById(surface.containerId);
    if (!container) return 0;
    return syncDividersInContainer(surface, container, d);
  }

  function cssNum(cs, prop, fallback) {
    if (!cs) return fallback;
    const raw = cs[prop] !== undefined ? cs[prop] : (typeof cs.getPropertyValue === 'function' ? cs.getPropertyValue(prop) : '');
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : fallback;
  }

  function getComputed(el, doc) {
    const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
    if (!win || typeof win.getComputedStyle !== 'function' || !el) return null;
    try { return win.getComputedStyle(el); } catch (_) { return null; }
  }

  function getOverflowTriggerEl(doc) {
    const d = doc || global.document;
    if (!d || typeof d.getElementById !== 'function') return null;
    return d.getElementById('btn-header-overflow');
  }

  function collectToolbarButtons(doc, predicate) {
    const d = doc || global.document;
    const container = d && typeof d.getElementById === 'function' ? d.getElementById('header-actions') : null;
    if (!container) return [];
    const surface = SURFACES.toolbar;
    const out = [];
    const kids = container.children || [];
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i];
      if (!surface.isItem(el) || hasClass(el, 'hidden')) continue;
      if (predicate(el)) out.push(el);
    }
    return out;
  }

  function getOverflowedToolbarButtons(doc) {
    const d = doc || global.document;
    return collectToolbarButtons(d, (el) => !isLayoutHiddenItem(el, d) && hasClass(el, OVERFLOW_CLASS));
  }

  function getLayoutHiddenToolbarButtons(doc) {
    const d = doc || global.document;
    return collectToolbarButtons(d, (el) => isLayoutHiddenItem(el, d));
  }

  // Measures available #header width and hides right-side #header-actions buttons that exceed it
  // using OVERFLOW_CLASS (never colliding with layout-hidden). Activates #btn-header-overflow
  // only when viewport-overflowed buttons exist, and hides it when all enabled buttons fit.
  // Returns viewport-overflowed buttons in DOM order.
  function recomputeToolbarOverflow(doc, opts) {
    const d = doc || global.document;
    if (!d || typeof d.getElementById !== 'function') return [];
    const header = d.getElementById('header');
    const container = d.getElementById('header-actions');
    if (!header || !container) return [];

    const headerRect = typeof header.getBoundingClientRect === 'function' ? header.getBoundingClientRect() : null;
    const headerW = (opts && typeof opts.headerWidth === 'number')
      ? opts.headerWidth
      : (header.clientWidth || (headerRect && headerRect.width) || 0);
    if (!(headerW > 0)) return [];

    const surface = SURFACES.toolbar;
    const trigger = getOverflowTriggerEl(d);
    const headerTitle = d.getElementById('header-title');
    const headerCS = getComputed(header, d);
    const actionsCS = getComputed(container, d);
    const titleCS = headerTitle ? getComputed(headerTitle, d) : null;

    const headerPad = (opts && typeof opts.headerPadding === 'number')
      ? opts.headerPadding
      : (cssNum(headerCS, 'paddingLeft', 0) + cssNum(headerCS, 'paddingRight', 8));

    let titleReserve = 0;
    if (opts && typeof opts.titleReserve === 'number') {
      titleReserve = opts.titleReserve;
    } else if (headerTitle && !hasClass(headerTitle, 'hidden')) {
      const marginL = cssNum(titleCS, 'marginLeft', headerW <= 900 ? 20 : 70);
      const marginR = cssNum(titleCS, 'marginRight', headerW <= 420 ? 6 : 8);
      const minW = cssNum(titleCS, 'minWidth', headerW <= 420 ? 60 : (headerW <= 900 ? 140 : 60));
      titleReserve = marginL + marginR + Math.max(minW, headerW > 420 && headerW <= 900 ? 140 : 60);
    }

    const available = Math.max(0, headerW - headerPad - titleReserve);
    const defaultBtnW = headerW <= 900 ? 28 : 30;
    const defaultGap = headerW <= 900 ? 2 : 4;
    const gap = (opts && typeof opts.gap === 'number')
      ? opts.gap
      : cssNum(actionsCS, 'columnGap', cssNum(actionsCS, 'gap', defaultGap));

    // Collect enabled buttons and non-layout-hidden dividers in DOM order.
    const kids = container.children || [];
    const entries = [];
    const allButtons = [];
    const allDividers = [];
    let measuredBtnW = 0;

    for (let i = 0; i < kids.length; i++) {
      const el = kids[i];
      if (hasClass(el, surface.dividerClass)) {
        allDividers.push(el);
        if (!hasClass(el, HIDDEN_CLASS) && !hasClass(el, 'hidden')) {
          entries.push({ kind: 'divider', el });
        }
      } else if (surface.isItem(el)) {
        allButtons.push(el);
        if (!isLayoutHiddenItem(el, d) && !hasClass(el, 'hidden')) {
          if (!measuredBtnW && !hasClass(el, OVERFLOW_CLASS) && el.offsetWidth > 0) {
            measuredBtnW = el.offsetWidth;
          }
          entries.push({ kind: 'button', el });
        } else {
          // Ensure layout-hidden / hidden items don't carry stale overflow class
          el.classList.remove(OVERFLOW_CLASS);
        }
      }
    }

    const itemW = (opts && typeof opts.itemWidth === 'number')
      ? opts.itemWidth
      : (measuredBtnW || (entries.length ? cssNum(getComputed(entries.find((e) => e.kind === 'button')?.el, d), 'width', defaultBtnW) : defaultBtnW));
    const triggerW = (opts && typeof opts.triggerWidth === 'number')
      ? opts.triggerWidth
      : ((trigger && trigger.offsetWidth > 0) ? trigger.offsetWidth : itemW);
    const dividerW = (opts && typeof opts.dividerWidth === 'number') ? opts.dividerWidth : 9;

    const activeButtons = entries.filter((e) => e.kind === 'button').map((e) => e.el);
    if (activeButtons.length === 0) {
      allDividers.forEach((div) => div.classList.remove(OVERFLOW_CLASS));
      if (trigger) {
        trigger.classList.remove(OVERFLOW_ACTIVE_CLASS);
        trigger.setAttribute('aria-expanded', 'false');
      }
      return [];
    }

    // Helper: count active dividers that actually sit between two buttons in `keptSet`.
    function countBetweenDividers(count) {
      let seenBefore = 0;
      let pending = false;
      let divs = 0;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].kind === 'divider') {
          if (seenBefore > 0) pending = true;
        } else {
          if (seenBefore >= count) break;
          if (pending) {
            divs++;
            pending = false;
          }
          seenBefore++;
        }
      }
      return divs;
    }

    // Pass 1: check if all enabled buttons + their between-dividers fit without needing the overflow trigger.
    const allBetweenDivs = countBetweenDividers(activeButtons.length);
    const totalCount = activeButtons.length + allBetweenDivs;
    const totalAllWidth = activeButtons.length * itemW + allBetweenDivs * dividerW + Math.max(0, totalCount - 1) * gap;

    if (totalAllWidth <= available) {
      for (let i = 0; i < activeButtons.length; i++) activeButtons[i].classList.remove(OVERFLOW_CLASS);
      for (let i = 0; i < allDividers.length; i++) allDividers[i].classList.remove(OVERFLOW_CLASS);
      if (trigger) {
        trigger.classList.remove(OVERFLOW_ACTIVE_CLASS);
        trigger.setAttribute('aria-expanded', 'false');
      }
      return [];
    }

    // Pass 2: reserve space for #btn-header-overflow and overflow right-side buttons.
    const budget = Math.max(0, available - triggerW - gap);
    let keptCount = 0;
    for (let k = 1; k <= activeButtons.length; k++) {
      const divs = countBetweenDividers(k);
      const items = k + divs;
      const needed = k * itemW + divs * dividerW + Math.max(0, items - 1) * gap;
      if (needed <= budget) {
        keptCount = k;
      } else {
        break;
      }
    }

    const overflowed = [];
    for (let i = 0; i < activeButtons.length; i++) {
      const isOver = i >= keptCount;
      activeButtons[i].classList.toggle(OVERFLOW_CLASS, isOver);
      if (isOver) overflowed.push(activeButtons[i]);
    }

    // Collapse dividers that do not sit between two visible (non-overflowed) buttons.
    let pendingDiv = null;
    let seenVisible = false;
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i];
      if (hasClass(el, surface.dividerClass)) {
        if (!hasClass(el, HIDDEN_CLASS) && !hasClass(el, 'hidden')) {
          el.classList.add(OVERFLOW_CLASS);
          if (seenVisible) pendingDiv = el;
        }
      } else if (surface.isItem(el) && !isLayoutHiddenItem(el, d) && !hasClass(el, 'hidden') && !hasClass(el, OVERFLOW_CLASS)) {
        if (pendingDiv) {
          pendingDiv.classList.remove(OVERFLOW_CLASS);
          pendingDiv = null;
        }
        seenVisible = true;
      }
    }

    const triggerActive = overflowed.length > 0;
    if (trigger) {
      trigger.classList.toggle(OVERFLOW_ACTIVE_CLASS, triggerActive);
      if (!triggerActive) trigger.setAttribute('aria-expanded', 'false');
    }
    return overflowed;
  }

  function onToolbarLayoutChange(fn) {
    if (typeof fn === 'function' && toolbarChangeListeners.indexOf(fn) === -1) {
      toolbarChangeListeners.push(fn);
    }
  }

  function applyAll(config, doc, opts) {
    const general = (config && config.general) || {};
    apply('toolbar', general.toolbarLayout, doc, opts);
    if (!(opts && opts.deferContext)) {
      apply('context', general.contextMenuLayout, doc, opts);
    }
  }

  // O(1): lets the right-click handler skip an empty menu without looking at the DOM.
  function hasVisibleItems(name) {
    const visible = state[name] && state[name].visible;
    return visible === null || visible > 0;
  }

  // The layout objects live in config.general and are edited in place.
  function ensureLayout(config, name) {
    const key = SURFACES[name].key;
    if (!config.general) config.general = {};
    const layout = config.general[key];
    if (!layout || typeof layout !== 'object') config.general[key] = { order: [], hidden: [] };
    else {
      layout.order = strings(layout.order);
      layout.hidden = strings(layout.hidden);
    }
    return config.general[key];
  }

  function setVisible(name, layout, id, visible, doc) {
    if (SURFACES[name].locked[id]) return;
    const hidden = new Set(strings(layout.hidden));
    if (visible) hidden.delete(id); else hidden.add(id);
    layout.hidden = Array.from(hidden);
    apply(name, layout, doc);
  }

  // Moves an item up (-1) or down (+1) inside its own group. Returns whether it moved.
  function move(name, layout, id, delta, doc) {
    const surface = SURFACES[name];
    const container = (doc || global.document).getElementById(surface.containerId);
    if (!container) return false;
    const { groups } = readGroups(surface, container);
    for (const group of groups) {
      const i = group.findIndex((el) => el.id === id);
      if (i < 0) continue;
      const j = i + delta;
      if (j < 0 || j >= group.length) return false;
      const swapped = group.slice();
      [swapped[i], swapped[j]] = [swapped[j], swapped[i]];
      const order = [];
      groups.forEach((g) => (g === group ? swapped : g).forEach((el) => order.push(el.id)));
      layout.order = order;
      apply(name, layout, doc);
      return true;
    }
    return false;
  }

  function reset(name, layout, doc) {
    const def = defaultLayout(name);
    layout.order = def.order;
    layout.hidden = def.hidden;
    apply(name, layout, doc);
  }

  const CHEVRON_ATTRS = 'width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  const CHEVRON = {
    up: `<svg ${CHEVRON_ATTRS}><polyline points="18 15 12 9 6 15"></polyline></svg>`,
    down: `<svg ${CHEVRON_ATTRS}><polyline points="6 9 12 15 18 9"></polyline></svg>`
  };

  function formatItemLabel(template, fallbackAction, itemName) {
    if (template) {
      return template.indexOf('{item}') >= 0 ? template.replace('{item}', () => itemName) : `${template}: ${itemName}`;
    }
    if (fallbackAction) {
      return itemName ? `${fallbackAction}: ${itemName}` : fallbackAction;
    }
    return itemName || '';
  }

  // Builds the settings rows for one surface: a checkbox (shown/hidden), the item's own icon and
  // name, and up/down arrows that reorder inside its group. Called only when the section is open.
  // opts: { labels: { up, down, moveItemUp, moveItemDown, movedUp, movedDown, locked }, onChange(), doc, a11y }
  function renderEditor(name, host, layout, opts, focusTarget) {
    const surface = SURFACES[name];
    const doc = (opts && opts.doc) || global.document;
    const labels = (opts && opts.labels) || {};
    const onChange = (opts && opts.onChange) || function () {};
    const container = doc.getElementById(surface.containerId);
    host.textContent = '';
    if (!container) return;

    const rerender = (target) => { renderEditor(name, host, layout, opts, target); onChange(); };
    const { groups } = readGroups(surface, container);
    let pendingFocus = null;

    groups.forEach((group) => {
      if (!group.length) return;
      const groupEl = doc.createElement('div');
      groupEl.className = 'layout-group';

      group.forEach((item, i) => {
        const row = doc.createElement('div');
        row.className = 'layout-row';

        const checkId = `layout-${name}-${item.id}`;
        const itemName = surface.label(item);

        const check = doc.createElement('input');
        check.type = 'checkbox';
        check.id = checkId;
        check.checked = !hasClass(item, HIDDEN_CLASS);
        const locked = !!surface.locked[item.id];
        check.disabled = locked;
        if (locked && labels.locked) row.title = labels.locked;
        check.addEventListener('change', () => {
          setVisible(name, layout, item.id, check.checked, doc);
          onChange();
        });

        const icon = doc.createElement('span');
        icon.className = 'layout-icon';
        const svg = item.querySelector('svg');
        if (svg) {
          const clonedSvg = svg.cloneNode(true);
          if (typeof clonedSvg.setAttribute === 'function') clonedSvg.setAttribute('aria-hidden', 'true');
          icon.appendChild(clonedSvg);
        }

        const label = doc.createElement('label');
        label.className = 'layout-label';
        label.htmlFor = checkId;
        if (typeof label.setAttribute === 'function') label.setAttribute('for', checkId);
        label.textContent = itemName;

        const arrow = (dir, disabled) => {
          const button = doc.createElement('button');
          button.type = 'button';
          button.className = 'btn-icon layout-move';
          button.innerHTML = CHEVRON[dir];
          const template = dir === 'up' ? labels.moveItemUp : labels.moveItemDown;
          const fallbackAction = labels[dir] || (dir === 'up' ? 'Move up' : 'Move down');
          const moveText = formatItemLabel(template, fallbackAction, itemName);
          if (moveText) {
            button.title = moveText;
            if (typeof button.setAttribute === 'function') button.setAttribute('aria-label', moveText);
          }
          button.disabled = disabled;
          button.addEventListener('click', () => {
            if (move(name, layout, item.id, dir === 'up' ? -1 : 1, doc)) {
              rerender({ itemId: item.id, dir });
              const a11y = (opts && opts.a11y) || global.A11y;
              if (a11y && typeof a11y.announce === 'function') {
                const movedTemplate = dir === 'up' ? labels.movedUp : labels.movedDown;
                const announcement = movedTemplate ? formatItemLabel(movedTemplate, '', itemName) : moveText;
                if (announcement) a11y.announce(announcement, 'polite', doc);
              }
            }
          });
          return button;
        };

        const upBtn = arrow('up', i === 0);
        const downBtn = arrow('down', i === group.length - 1);

        if (focusTarget && focusTarget.itemId === item.id) {
          const primary = focusTarget.dir === 'up' ? upBtn : downBtn;
          const opposite = focusTarget.dir === 'up' ? downBtn : upBtn;
          if (!primary.disabled) pendingFocus = primary;
          else if (!opposite.disabled) pendingFocus = opposite;
          else if (!check.disabled) pendingFocus = check;
        }

        row.appendChild(check);
        row.appendChild(icon);
        row.appendChild(label);
        row.appendChild(upBtn);
        row.appendChild(downBtn);
        groupEl.appendChild(row);
      });
      host.appendChild(groupEl);
    });

    if (pendingFocus && typeof pendingFocus.focus === 'function') {
      pendingFocus.focus();
    }
  }

  global.ChromeLayout = {
    applyAll,
    hasVisibleItems,
    ensureLayout,
    renderEditor,
    reset,
    stripShortcut,
    extractShortcut,
    calmToolbarLayout,
    CALM_TOOLBAR_HIDDEN,
    OVERFLOW_CLASS,
    OVERFLOW_ACTIVE_CLASS,
    recomputeToolbarOverflow,
    getOverflowedToolbarButtons,
    getLayoutHiddenToolbarButtons,
    onToolbarLayoutChange,
    calmContextMenuLayout,
    CALM_CONTEXT_MENU_HIDDEN,
    defaultLayout,
    syncDividers,
    // exposed for tests
    _apply: apply,
    _move: move,
    _setVisible: setVisible,
    _state: state
  };
})(typeof window !== 'undefined' ? window : globalThis);
