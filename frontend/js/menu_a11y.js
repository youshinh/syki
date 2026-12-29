// Shared accessible menu controller for custom context menus and submenus.
// Manages WAI-ARIA menu roles, roving tabindex, keyboard navigation (ArrowDown, ArrowUp,
// Home, End, first-letter typeahead, Enter, Space, ArrowRight/ArrowLeft submenu, Escape, Tab),
// and opener focus restoration without altering pointer workflows.
(function (global) {
  'use strict';

  const MANAGED_MENU_IDS = [
    'context-menu',
    'tab-context-menu',
    'agent-tab-context-menu',
    'status-context-menu',
    'ctx-tabs-submenu',
    'ctx-format-submenu',
    'header-overflow-menu',
    'secondary-pane-overflow-menu'
  ];

  const MENU_LABELS = {
    'context-menu': { en: 'Context menu', ja: 'コンテキストメニュー' },
    'tab-context-menu': { en: 'Tab actions', ja: 'タブ操作' },
    'agent-tab-context-menu': { en: 'Agent session actions', ja: 'エージェントセッション操作' },
    'status-context-menu': { en: 'Status bar actions', ja: 'ステータスバー操作' },
    'ctx-tabs-submenu': { en: 'Open notes', ja: '開いているノート' },
    'ctx-format-submenu': { en: 'Format', ja: '書式' },
    'header-overflow-menu': { en: 'More actions', ja: 'その他の操作' },
    'secondary-pane-overflow-menu': { en: 'More actions', ja: 'その他の操作' }
  };

  const SUBMENU_LINKS = {
    'ctx-switch-tab': 'ctx-tabs-submenu',
    'ctx-format': 'ctx-format-submenu'
  };

  const SUBMENU_TRIGGERS = {
    'ctx-tabs-submenu': 'ctx-switch-tab',
    'ctx-format-submenu': 'ctx-format'
  };

  function getOverflowTrigger(doc) {
    if (!doc || typeof doc.getElementById !== 'function') return null;
    return doc.getElementById('btn-header-overflow');
  }

  function getSecondaryOverflowTrigger(doc) {
    if (!doc || typeof doc.getElementById !== 'function') return null;
    return doc.getElementById('btn-secondary-overflow');
  }

  // ---- pure helpers (exported for Node tests) -----------------------------------------------

  function hasClass(el, cls) {
    return !!(el && el.classList && typeof el.classList.contains === 'function' && el.classList.contains(cls));
  }

  function isItemVisible(item) {
    if (!item) return false;
    if (item.hidden) return false;
    if (hasClass(item, 'hidden') || hasClass(item, 'layout-hidden')) return false;
    if (typeof item.getAttribute === 'function' && item.getAttribute('aria-hidden') === 'true') return false;
    return true;
  }

  function isItemDisabled(item) {
    if (!item) return true;
    if (item.disabled) return true;
    if (hasClass(item, 'disabled')) return true;
    if (typeof item.getAttribute === 'function' && item.getAttribute('aria-disabled') === 'true') return true;
    return false;
  }

  function isItemEnabled(item) {
    return isItemVisible(item) && !isItemDisabled(item);
  }

  function getEnabledItems(items) {
    if (!items || !items.length) return [];
    const out = [];
    for (let i = 0; i < items.length; i++) {
      if (isItemEnabled(items[i])) out.push(items[i]);
    }
    return out;
  }

  function getNextIndex(items, currentIndex, delta) {
    const len = items ? items.length : 0;
    if (len === 0) return -1;
    const step = delta < 0 ? -1 : 1;
    const start = (typeof currentIndex === 'number' && currentIndex >= 0 && currentIndex < len)
      ? currentIndex
      : (step > 0 ? -1 : 0);
    for (let i = 1; i <= len; i++) {
      const idx = (start + step * i + len * 2) % len;
      if (isItemEnabled(items[idx])) return idx;
    }
    return -1;
  }

  function getEdgeIndex(items, edge) {
    const len = items ? items.length : 0;
    if (len === 0) return -1;
    if (edge === 'last') {
      for (let i = len - 1; i >= 0; i--) {
        if (isItemEnabled(items[i])) return i;
      }
      return -1;
    }
    for (let i = 0; i < len; i++) {
      if (isItemEnabled(items[i])) return i;
    }
    return -1;
  }

  function itemLabelText(item) {
    if (!item) return '';
    if (typeof item.querySelector === 'function') {
      const label = item.querySelector('.menu-label, .submenu-tab-title');
      if (label && label.textContent) return String(label.textContent).trim();
    }
    return String(item.textContent || '').trim();
  }

  function findTypeaheadIndex(items, currentIndex, key) {
    const len = items ? items.length : 0;
    if (len === 0 || !key || typeof key !== 'string') return -1;
    const ch = key.trim().toLowerCase();
    if (ch.length !== 1) return -1;
    const start = (typeof currentIndex === 'number' && currentIndex >= 0 && currentIndex < len) ? currentIndex : -1;
    for (let i = 1; i <= len; i++) {
      const idx = (start + i) % len;
      if (!isItemEnabled(items[idx])) continue;
      const text = itemLabelText(items[idx]).toLowerCase();
      if (text && text.charAt(0) === ch) return idx;
    }
    return -1;
  }

  function computeAnchorPoint(targetEl, viewport) {
    const vw = (viewport && viewport.width) || (global.window && global.window.innerWidth) || 1024;
    const vh = (viewport && viewport.height) || (global.window && global.window.innerHeight) || 768;
    const pad = 12;
    if (targetEl && typeof targetEl.getBoundingClientRect === 'function') {
      const rect = targetEl.getBoundingClientRect();
      if (rect && (rect.width > 0 || rect.height > 0)) {
        const x = Math.min(Math.max(pad, Math.round(rect.left + Math.min(24, rect.width / 2))), Math.max(pad, vw - pad));
        const y = Math.min(Math.max(pad, Math.round(rect.bottom + 2)), Math.max(pad, vh - pad));
        return { x: x, y: y };
      }
    }
    return { x: Math.round(vw / 2), y: Math.round(vh / 2) };
  }

  // ---- DOM controller -----------------------------------------------------------------------

  let recordedOpener = null;
  let submenuHandlers = {
    open: null,
    close: null
  };
  const submenuHandlersByTrigger = {};

  function getDoc(doc) {
    return doc || (typeof document !== 'undefined' ? document : null);
  }

  function menuItemsOf(menuEl) {
    if (!menuEl || typeof menuEl.querySelectorAll !== 'function') return [];
    const selector = Object.prototype.hasOwnProperty.call(SUBMENU_TRIGGERS, menuEl.id) ? '.submenu-item' : '.menu-item';
    return Array.prototype.slice.call(menuEl.querySelectorAll(selector));
  }

  function isElementFocusableVisible(el) {
    if (!el || typeof el.focus !== 'function') return false;
    if (el.isConnected === false) return false;
    if (!isItemVisible(el)) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
    if (typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      if (r && r.width === 0 && r.height === 0) return false;
    }
    return true;
  }

  function setRovingFocus(menuEl, targetItem, opts) {
    const items = menuItemsOf(menuEl);
    for (let i = 0; i < items.length; i++) {
      items[i].setAttribute('tabindex', items[i] === targetItem ? '0' : '-1');
    }
    if (targetItem && (!opts || opts.focus !== false) && typeof targetItem.focus === 'function') {
      try {
        targetItem.focus({ preventScroll: false });
      } catch (e) {
        targetItem.focus();
      }
    }
    return targetItem || null;
  }

  function syncMenu(menuEl, doc) {
    if (!menuEl) return;
    const d = getDoc(doc);
    const lang = global.SykiI18n
      ? global.SykiI18n.getUILang({ doc: d, defaultLang: 'en' })
      : ((d && d.documentElement && d.documentElement.lang === 'ja') ? 'ja' : 'en');
    if (menuEl.getAttribute('role') !== 'menu') {
      menuEl.setAttribute('role', 'menu');
    }
    const labelDef = MENU_LABELS[menuEl.id];
    if (labelDef) {
      menuEl.setAttribute('aria-label', labelDef[lang] || labelDef.en);
    }

    if (typeof menuEl.querySelectorAll === 'function') {
      const dividers = menuEl.querySelectorAll('.menu-divider');
      for (let i = 0; i < dividers.length; i++) {
        dividers[i].setAttribute('role', 'separator');
      }
      const decorative = menuEl.querySelectorAll('.menu-icon, .submenu-arrow, .tab-check');
      for (let i = 0; i < decorative.length; i++) {
        decorative[i].setAttribute('aria-hidden', 'true');
      }
    }

    const items = menuItemsOf(menuEl);
    let hasTabStop = false;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const existingRole = typeof item.getAttribute === 'function' ? item.getAttribute('role') : null;
      if (existingRole !== 'menuitemcheckbox' && existingRole !== 'menuitemradio') {
        item.setAttribute('role', 'menuitem');
      }
      const disabled = hasClass(item, 'disabled') || !!item.disabled;
      if (disabled) {
        item.setAttribute('aria-disabled', 'true');
        item.setAttribute('tabindex', '-1');
      } else {
        item.removeAttribute('aria-disabled');
        if (item.getAttribute('tabindex') === '0' && isItemVisible(item) && !hasTabStop) {
          hasTabStop = true;
        } else {
          item.setAttribute('tabindex', '-1');
        }
      }
      if (Object.prototype.hasOwnProperty.call(SUBMENU_LINKS, item.id)) {
        const subId = SUBMENU_LINKS[item.id];
        item.setAttribute('aria-haspopup', 'menu');
        item.setAttribute('aria-controls', subId);
        const sub = d && d.getElementById(subId);
        const expanded = !!(sub && !hasClass(sub, 'hidden'));
        item.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      }
    }

    if (!hasTabStop) {
      const firstIdx = getEdgeIndex(items, 'first');
      if (firstIdx >= 0) {
        items[firstIdx].setAttribute('tabindex', '0');
      }
    }

    if (menuEl.id === 'header-overflow-menu') {
      const overflowTrigger = getOverflowTrigger(d);
      if (overflowTrigger) {
        overflowTrigger.setAttribute('aria-expanded', hasClass(menuEl, 'hidden') ? 'false' : 'true');
      }
    } else if (menuEl.id === 'secondary-pane-overflow-menu') {
      const secondaryTrigger = getSecondaryOverflowTrigger(d);
      if (secondaryTrigger) {
        secondaryTrigger.setAttribute('aria-expanded', hasClass(menuEl, 'hidden') ? 'false' : 'true');
      }
    }
  }

  function restoreOpenerFocus(doc) {
    const d = getDoc(doc);
    const opener = recordedOpener;
    recordedOpener = null;
    if (opener && isElementFocusableVisible(opener)) {
      opener.focus();
      return opener;
    }
    const fallback = d && (d.getElementById('editor') || d.getElementById('editor-secondary'));
    if (fallback && isElementFocusableVisible(fallback)) {
      fallback.focus();
      return fallback;
    }
    return null;
  }

  function closeSubmenu(opts) {
    const d = getDoc(opts && opts.doc);
    const subId = (opts && opts.submenuId) || 'ctx-tabs-submenu';
    const triggerId = SUBMENU_TRIGGERS[subId] || 'ctx-switch-tab';
    const sub = d && d.getElementById(subId);
    const trigger = d && d.getElementById(triggerId);
    const named = submenuHandlersByTrigger[triggerId];
    if (named && named.close) {
      named.close(true);
    } else if (subId === 'ctx-tabs-submenu' && submenuHandlers.close) {
      submenuHandlers.close(true);
    } else if (sub) {
      sub.classList.add('hidden');
    }
    if (trigger) {
      trigger.setAttribute('aria-expanded', 'false');
      if (opts && opts.focusTrigger) {
        const parentMenu = d && d.getElementById('context-menu');
        if (parentMenu) setRovingFocus(parentMenu, trigger);
        else if (typeof trigger.focus === 'function') trigger.focus();
      }
    }
  }

  function closeAllMenus(opts) {
    const d = getDoc(opts && opts.doc);
    if (!d) return false;
    let closedAny = false;
    for (let i = 0; i < MANAGED_MENU_IDS.length; i++) {
      const el = d.getElementById(MANAGED_MENU_IDS[i]);
      if (el && !hasClass(el, 'hidden')) {
        el.classList.add('hidden');
        if (el.style && el.style.maxHeight) el.style.maxHeight = '';
        closedAny = true;
      }
    }
    if (submenuHandlers.close) {
      submenuHandlers.close(true);
    }
    const triggerKeys = Object.keys(SUBMENU_LINKS);
    for (let i = 0; i < triggerKeys.length; i++) {
      const tid = triggerKeys[i];
      const named = submenuHandlersByTrigger[tid];
      if (named && named.close) named.close(true);
      const trigger = d.getElementById(tid);
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
    }
    const overflowTrigger = getOverflowTrigger(d);
    if (overflowTrigger) overflowTrigger.setAttribute('aria-expanded', 'false');
    const secondaryTrigger = getSecondaryOverflowTrigger(d);
    if (secondaryTrigger) secondaryTrigger.setAttribute('aria-expanded', 'false');
    if (opts && opts.restoreFocus) {
      restoreOpenerFocus(d);
    } else if (opts && opts.clearOpener !== false) {
      recordedOpener = null;
    }
    return closedAny;
  }

  function hasOpenMenu(doc) {
    const d = getDoc(doc);
    if (!d) return false;
    for (let i = 0; i < MANAGED_MENU_IDS.length; i++) {
      const el = d.getElementById(MANAGED_MENU_IDS[i]);
      if (el && !hasClass(el, 'hidden')) return true;
    }
    return false;
  }

  function openMenu(menuEl, opts) {
    if (!menuEl) return null;
    const o = opts || {};
    const d = getDoc(o.doc);
    const isSubmenu = Object.prototype.hasOwnProperty.call(SUBMENU_TRIGGERS, menuEl.id);
    if (!isSubmenu) {
      if (o.opener !== undefined) {
        recordedOpener = o.opener;
      } else if (d && d.activeElement && (!menuEl.contains || !menuEl.contains(d.activeElement))) {
        recordedOpener = d.activeElement;
      }
    }
    if (menuEl.classList && typeof menuEl.classList.remove === 'function') {
      menuEl.classList.remove('hidden');
    }
    syncMenu(menuEl, d);

    const items = menuItemsOf(menuEl);
    let target = null;
    if (o.preferActive) {
      for (let i = 0; i < items.length; i++) {
        if (hasClass(items[i], 'active') && isItemEnabled(items[i])) {
          target = items[i];
          break;
        }
      }
    }
    if (!target) {
      const firstIdx = getEdgeIndex(items, 'first');
      if (firstIdx >= 0) target = items[firstIdx];
    }
    if (isSubmenu && d) {
      const trigger = d.getElementById(SUBMENU_TRIGGERS[menuEl.id]);
      if (trigger) trigger.setAttribute('aria-expanded', 'true');
    } else if (menuEl.id === 'header-overflow-menu' && d) {
      const overflowTrigger = getOverflowTrigger(d);
      if (overflowTrigger) overflowTrigger.setAttribute('aria-expanded', 'true');
    } else if (menuEl.id === 'secondary-pane-overflow-menu' && d) {
      const secondaryTrigger = getSecondaryOverflowTrigger(d);
      if (secondaryTrigger) secondaryTrigger.setAttribute('aria-expanded', 'true');
    }
    if (target) {
      setRovingFocus(menuEl, target, { focus: o.focus !== false });
    }
    return target;
  }

  function openLinkedSubmenu(triggerId, d) {
    const subId = SUBMENU_LINKS[triggerId];
    const named = submenuHandlersByTrigger[triggerId];
    if (named && named.open) {
      named.open({ focus: true });
    } else if (triggerId === 'ctx-switch-tab' && submenuHandlers.open) {
      submenuHandlers.open({ focus: true });
    } else if (d && subId) {
      const sub = d.getElementById(subId);
      if (sub) openMenu(sub, { doc: d, preferActive: triggerId === 'ctx-switch-tab', focus: true });
    }
  }

  function handleMenuKeydown(menuEl, e, doc) {
    if (!menuEl || !e) return false;
    if (e.isComposing || e.keyCode === 229) return false;
    const d = getDoc(doc);
    const items = menuItemsOf(menuEl);
    const isSubmenu = Object.prototype.hasOwnProperty.call(SUBMENU_TRIGGERS, menuEl.id);
    const active = d ? d.activeElement : null;
    const currentItem = (active && items.indexOf(active) >= 0)
      ? active
      : (e.target && items.indexOf(e.target) >= 0 ? e.target : null);
    const currentIdx = currentItem ? items.indexOf(currentItem) : -1;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      const next = getNextIndex(items, currentIdx, 1);
      if (next >= 0) setRovingFocus(menuEl, items[next]);
      return true;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const prev = getNextIndex(items, currentIdx, -1);
      if (prev >= 0) setRovingFocus(menuEl, items[prev]);
      return true;
    }

    if (e.key === 'Home') {
      e.preventDefault();
      e.stopPropagation();
      const first = getEdgeIndex(items, 'first');
      if (first >= 0) setRovingFocus(menuEl, items[first]);
      return true;
    }

    if (e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      const last = getEdgeIndex(items, 'last');
      if (last >= 0) setRovingFocus(menuEl, items[last]);
      return true;
    }

    if (e.key === 'ArrowRight' && !isSubmenu && currentItem && Object.prototype.hasOwnProperty.call(SUBMENU_LINKS, currentItem.id)) {
      e.preventDefault();
      e.stopPropagation();
      openLinkedSubmenu(currentItem.id, d);
      return true;
    }

    if (e.key === 'ArrowLeft' && isSubmenu) {
      e.preventDefault();
      e.stopPropagation();
      closeSubmenu({ doc: d, submenuId: menuEl.id, focusTrigger: true });
      return true;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (isSubmenu) {
        closeSubmenu({ doc: d, submenuId: menuEl.id, focusTrigger: true });
      } else {
        closeAllMenus({ doc: d, restoreFocus: true });
      }
      return true;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      closeAllMenus({ doc: d, restoreFocus: true });
      return true;
    }

    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      if (!currentItem || !isItemEnabled(currentItem)) return true;
      if (!isSubmenu && Object.prototype.hasOwnProperty.call(SUBMENU_LINKS, currentItem.id)) {
        openLinkedSubmenu(currentItem.id, d);
        return true;
      }
      if (typeof currentItem.click === 'function') {
        currentItem.click();
      }
      return true;
    }

    if (!e.ctrlKey && !e.altKey && !e.metaKey && typeof e.key === 'string' && e.key.length === 1 && e.key !== ' ') {
      const match = findTypeaheadIndex(items, currentIdx, e.key);
      if (match >= 0) {
        e.preventDefault();
        e.stopPropagation();
        setRovingFocus(menuEl, items[match]);
        return true;
      }
    }

    return false;
  }

  function registerSubmenuHandlers(triggerIdOrHandlers, maybeHandlers) {
    if (typeof triggerIdOrHandlers === 'string') {
      submenuHandlersByTrigger[triggerIdOrHandlers] = {
        open: (maybeHandlers && typeof maybeHandlers.open === 'function') ? maybeHandlers.open : null,
        close: (maybeHandlers && typeof maybeHandlers.close === 'function') ? maybeHandlers.close : null
      };
      return;
    }
    const handlers = triggerIdOrHandlers;
    submenuHandlers = {
      open: (handlers && typeof handlers.open === 'function') ? handlers.open : null,
      close: (handlers && typeof handlers.close === 'function') ? handlers.close : null
    };
  }

  function attachMenu(menuEl, doc) {
    if (!menuEl) return;
    syncMenu(menuEl, doc);
    if (menuEl.getAttribute('data-menu-a11y') === '1') return;
    menuEl.setAttribute('data-menu-a11y', '1');
    if (typeof menuEl.addEventListener === 'function') {
      menuEl.addEventListener('keydown', function (e) {
        handleMenuKeydown(menuEl, e, doc);
      });
    }
  }

  function refresh(doc) {
    const d = getDoc(doc);
    if (!d) return;
    for (let i = 0; i < MANAGED_MENU_IDS.length; i++) {
      const el = d.getElementById(MANAGED_MENU_IDS[i]);
      if (el) syncMenu(el, d);
    }
  }

  function init(doc) {
    const d = getDoc(doc);
    if (!d) return;
    for (let i = 0; i < MANAGED_MENU_IDS.length; i++) {
      const el = d.getElementById(MANAGED_MENU_IDS[i]);
      if (el) attachMenu(el, d);
    }
  }

  const api = {
    MANAGED_MENU_IDS: MANAGED_MENU_IDS,
    isItemVisible: isItemVisible,
    isItemDisabled: isItemDisabled,
    isItemEnabled: isItemEnabled,
    getEnabledItems: getEnabledItems,
    getNextIndex: getNextIndex,
    getEdgeIndex: getEdgeIndex,
    findTypeaheadIndex: findTypeaheadIndex,
    computeAnchorPoint: computeAnchorPoint,
    init: init,
    refresh: refresh,
    syncMenu: syncMenu,
    openMenu: openMenu,
    closeSubmenu: closeSubmenu,
    closeAllMenus: closeAllMenus,
    hasOpenMenu: hasOpenMenu,
    handleMenuKeydown: handleMenuKeydown,
    registerSubmenuHandlers: registerSubmenuHandlers
  };

  global.MenuA11y = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
