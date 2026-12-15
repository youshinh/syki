// Shared accessible combobox controller for command palettes (#quick-pick-modal, #scraps-search-modal).
// Applies WAI-ARIA 1.2 combobox/listbox/option semantics, live aria-activedescendant tracking,
// Home/End/Arrow navigation helpers, scrollable-region focusability, and polite result-count announcements.
(function (global) {
  'use strict';

  // ---- pure helpers (exported for Node tests) -----------------------------------------------

  function optionId(prefix, index) {
    return String(prefix || 'combobox') + '-option-' + String(index);
  }

  function nextActiveIndex(count, currentIndex, key) {
    const n = Number(count) || 0;
    if (n <= 0) return -1;
    const cur = (typeof currentIndex === 'number' && currentIndex >= 0 && currentIndex < n) ? currentIndex : 0;
    if (key === 'ArrowDown') return (cur + 1) % n;
    if (key === 'ArrowUp') return (cur - 1 + n) % n;
    if (key === 'Home') return 0;
    if (key === 'End') return n - 1;
    return null;
  }

  function formatResultCount(count, lang) {
    const n = Math.max(0, Math.trunc(Number(count) || 0));
    const isJa = lang === 'ja';
    if (n === 0) return isJa ? '0件の結果' : 'No results';
    if (isJa) return n + '件の結果';
    return n === 1 ? '1 result' : n + ' results';
  }

  // ---- DOM controller -----------------------------------------------------------------------

  function createController(cfg) {
    const input = cfg && cfg.input ? cfg.input : null;
    const listbox = cfg && cfg.listbox ? cfg.listbox : null;
    const statusEl = cfg && cfg.statusEl ? cfg.statusEl : null;
    const optionSelector = (cfg && cfg.optionSelector) || '[role="option"]';
    const idPrefix = (cfg && cfg.idPrefix) || (listbox && listbox.id) || 'combobox';
    const label = (cfg && cfg.label) || '';
    const doc = (cfg && cfg.doc) || (input && input.ownerDocument) || (typeof document !== 'undefined' ? document : null);

    let lastAnnouncement = '';
    let cachedOptions = [];
    let cachedActiveIndex = -1;

    function setEmptyContainerRole() {
      if (!listbox) return;
      if (label || listbox.getAttribute('aria-label')) {
        listbox.setAttribute('role', 'region');
      } else {
        listbox.removeAttribute('role');
      }
    }

    function init() {
      if (input) {
        input.setAttribute('role', 'combobox');
        input.setAttribute('aria-autocomplete', 'list');
        if (listbox && listbox.id) {
          input.setAttribute('aria-controls', listbox.id);
        }
        if (!input.getAttribute('aria-expanded')) {
          input.setAttribute('aria-expanded', 'false');
        }
      }
      if (listbox) {
        if (label && !listbox.getAttribute('aria-label')) {
          listbox.setAttribute('aria-label', label);
        }
        setEmptyContainerRole();
        if (listbox.getAttribute('tabindex') === null) {
          listbox.setAttribute('tabindex', '0');
        }
      }
      if (statusEl) {
        statusEl.setAttribute('role', 'status');
        statusEl.setAttribute('aria-live', 'polite');
        statusEl.setAttribute('aria-atomic', 'true');
      }
    }

    function setExpanded(expanded) {
      const isOpen = !!expanded;
      if (input) {
        input.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        if (!isOpen) {
          input.removeAttribute('aria-activedescendant');
        }
      }
      if (!isOpen) {
        cachedOptions = [];
        cachedActiveIndex = -1;
        if (statusEl) {
          statusEl.textContent = '';
          lastAnnouncement = '';
        }
      }
    }

    function announce(message) {
      if (!statusEl) return;
      const text = String(message || '').trim();
      if (!text) {
        statusEl.textContent = '';
        lastAnnouncement = '';
        return;
      }
      if (text === lastAnnouncement) {
        statusEl.textContent = '';
        statusEl.textContent = text;
      } else {
        statusEl.textContent = text;
      }
      lastAnnouncement = text;
    }

    function syncOptions(activeIndex, opts) {
      const o = opts || {};
      if (!listbox || typeof listbox.querySelectorAll !== 'function') {
        cachedOptions = [];
        cachedActiveIndex = -1;
        if (input) input.removeAttribute('aria-activedescendant');
        return null;
      }

      const options = Array.prototype.slice.call(listbox.querySelectorAll(optionSelector));
      const count = options.length;
      if (count > 0) {
        listbox.setAttribute('role', 'listbox');
      } else {
        setEmptyContainerRole();
      }
      const safeIndex = (count > 0 && typeof activeIndex === 'number' && activeIndex >= 0 && activeIndex < count)
        ? activeIndex
        : (count > 0 ? 0 : -1);
      cachedOptions = options;
      cachedActiveIndex = safeIndex;

      let activeId = null;
      for (let i = 0; i < count; i++) {
        const el = options[i];
        const id = optionId(idPrefix, i);
        el.id = id;
        el.setAttribute('role', 'option');
        const selected = i === safeIndex;
        el.setAttribute('aria-selected', selected ? 'true' : 'false');
        if (selected) activeId = id;
        if (typeof el.querySelectorAll === 'function') {
          const icons = el.querySelectorAll('.quick-pick-item-icon, svg');
          for (let j = 0; j < icons.length; j++) {
            icons[j].setAttribute('aria-hidden', 'true');
          }
        }
      }

      if (input) {
        if (activeId) {
          input.setAttribute('aria-activedescendant', activeId);
        } else {
          input.removeAttribute('aria-activedescendant');
        }
        if (count > 0) {
          input.setAttribute('aria-expanded', o.expanded === false ? 'false' : 'true');
        } else {
          input.setAttribute('aria-expanded', 'false');
        }
      }

      if (o.announce) {
        const lang = o.lang || (global.SykiI18n
          ? global.SykiI18n.getUILang({ doc: doc, defaultLang: 'en' })
          : ((doc && doc.documentElement && doc.documentElement.lang === 'ja') ? 'ja' : 'en'));
        const msg = o.announcementText !== undefined
          ? o.announcementText
          : formatResultCount(count, lang);
        announce(msg);
      }

      return activeId;
    }

    function setActiveIndex(nextIndex, opts) {
      const o = opts || {};
      const count = cachedOptions.length;
      if (count === 0) {
        return syncOptions(nextIndex, o);
      }
      const safeIndex = (typeof nextIndex === 'number' && nextIndex >= 0 && nextIndex < count)
        ? nextIndex
        : 0;
      const prevEl = (cachedActiveIndex >= 0 && cachedActiveIndex < count) ? cachedOptions[cachedActiveIndex] : null;
      const nextEl = cachedOptions[safeIndex] || null;
      if (!nextEl || nextEl.isConnected === false || (prevEl && prevEl.isConnected === false)) {
        return syncOptions(nextIndex, o);
      }

      if (prevEl && prevEl !== nextEl) {
        prevEl.setAttribute('aria-selected', 'false');
      }
      if (prevEl !== nextEl || nextEl.getAttribute('aria-selected') !== 'true') {
        nextEl.setAttribute('aria-selected', 'true');
      }
      cachedActiveIndex = safeIndex;

      const activeId = nextEl.id || optionId(idPrefix, safeIndex);
      if (!nextEl.id) {
        nextEl.id = activeId;
      }
      if (input) {
        input.setAttribute('aria-activedescendant', activeId);
        input.setAttribute('aria-expanded', o.expanded === false ? 'false' : 'true');
      }
      return activeId;
    }

    init();

    return {
      init: init,
      setExpanded: setExpanded,
      syncOptions: syncOptions,
      setActiveIndex: setActiveIndex,
      announce: announce
    };
  }

  const api = {
    optionId: optionId,
    nextActiveIndex: nextActiveIndex,
    formatResultCount: formatResultCount,
    createController: createController
  };

  global.ComboboxA11y = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
