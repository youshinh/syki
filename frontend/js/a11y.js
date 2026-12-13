// syki::sok accessibility layer. The markup grew without ARIA: the icon-only buttons are named only by their tooltip, the
// dialogs are not dialogs to a screen reader, Tab leaves an open dialog for the toolbar behind it, and the status-bar
// toggles cannot be reached from the keyboard. This module adds what is missing on the elements that already exist; it
// creates no visible UI and changes no behaviour for a mouse user.
//
//   * buttons that show only an icon or a glyph get aria-label from their title (kept in step with the UI language);
//   * every .modal-backdrop > .modal-card is a role=dialog, aria-modal, named by its heading or its first field;
//   * Tab and Shift+Tab stay inside the topmost open dialog, and when it closes focus goes back to where it was (only when
//     it would otherwise be lost on <body>: the dialogs that already hand focus to the editor keep doing that);
//   * the status-bar toggles (.clickable-badge) are role=button, in the tab order, and answer Enter and Space (they are real
//     <button>s now, which need none of this; an old <span> badge would still get it);
//   * #stat-message and the LLM indicator are polite live regions; the tab strip is a tablist with role=tab items.
(function (global) {
  'use strict';

  // Everything Tab can stop on. A <summary> (the heading of a collapsible <details>) and a contenteditable box are focusable
  // by themselves, with no tabindex: a list without them made the trap below lose track of where focus was.
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), details > summary:first-of-type, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

  // ---- pure helpers (exported for Node tests) -----------------------------------------------

  // True for a control whose visible text does not name it: nothing, only symbols/glyphs (x, an arrow, a check), or an
  // abbreviation of one or two characters (Aa, \b) when the control has a title that says what it is.
  function needsLabel(text, hasTitle) {
    const t = String(text == null ? '' : text).replace(/\s+/g, '');
    if (!t) return true;
    if (!/[\p{L}\p{N}]/u.test(t)) return true;
    return t.length <= 1 || (hasTitle === true && t.length <= 2);
  }

  // Build an accessible name from a button's visible text and title. When the button shows alphanumeric text (such as
  // "Aa" or "\b") alongside a descriptive title, prepend the visible text ("<visibleText>, <title>") per WCAG 2.2
  // SC 2.5.3 (G208) so voice control commands matching the visible label still activate the button. Pure symbol buttons
  // (".*", "✕", arrows, icons) use their localized title directly.
  function buildButtonLabel(text, title) {
    const rawText = String(text == null ? '' : text).trim();
    const rawTitle = String(title == null ? '' : title).trim();
    if (!needsLabel(rawText, !!rawTitle)) return '';
    if (rawTitle) {
      const compact = rawText.replace(/\s+/g, '');
      const hasAlnum = /[\p{L}\p{N}]/u.test(compact);
      if (hasAlnum && !rawTitle.toLowerCase().startsWith(rawText.toLowerCase())) {
        return rawText + ', ' + rawTitle;
      }
      return rawTitle;
    }
    return /^[\s×✕✖xX]+$/.test(rawText) ? closeText() : '';
  }

  // The name of a close button that has no title: a bare x (or the check glyph) in the UI language.
  function closeText() {
    let text = 'Close';
    try {
      const lang = global.document.documentElement.lang === 'ja' ? 'ja' : 'en';
      if (typeof I18N !== 'undefined' && I18N[lang] && I18N[lang].dialogClose) text = I18N[lang].dialogClose;
    } catch (e) { /* keep the English default */ }
    return text;
  }

  // Where Tab goes next inside a dialog with `count` focusable elements: `index` is where focus is now (-1 = outside).
  // Returns the index to focus, or null to let the browser move focus normally.
  function nextTrapIndex(count, index, shift) {
    if (count <= 0) return null;
    if (index < 0) return shift ? count - 1 : 0;
    if (shift && index === 0) return count - 1;
    if (!shift && index === count - 1) return 0;
    return null;
  }

  // Focus is on something inside the dialog that `items` (document order) does not list, e.g. a kind of control this file has
  // not heard of: the next listed element after it (before it for Shift+Tab), wrapping at the ends. Sending focus back to the
  // first element instead made such a control a reset button for the whole dialog. null when there is nothing to move to.
  function neighbourIndex(items, active, shift) {
    if (!items.length) return null;
    const PRECEDING = 2, FOLLOWING = 4;
    if (shift) {
      for (let i = items.length - 1; i >= 0; i--) if (active.compareDocumentPosition(items[i]) & PRECEDING) return i;
      return items.length - 1;
    }
    for (let i = 0; i < items.length; i++) if (active.compareDocumentPosition(items[i]) & FOLLOWING) return i;
    return 0;
  }

  // ---- DOM ----------------------------------------------------------------------------------

  let applyTabs = null;   // relabels the tab strip (set by markTabs)
  let lastOutside = null; // the last focused element that was not inside an open dialog
  let lastExitShortcut = 'F6'; // the active focusChrome shortcut shown in #stat-editor-exit-hint
  let dialogHeadingSeq = 0;
  const dialogState = new WeakMap();
  const watchedBodies = new WeakSet();

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    // The content of a closed <details> still reports a box but cannot take focus: ask the browser first.
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function openDialogs(doc) {
    return Array.prototype.filter.call(doc.querySelectorAll('.modal-backdrop'), function (b) { return !b.classList.contains('hidden'); });
  }

  function labelButtons(doc) {
    doc.querySelectorAll('button, [role="button"]').forEach(function (b) {
      if (b.hasAttribute('data-a11y-keep')) return;
      if (b.getAttribute('role') === 'tab') return;
      if (b.getAttribute('aria-label') && !b.hasAttribute('data-a11y-label')) return; // named by hand
      const title = b.getAttribute('title');
      const name = buildButtonLabel(b.textContent, title);
      if (name) {
        b.setAttribute('aria-label', name);
        b.setAttribute('data-a11y-label', '1'); // ours: refreshed when the language changes
      } else if (b.hasAttribute('data-a11y-label')) {
        // Our label from before the language changed ("置換" -> "Replace"): the text names the button now, so drop it.
        b.removeAttribute('aria-label');
        b.removeAttribute('data-a11y-label');
      }
    });
  }

  function markDialog(backdrop) {
    if (!backdrop || typeof backdrop.querySelector !== 'function') return null;
    const card = backdrop.querySelector('.modal-card') || backdrop.firstElementChild;
    if (!card) return null;
    if (card !== backdrop && backdrop.getAttribute && backdrop.getAttribute('role') === 'dialog') {
      ['role', 'aria-modal', 'aria-labelledby', 'aria-label'].forEach(function (attr) {
        const val = backdrop.getAttribute(attr);
        if (val !== null && !card.getAttribute(attr)) card.setAttribute(attr, val);
        if (typeof backdrop.removeAttribute === 'function') backdrop.removeAttribute(attr);
      });
    }
    if (!card.getAttribute('role')) {
      card.setAttribute('role', 'dialog');
    }
    if (card.getAttribute('role') === 'dialog') {
      if (!card.getAttribute('aria-modal')) card.setAttribute('aria-modal', 'true');
      if (!card.getAttribute('aria-labelledby') && !card.getAttribute('aria-label')) {
        const heading = card.querySelector('h1, h2, h3, h4, [id$="-title"]');
        if (heading) {
          if (!heading.id) heading.id = (backdrop.id || 'dialog') + '-heading-' + (++dialogHeadingSeq);
          card.setAttribute('aria-labelledby', heading.id);
        } else {
          const input = card.querySelector('input, textarea');
          const name = input && (input.getAttribute('aria-label') || input.getAttribute('placeholder'));
          if (name) card.setAttribute('aria-label', name);
        }
      }
    }
    return card;
  }

  function markDialogs(doc) {
    doc.querySelectorAll('.modal-backdrop').forEach(function (backdrop) {
      markDialog(backdrop);
    });
  }

  function markLiveRegions(doc) {
    const msg = doc.getElementById('stat-message');
    if (msg) { msg.setAttribute('role', 'status'); msg.setAttribute('aria-live', 'polite'); }
    const llm = doc.getElementById('stat-llm-indicator');
    if (llm) { llm.setAttribute('role', 'status'); llm.setAttribute('aria-live', 'polite'); }
    ensureLiveRegion(doc, false);
    ensureLiveRegion(doc, true);
  }

  function ensureLiveRegion(doc, assertive) {
    if (!doc || !doc.body || typeof doc.getElementById !== 'function') return null;
    const id = assertive ? 'a11y-live-assertive' : 'a11y-live-polite';
    let region = doc.getElementById(id);
    if (!region && typeof doc.createElement === 'function') {
      region = doc.createElement('div');
      region.id = id;
      region.className = 'visually-hidden';
      region.setAttribute('role', assertive ? 'alert' : 'status');
      region.setAttribute('aria-live', assertive ? 'assertive' : 'polite');
      region.setAttribute('aria-atomic', 'true');
      doc.body.appendChild(region);
    }
    return region;
  }

  // Announce a discrete status message to screen readers without moving keyboard focus.
  // politeness: 'polite' (default, ARIA22) or 'assertive' (ARIA19).
  function announce(message, politeness, doc) {
    const text = String(message == null ? '' : message).trim();
    if (!text) return '';
    doc = doc || global.document;
    const isAssertive = politeness === 'assertive';
    const region = ensureLiveRegion(doc, isAssertive);
    if (!region) return text;
    if (region.textContent === text) {
      region.textContent = '';
      const schedule = typeof global.requestAnimationFrame === 'function'
        ? global.requestAnimationFrame
        : (typeof global.setTimeout === 'function' ? function (fn) { global.setTimeout(fn, 0); } : null);
      if (schedule) {
        schedule(function () { region.textContent = text; });
      } else {
        region.textContent = text;
      }
    } else {
      region.textContent = text;
    }
    return text;
  }

  function resolveSkipTarget(doc) {
    if (!doc || typeof doc.getElementById !== 'function') return null;
    const preview = doc.getElementById('preview-pane');
    const editorPane = doc.getElementById('editor-pane');
    const previewOpen = !!(preview && preview.classList && !preview.classList.contains('hidden') &&
      (!editorPane || (editorPane.classList && editorPane.classList.contains('hidden'))));
    if (previewOpen) {
      if (typeof preview.getAttribute === 'function' && preview.getAttribute('tabindex') == null && typeof preview.setAttribute === 'function') {
        preview.setAttribute('tabindex', '-1');
      }
      return preview;
    }
    return doc.getElementById('editor') || preview;
  }

  function activateSkipLink(doc, e) {
    doc = doc || global.document;
    const target = resolveSkipTarget(doc);
    if (!target) return null;
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (typeof target.focus === 'function') target.focus();
    return target;
  }

  function wireSkipLinks(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    doc.querySelectorAll('.skip-link').forEach(function (link) {
      if (link.getAttribute && link.getAttribute('data-a11y-skip-wired') === '1') return;
      if (link.setAttribute) link.setAttribute('data-a11y-skip-wired', '1');
      if (typeof link.addEventListener === 'function') {
        link.addEventListener('click', function (e) { activateSkipLink(doc, e); });
      }
    });
  }

  function markStatusToggles(doc) {
    doc.querySelectorAll('#status-bar .clickable-badge').forEach(function (el) {
      if (el.getAttribute('role')) return;
      if (el.tagName === 'BUTTON') return; // a real button already has the role, the tab stop and Enter / Space
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
      });
    });
  }

  // A phrase of the UI language (the tables load before this file; the English default when they are not there).
  function phrase(key, fallback, doc) {
    let text = fallback;
    try {
      const targetDoc = doc || global.document;
      const lang = targetDoc && targetDoc.documentElement && targetDoc.documentElement.lang === 'ja' ? 'ja' : 'en';
      const dict = typeof I18N !== 'undefined' ? I18N : global.I18N;
      if (dict && dict[lang] && dict[lang][key]) text = dict[lang][key];
    } catch (e) { /* keep the English default */ }
    return text;
  }

  function isEditorElement(el) {
    return !!(el && (el.id === 'editor' || el.id === 'editor-secondary'));
  }

  function resolveEditorExitShortcut(shortcut) {
    const raw = typeof shortcut === 'string' ? shortcut.trim() : '';
    return raw || 'F6';
  }

  function ensureEditorDescribedBy(doc) {
    const hintId = 'stat-editor-exit-hint';
    ['editor', 'editor-secondary'].forEach(function (id) {
      const el = doc.getElementById(id);
      if (!el || typeof el.getAttribute !== 'function' || typeof el.setAttribute !== 'function') return;
      const cur = String(el.getAttribute('aria-describedby') || '').trim();
      const tokens = cur ? cur.split(/\s+/) : [];
      if (tokens.indexOf(hintId) === -1) {
        tokens.push(hintId);
        el.setAttribute('aria-describedby', tokens.join(' '));
      }
    });
  }

  function syncEditorExitHint(doc, shortcut) {
    doc = doc || global.document;
    if (!doc) return '';
    if (shortcut !== undefined) lastExitShortcut = resolveEditorExitShortcut(shortcut);
    const key = resolveEditorExitShortcut(lastExitShortcut);
    const text = phrase('editorExitHint', 'Tab: indent · {key}: exit editor', doc).replace('{key}', key);
    const hint = doc.getElementById('stat-editor-exit-hint');
    if (hint) hint.textContent = text;
    ensureEditorDescribedBy(doc);
    return text;
  }

  function updateEditorExitHintVisibility(doc, activeEl) {
    doc = doc || global.document;
    if (!doc) return false;
    const hint = doc.getElementById('stat-editor-exit-hint');
    if (!hint || !hint.classList) return false;
    const target = activeEl !== undefined ? activeEl : doc.activeElement;
    const visible = isEditorElement(target);
    if (visible) hint.classList.remove('visually-hidden');
    else hint.classList.add('visually-hidden');
    return visible;
  }

  function watchEditorFocus(doc) {
    doc.addEventListener('focusin', function (e) {
      updateEditorExitHintVisibility(doc, e && e.target ? e.target : doc.activeElement);
    });
    doc.addEventListener('focusout', function (e) {
      const next = (e && 'relatedTarget' in e && e.relatedTarget !== undefined)
        ? e.relatedTarget
        : (doc.activeElement === (e && e.target) ? null : doc.activeElement);
      updateEditorExitHintVisibility(doc, next);
    });
    updateEditorExitHintVisibility(doc, doc.activeElement);
  }

  // "Close <note>" in the UI language.
  function closeLabel(name) {
    return phrase('tabCloseLabel', 'Close {name}').replace('{name}', name);
  }

  // What a screen reader says for a tab: the note's title, and that it has unsaved changes. Made from the content it was "title ●
  // Close title" (the dot as a raw glyph, then the name of the close button inside the tab).
  function tabLabel(name, dirty) {
    return dirty ? name + ', ' + phrase('allTabsUnsaved', 'Unsaved changes') : name;
  }

  // The tabs of the index strips (v2): the left page's list, and the right page's when the view shows two pages. Each is a labeled list of
  // tabs; its name is "Tabs", or "Tabs of the left page" / "Tabs of the right page" when two pages are on screen and the strips must be told apart.
  function markTabs(doc) {
    const lists = ['tabs-list', 'tabs-list-right'].map(function (id) { return doc.getElementById(id); }).filter(Boolean);
    if (!lists.length) return;
    const right = doc.getElementById('tab-index-right');
    lists.forEach(function (list) {
      list.setAttribute('role', 'list');
      if (list.hasAttribute('aria-orientation')) list.removeAttribute('aria-orientation');
    });
    const setAttr = function (el, k, v) {
      if (el.getAttribute(k) !== v) el.setAttribute(k, v);
    };
    const rmAttr = function (el, k) {
      if (el.hasAttribute(k)) el.removeAttribute(k);
    };
    const apply = function () {
      const two = !!(right && !right.hidden);
      lists.forEach(function (list) {
        const isRight = list.id === 'tabs-list-right';
        setAttr(list, 'aria-label', isRight ? phrase('tabIndexRightAria', 'Tabs of the right page') : (two ? phrase('tabIndexLeftAria', 'Tabs of the left page') : phrase('allTabsHead', 'Tabs')));
        list.querySelectorAll('.tab-item').forEach(function (t) {
          const select = t.querySelector('.tab-select');
          if (!select) return;
          setAttr(t, 'role', 'listitem');
          rmAttr(t, 'aria-selected');
          rmAttr(t, 'aria-label');
          rmAttr(select, 'role');
          rmAttr(select, 'aria-selected');
          if (t.classList.contains('active')) {
            setAttr(select, 'aria-current', 'page');
          } else {
            rmAttr(select, 'aria-current');
          }
          const name = (select.querySelector('.tab-title') || select).textContent.replace(/[●×\s]+$/g, '').trim();
          setAttr(select, 'aria-label', tabLabel(name, !!t.querySelector('.tab-dirty-dot')));
          const close = t.querySelector('.tab-close');
          if (close) {
            if (close.tagName === 'BUTTON') {
              rmAttr(close, 'role');
            } else {
              setAttr(close, 'role', 'button');
            }
            setAttr(close, 'aria-label', closeLabel(name));
          }
        });
      });
    };
    applyTabs = apply;
    apply();
    if (global.MutationObserver) {
      const observer = new global.MutationObserver(apply);
      lists.forEach(function (list) { observer.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] }); });
      // the right strip coming or going (two note pages on screen, or not) changes what the left list is called
      if (right) observer.observe(right, { attributes: true, attributeFilter: ['hidden'] });
    }
  }

  // True when an IME composition is active (Safari reports conversion confirmation as keyCode 229).
  function isImeComposingKey(e) {
    return !!(e && (e.isComposing || e.keyCode === 229));
  }

  // Alt+M toggles floating-bar mode without intercepting Tab or Shift+Tab (WCAG 2.2 G90).
  // Uses e.code === 'KeyM' so macOS Option+M (which produces 'µ') still matches cleanly.
  function isFloatingBarModeToggleKey(e) {
    if (!e || isImeComposingKey(e)) return false;
    return !!(e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyM');
  }

  // Shared keyboard controller for non-modal floating bars (#inline-prompt-bar, #cli-filter-bar):
  // standardizes Alt+M mode toggling, Escape dismissal, and opener focus restoration while
  // leaving Tab and Shift+Tab to the browser's native focus order (WCAG 2.2 G21, G59).
  function bindFloatingBar(barEl, opts) {
    const o = opts || {};
    const doc = o.doc || (barEl && barEl.ownerDocument) || global.document;
    let opener = null;

    function rememberOpener(candidate) {
      const target = candidate !== undefined ? candidate : (doc ? doc.activeElement : null);
      if (!target || target === (doc && doc.body)) return;
      if (barEl && typeof barEl.contains === 'function' && barEl.contains(target)) return;
      opener = target;
    }

    function restoreFocus(fallbackEl) {
      const remembered = opener;
      opener = null;
      const canFocusOpener = !!(
        remembered &&
        remembered.isConnected !== false &&
        typeof remembered.focus === 'function' &&
        (!barEl || typeof barEl.contains !== 'function' || !barEl.contains(remembered)) &&
        (typeof remembered.getBoundingClientRect !== 'function' || isVisible(remembered))
      );
      if (canFocusOpener) {
        remembered.focus();
        return remembered;
      }
      const fallback = typeof fallbackEl === 'function' ? fallbackEl() : fallbackEl;
      if (fallback && typeof fallback.focus === 'function') {
        fallback.focus();
        return fallback;
      }
      return null;
    }

    function onKeyDown(e) {
      if (!e || isImeComposingKey(e)) return;
      if (typeof o.isOpen === 'function' && !o.isOpen()) return;
      if (isFloatingBarModeToggleKey(e)) {
        if (typeof o.onToggleMode === 'function') {
          e.preventDefault();
          if (typeof e.stopPropagation === 'function') e.stopPropagation();
          o.onToggleMode(e);
        }
        return;
      }
      if (e.key === 'Escape') {
        if (typeof o.onClose === 'function') {
          e.preventDefault();
          if (typeof e.stopPropagation === 'function') e.stopPropagation();
          o.onClose(e);
        }
      }
    }

    if (barEl && typeof barEl.addEventListener === 'function') {
      barEl.addEventListener('keydown', onKeyDown);
    }

    return {
      rememberOpener: rememberOpener,
      restoreFocus: restoreFocus,
      destroy: function () {
        if (barEl && typeof barEl.removeEventListener === 'function') {
          barEl.removeEventListener('keydown', onKeyDown);
        }
      }
    };
  }

  function trapTab(doc, e) {
    if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return;
    const active = doc.activeElement;
    // If focus is inside an open non-modal popover (e.g. layout adjustment popover nested inside a modal),
    // let bindPopover's keydown handler wrap Tab within the popover instead of jumping to the modal behind it.
    if (active && active.closest && active.closest('[data-a11y-popover-open="1"]')) return;
    const dialogs = openDialogs(doc);
    if (!dialogs.length) return;
    const top = dialogs[dialogs.length - 1];
    const items = Array.prototype.filter.call(top.querySelectorAll(FOCUSABLE), isVisible);
    const idx = items.indexOf(active);
    const next = (idx < 0 && active && active !== top && top.contains(active))
      ? neighbourIndex(items, active, e.shiftKey)
      : nextTrapIndex(items.length, idx, e.shiftKey);
    if (next !== null) {
      e.preventDefault();
      items[next].focus();
    }
  }

  function resolveFocusTarget(container, spec) {
    if (!spec) return null;
    if (typeof spec === 'function') return spec(container);
    if (typeof spec === 'string') return container && container.querySelector ? container.querySelector(spec) : null;
    return spec;
  }

  function isFocusableEnabled(el) {
    return !!(el && !el.disabled && typeof el.focus === 'function' && isVisible(el));
  }

  function captureOpener(doc, explicitOpener) {
    if (explicitOpener) return explicitOpener;
    const active = doc && doc.activeElement;
    if (active && active !== doc.body && !(active.closest && active.closest('.modal-backdrop'))) {
      return active;
    }
    return lastOutside;
  }

  function ensureDialogFocus(backdrop, doc, state) {
    if (!backdrop || backdrop.isConnected === false || backdrop.classList.contains('hidden')) return;
    const card = backdrop.querySelector('.modal-card') || backdrop.firstElementChild || backdrop;
    const active = doc && doc.activeElement;
    if (active && active !== doc.body && !active.disabled && card.contains && card.contains(active)) return;
    const preferred = resolveFocusTarget(card, state && state.initialFocus);
    if (isFocusableEnabled(preferred) && (!card.contains || card.contains(preferred))) {
      preferred.focus();
      return;
    }
    const items = card.querySelectorAll
      ? Array.prototype.filter.call(card.querySelectorAll(FOCUSABLE), isFocusableEnabled)
      : [];
    if (items.length > 0) {
      items[0].focus();
      return;
    }
    if (card && typeof card.setAttribute === 'function' && !card.hasAttribute('tabindex')) {
      card.setAttribute('tabindex', '-1');
    }
    if (card && typeof card.focus === 'function') card.focus();
  }

  function scheduleFocusRestore(backdrop, doc, state) {
    const opener = state && state.opener;
    const restore = function () {
      if (backdrop && backdrop.isConnected !== false && backdrop.classList && !backdrop.classList.contains('hidden')) return;
      if (openDialogs(doc).length > 0) return;
      const a = doc && doc.activeElement;
      if (a && a !== doc.body && a.isConnected !== false && !(backdrop && backdrop.contains && backdrop.contains(a))) return;
      const target = (opener && opener.isConnected !== false && !opener.disabled && isVisible(opener))
        ? opener
        : (doc && doc.getElementById ? doc.getElementById('editor') : null);
      if (target && typeof target.focus === 'function') target.focus();
    };
    if (typeof global.requestAnimationFrame === 'function') {
      global.requestAnimationFrame(restore);
    } else {
      restore();
    }
  }

  function watchDialog(backdrop, doc, options) {
    if (!backdrop || !backdrop.classList) return null;
    doc = doc || (backdrop.ownerDocument || global.document);
    markDialog(backdrop);
    let state = dialogState.get(backdrop);
    if (!state) {
      state = {
        opener: null,
        wasOpen: false,
        initialFocus: options && options.initialFocus !== undefined ? options.initialFocus : null,
        explicitOpener: options && options.opener !== undefined ? options.opener : null,
        classObserver: null
      };
      dialogState.set(backdrop, state);
    } else if (options) {
      if (options.initialFocus !== undefined) state.initialFocus = options.initialFocus;
      if (options.opener !== undefined) state.explicitOpener = options.opener;
    }

    const isOpen = !backdrop.classList.contains('hidden');
    if (isOpen && !state.wasOpen) {
      state.wasOpen = true;
      state.opener = captureOpener(doc, state.explicitOpener);
      ensureDialogFocus(backdrop, doc, state);
    }

    if (!state.classObserver && global.MutationObserver) {
      backdrop.setAttribute('data-a11y-watched', '1');
      const obs = new global.MutationObserver(function () {
        const open = !backdrop.classList.contains('hidden');
        if (open === state.wasOpen) return;
        state.wasOpen = open;
        if (open) {
          state.opener = captureOpener(doc, state.explicitOpener);
          ensureDialogFocus(backdrop, doc, state);
          return;
        }
        scheduleFocusRestore(backdrop, doc, state);
      });
      obs.observe(backdrop, { attributes: true, attributeFilter: ['class'] });
      state.classObserver = obs;
    }
    return state;
  }

  function registerDialog(backdrop, options) {
    const doc = (options && options.doc) || (backdrop && backdrop.ownerDocument) || global.document;
    return watchDialog(backdrop, doc, options || {});
  }

  function watchNewDialogs(doc) {
    if (!global.MutationObserver) return;
    doc.querySelectorAll('.modal-backdrop').forEach(function (backdrop) {
      if (backdrop.getAttribute('data-a11y-watched') === '1') return;
      watchDialog(backdrop, doc);
    });
  }

  function watchBodyForDialogs(doc) {
    if (!global.MutationObserver || !doc || !doc.body || watchedBodies.has(doc.body)) return;
    watchedBodies.add(doc.body);
    new global.MutationObserver(function (mutations) {
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.addedNodes && m.addedNodes.length) {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const node = m.addedNodes[j];
            if (node && node.nodeType === 1 && node.classList && node.classList.contains('modal-backdrop')) {
              watchDialog(node, doc);
            }
          }
        }
        if (m.removedNodes && m.removedNodes.length) {
          for (let j = 0; j < m.removedNodes.length; j++) {
            const node = m.removedNodes[j];
            if (node && node.nodeType === 1 && node.classList && node.classList.contains('modal-backdrop')) {
              const st = dialogState.get(node);
              if (st) {
                if (st.classObserver) {
                  try { st.classObserver.disconnect(); } catch (e) { /* ignore */ }
                  st.classObserver = null;
                }
                if (st.wasOpen) {
                  st.wasOpen = false;
                  scheduleFocusRestore(node, doc, st);
                }
              }
            }
          }
        }
      }
    }).observe(doc.body, { childList: true });
  }

  function watchDialogs(doc) {
    doc.addEventListener('focusin', function (e) {
      const t = e.target;
      if (t && t.closest && !t.closest('.modal-backdrop')) lastOutside = t;
    });
    doc.addEventListener('keydown', function (e) { trapTab(doc, e); }, true);
    watchNewDialogs(doc);
    watchBodyForDialogs(doc);
  }

  // Lightweight accessible popover controller modeled on status_ai.js: manages aria-expanded,
  // focus entry, Tab wrapping inside the popover, Escape dismissal with trigger focus restoration,
  // and outside click / focusout dismissal without stealing focus.
  function bindPopover(options) {
    const opts = options || {};
    const trigger = opts.trigger;
    const popover = opts.popover;
    const doc = opts.doc || (trigger && trigger.ownerDocument) || global.document;
    const win = opts.win || global;
    if (!trigger || !popover || !doc) return null;

    if (!popover.getAttribute('role')) popover.setAttribute('role', 'dialog');
    if (popover.getAttribute('role') === 'dialog' || !trigger.getAttribute('aria-haspopup')) {
      trigger.setAttribute('aria-haspopup', 'dialog');
    }
    trigger.setAttribute('aria-expanded', 'false');
    if (popover.id && !trigger.getAttribute('aria-controls')) trigger.setAttribute('aria-controls', popover.id);
    popover.setAttribute('aria-modal', 'false');

    let isOpen = !popover.classList.contains('hidden');
    if (isOpen) trigger.setAttribute('aria-expanded', 'true');

    function controls() {
      if (!popover || !popover.querySelectorAll) return [];
      return Array.prototype.filter.call(popover.querySelectorAll(FOCUSABLE), isFocusableEnabled);
    }

    function onPopKey(e) {
      if (!isOpen) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close({ focus: true });
        return;
      }
      if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return;
      const list = controls();
      if (!list.length) return;
      const active = doc.activeElement;
      const idx = list.indexOf(active);
      const next = (idx < 0 && active && active !== popover && popover.contains && popover.contains(active))
        ? neighbourIndex(list, active, e.shiftKey)
        : nextTrapIndex(list.length, idx, e.shiftKey);
      if (next !== null && list[next]) {
        e.preventDefault();
        list[next].focus();
      }
    }

    function onFocusOut(e) {
      const to = e && e.relatedTarget;
      if (!isOpen || !to) return;
      if ((popover.contains && popover.contains(to)) || to === trigger || (trigger.contains && trigger.contains(to))) return;
      close({ focus: false });
    }

    function onDocPress(e) {
      const target = e && e.target;
      if (!isOpen || !target) return;
      if ((popover.contains && popover.contains(target)) || target === trigger || (trigger.contains && trigger.contains(target))) return;
      close({ focus: false });
    }

    function onDocKey(e) {
      if (!isOpen || e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      const shouldFocus = doc.activeElement === doc.body || (popover.contains && popover.contains(doc.activeElement));
      close({ focus: shouldFocus });
    }

    function onResize() {
      if (isOpen && typeof opts.position === 'function') opts.position();
    }

    function open() {
      if (isOpen) return;
      if (typeof opts.onOpen === 'function') opts.onOpen();
      popover.classList.remove('hidden');
      if (typeof popover.setAttribute === 'function') popover.setAttribute('data-a11y-popover-open', '1');
      if (typeof opts.position === 'function') opts.position();
      isOpen = true;
      trigger.setAttribute('aria-expanded', 'true');
      doc.addEventListener('pointerdown', onDocPress, true);
      doc.addEventListener('keydown', onDocKey, true);
      if (win && typeof win.addEventListener === 'function') win.addEventListener('resize', onResize);

      const preferred = resolveFocusTarget(popover, opts.initialFocus);
      if (isFocusableEnabled(preferred)) {
        preferred.focus();
      } else {
        const first = controls()[0];
        if (first) first.focus();
        else {
          if (typeof popover.setAttribute === 'function' && !popover.hasAttribute('tabindex')) {
            popover.setAttribute('tabindex', '-1');
          }
          if (typeof popover.focus === 'function') popover.focus();
        }
      }
    }

    function close(closeOpts) {
      if (!isOpen) return;
      isOpen = false;
      popover.classList.add('hidden');
      if (typeof popover.removeAttribute === 'function') popover.removeAttribute('data-a11y-popover-open');
      trigger.setAttribute('aria-expanded', 'false');
      doc.removeEventListener('pointerdown', onDocPress, true);
      doc.removeEventListener('keydown', onDocKey, true);
      if (win && typeof win.removeEventListener === 'function') win.removeEventListener('resize', onResize);
      if (typeof opts.onClose === 'function') opts.onClose();
      if (closeOpts && closeOpts.focus && typeof trigger.focus === 'function') trigger.focus();
    }

    function onTriggerClick(e) {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (isOpen) close({ focus: true });
      else open();
    }

    const bindClick = opts.bindTriggerClick !== false;
    if (bindClick) trigger.addEventListener('click', onTriggerClick);
    popover.addEventListener('keydown', onPopKey);
    popover.addEventListener('focusout', onFocusOut);

    return {
      open: open,
      close: close,
      toggle: function () { if (isOpen) close({ focus: true }); else open(); },
      isOpen: function () { return isOpen; },
      destroy: function () {
        close({ focus: false });
        if (bindClick) trigger.removeEventListener('click', onTriggerClick);
        popover.removeEventListener('keydown', onPopKey);
        popover.removeEventListener('focusout', onFocusOut);
      }
    };
  }

  // Compute viewport-clamped fixed coordinates for an adjustment popover anchored to `triggerRect`.
  function placeAdjustPopover(triggerRect, popSize, viewport, margin) {
    const pad = typeof margin === 'number' && isFinite(margin) ? margin : 8;
    const gap = 8;
    const vw = Math.max(0, Number(viewport && viewport.width) || 0);
    const vh = Math.max(0, Number(viewport && viewport.height) || 0);
    const pw = Math.max(0, Number(popSize && popSize.width) || 0);
    const ph = Math.max(0, Number(popSize && popSize.height) || 0);
    const tr = triggerRect || { left: pad, top: pad, right: pad, bottom: pad, width: 0, height: 0 };

    // Prefer centering horizontally on the trigger, clamped inside [pad, vw - pw - pad].
    const idealLeft = tr.left + (tr.width || 0) / 2 - pw / 2;
    const maxLeft = Math.max(pad, vw - pw - pad);
    const left = Math.round(Math.min(maxLeft, Math.max(pad, idealLeft)));

    // Prefer opening below the trigger; flip above if below would clip the bottom edge.
    let top = tr.bottom + gap;
    if (top + ph > vh - pad && tr.top - gap - ph >= pad) {
      top = tr.top - gap - ph;
    }
    const maxTop = Math.max(pad, vh - ph - pad);
    top = Math.round(Math.min(maxTop, Math.max(pad, top)));

    return { left: left, top: top };
  }

  // Clamp a draggable panel's translate3d(x, y, 0) offset so the panel stays reachable inside the viewport.
  function clampPanelOffset(panelRect, currentXY, targetXY, viewport, margin) {
    const pad = typeof margin === 'number' && isFinite(margin) ? margin : 8;
    const curX = Number(currentXY && currentXY.x) || 0;
    const curY = Number(currentXY && currentXY.y) || 0;
    const tx = Number(targetXY && targetXY.x) || 0;
    const ty = Number(targetXY && targetXY.y) || 0;
    const vw = Number(viewport && viewport.width) || 0;
    const vh = Number(viewport && viewport.height) || 0;
    if (!panelRect || !(vw > 0) || !(vh > 0) || (!(panelRect.width > 0) && !(panelRect.height > 0))) {
      return { x: Math.round(tx), y: Math.round(ty) };
    }
    const baseLeft = panelRect.left - curX;
    const baseTop = panelRect.top - curY;
    const minLeft = pad;
    const maxLeft = Math.max(minLeft, vw - panelRect.width - pad);
    const clampedLeft = Math.min(maxLeft, Math.max(minLeft, baseLeft + tx));

    const minTop = pad;
    const maxTop = Math.max(minTop, vh - panelRect.height - pad);
    const clampedTop = Math.min(maxTop, Math.max(minTop, baseTop + ty));

    return {
      x: Math.round(clampedLeft - baseLeft),
      y: Math.round(clampedTop - baseTop)
    };
  }

  // Shared layout-adjustment popover controller built on A11y.bindPopover.
  // Anchors one reusable popover element to resizer triggers and draggable panel move triggers.
  function createLayoutAdjustController(options) {
    const opts = options || {};
    const doc = opts.doc || global.document;
    const win = opts.win || global;
    const popoverId = opts.id || 'layout-adjust-popover';
    if (!doc) return null;

    let popover = null;
    let activeBinding = null;
    let activeTrigger = null;
    let activeConfig = null;
    let presetButtons = [];
    let readoutEl = null;

    function ensurePopover() {
      if (popover) return popover;
      popover = doc.createElement('div');
      popover.id = popoverId;
      popover.className = 'layout-adjust-popover hidden';
      popover.setAttribute('role', 'dialog');
      popover.setAttribute('aria-modal', 'false');
      return popover;
    }

    function mountFor(trigger) {
      const pop = ensurePopover();
      const modalHost = trigger && typeof trigger.closest === 'function' ? trigger.closest('.modal-backdrop') : null;
      const targetParent = modalHost || doc.body || doc.documentElement;
      if (targetParent && pop.parentNode !== targetParent) {
        targetParent.appendChild(pop);
      }
      return pop;
    }

    function positionFor(trigger) {
      if (!popover || !trigger || typeof trigger.getBoundingClientRect !== 'function') return;
      const tr = trigger.getBoundingClientRect();
      const pr = typeof popover.getBoundingClientRect === 'function'
        ? popover.getBoundingClientRect()
        : { width: 220, height: 100 };
      const vw = (win && win.innerWidth) || (doc.documentElement && doc.documentElement.clientWidth) || 1280;
      const vh = (win && win.innerHeight) || (doc.documentElement && doc.documentElement.clientHeight) || 800;
      const pos = placeAdjustPopover(tr, { width: pr.width || 220, height: pr.height || 100 }, { width: vw, height: vh }, 8);
      if (popover.style) {
        popover.style.left = pos.left + 'px';
        popover.style.top = pos.top + 'px';
      }
    }

    function syncState() {
      if (!activeConfig) return;
      if (readoutEl && typeof activeConfig.getValueText === 'function') {
        readoutEl.textContent = String(activeConfig.getValueText() || '');
      }
      const activeId = typeof activeConfig.getActivePreset === 'function' ? activeConfig.getActivePreset() : null;
      for (let i = 0; i < presetButtons.length; i++) {
        const entry = presetButtons[i];
        const isCurrent = activeId !== null && entry.id === activeId;
        if (entry.btn.classList) entry.btn.classList.toggle('active', isCurrent);
        entry.btn.setAttribute('aria-pressed', isCurrent ? 'true' : 'false');
      }
    }

    function render(config, trigger) {
      const pop = ensurePopover();
      pop.innerHTML = '';
      presetButtons = [];
      readoutEl = null;

      const titleText = String((typeof config.title === 'function' ? config.title() : config.title) || '');
      if (titleText) pop.setAttribute('aria-label', titleText);

      const head = doc.createElement('div');
      head.className = 'layout-adjust-head';
      const titleEl = doc.createElement('span');
      titleEl.className = 'layout-adjust-title';
      titleEl.textContent = titleText;
      head.appendChild(titleEl);

      if (typeof config.getValueText === 'function') {
        readoutEl = doc.createElement('span');
        readoutEl.className = 'layout-adjust-value';
        head.appendChild(readoutEl);
      }
      pop.appendChild(head);

      const runAction = function (action) {
        if (!action || typeof action.onClick !== 'function') return;
        const msg = action.onClick();
        syncState();
        positionFor(trigger);
        if (msg) announce(msg, 'polite', doc);
      };

      const steps = Array.isArray(config.steps) ? config.steps : [];
      const reset = config.reset || null;
      if (steps.length || reset) {
        const stepRow = doc.createElement('div');
        stepRow.className = 'layout-adjust-row layout-adjust-steps';
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'layout-adjust-btn layout-adjust-step';
          btn.textContent = step.glyph || step.label || '';
          if (step.ariaLabel) {
            btn.setAttribute('aria-label', step.ariaLabel);
            btn.setAttribute('title', step.ariaLabel);
            btn.setAttribute('data-a11y-keep', '1');
          }
          if (step.id) btn.setAttribute('data-adjust-action', step.id);
          btn.addEventListener('click', function (ev) {
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
            runAction(step);
          });
          stepRow.appendChild(btn);
        }
        if (reset) {
          const resetBtn = doc.createElement('button');
          resetBtn.type = 'button';
          resetBtn.className = 'layout-adjust-btn layout-adjust-reset';
          resetBtn.textContent = reset.label || 'Reset';
          if (reset.ariaLabel) {
            resetBtn.setAttribute('aria-label', reset.ariaLabel);
            resetBtn.setAttribute('title', reset.ariaLabel);
            resetBtn.setAttribute('data-a11y-keep', '1');
          }
          resetBtn.setAttribute('data-adjust-action', 'reset');
          resetBtn.addEventListener('click', function (ev) {
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
            runAction(reset);
          });
          stepRow.appendChild(resetBtn);
        }
        pop.appendChild(stepRow);
      }

      const presets = Array.isArray(config.presets) ? config.presets : [];
      if (presets.length) {
        const presetRow = doc.createElement('div');
        presetRow.className = 'layout-adjust-row layout-adjust-presets';
        for (let i = 0; i < presets.length; i++) {
          const preset = presets[i];
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'layout-adjust-btn layout-adjust-preset';
          btn.textContent = preset.label || '';
          btn.setAttribute('aria-pressed', 'false');
          if (preset.ariaLabel) {
            btn.setAttribute('aria-label', preset.ariaLabel);
            btn.setAttribute('title', preset.ariaLabel);
            btn.setAttribute('data-a11y-keep', '1');
          }
          if (preset.id) btn.setAttribute('data-adjust-preset', preset.id);
          btn.addEventListener('click', function (ev) {
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
            runAction(preset);
          });
          presetRow.appendChild(btn);
          presetButtons.push({ id: preset.id, btn: btn });
        }
        pop.appendChild(presetRow);
      }

      syncState();
    }

    function close(closeOpts) {
      if (!activeBinding) return;
      const binding = activeBinding;
      activeBinding = null;
      activeTrigger = null;
      activeConfig = null;
      binding.close(closeOpts || { focus: false });
      binding.destroy();
    }

    function openFor(trigger, config) {
      if (!trigger || !config) return;
      if (activeTrigger === trigger && activeBinding && activeBinding.isOpen()) {
        close({ focus: true });
        return;
      }
      if (activeBinding) {
        close({ focus: false });
      }
      const pop = mountFor(trigger);
      activeTrigger = trigger;
      activeConfig = config;
      render(config, trigger);

      let closingFromBind = false;
      activeBinding = bindPopover({
        trigger: trigger,
        popover: pop,
        doc: doc,
        win: win,
        bindTriggerClick: false,
        position: function () { positionFor(trigger); },
        onClose: function () {
          if (closingFromBind) return;
          closingFromBind = true;
          const b = activeBinding;
          activeBinding = null;
          activeTrigger = null;
          activeConfig = null;
          if (b) b.destroy();
        }
      });
      if (activeBinding) activeBinding.open();
    }

    function attach(trigger, configOrFactory) {
      if (!trigger) return null;
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.setAttribute('aria-controls', popoverId);
      const onClick = function (e) {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        const cfg = typeof configOrFactory === 'function' ? configOrFactory(trigger) : configOrFactory;
        if (cfg) openFor(trigger, cfg);
      };
      trigger.addEventListener('click', onClick);
      return function detach() {
        if (activeTrigger === trigger) close({ focus: false });
        trigger.removeEventListener('click', onClick);
      };
    }

    return {
      openFor: openFor,
      close: close,
      attach: attach,
      isOpen: function () { return !!(activeBinding && activeBinding.isOpen()); },
      getPopover: function () { return popover; },
      getActiveTrigger: function () { return activeTrigger; }
    };
  }

  function labelRecordingControls(doc) {
    const host = doc.getElementById('stat-recording');
    if (!host) return;
    host.setAttribute('aria-label', phrase('voiceRecordingLabel', 'Recording') + ' - ' + phrase('voiceStopLabel', 'Stop'));
    const split = host.querySelector('.rec-split');
    if (split) {
      split.setAttribute('aria-label', phrase('voiceSplitTitle', 'Transcribe up to here and keep recording'));
    }
    const stop = host.querySelector('.rec-stop');
    if (stop) {
      stop.setAttribute('aria-label', phrase('voiceStopLabel', 'Stop'));
    }
  }

  // Everything that depends on the current text (and newly hydrated dialogs): call again after the UI language changes or a modal partial is inserted.
  function refresh(doc) {
    doc = doc || global.document;
    if (!doc) return;
    markDialogs(doc);
    watchNewDialogs(doc);
    labelButtons(doc);
    labelRecordingControls(doc);
    if (applyTabs) applyTabs();
    if (global.MenuA11y && typeof global.MenuA11y.refresh === 'function') global.MenuA11y.refresh(doc);
    syncEditorExitHint(doc);
  }

  function init(doc) {
    doc = doc || global.document;
    if (!doc || doc.documentElement.getAttribute('data-a11y') === '1') return;
    doc.documentElement.setAttribute('data-a11y', '1');
    markDialogs(doc);
    markLiveRegions(doc);
    markStatusToggles(doc);
    markTabs(doc);
    wireSkipLinks(doc);
    watchDialogs(doc);
    if (global.MenuA11y && typeof global.MenuA11y.init === 'function') global.MenuA11y.init(doc);
    watchEditorFocus(doc);
    refresh(doc);
  }

  const api = {
    init: init,
    refresh: refresh,
    registerDialog: registerDialog,
    bindPopover: bindPopover,
    placeAdjustPopover: placeAdjustPopover,
    clampPanelOffset: clampPanelOffset,
    createLayoutAdjustController: createLayoutAdjustController,
    announce: announce,
    activateSkipLink: activateSkipLink,
    wireSkipLinks: wireSkipLinks,
    needsLabel: needsLabel,
    buildButtonLabel: buildButtonLabel,
    nextTrapIndex: nextTrapIndex,
    neighbourIndex: neighbourIndex,
    trapTab: trapTab,
    isFloatingBarModeToggleKey: isFloatingBarModeToggleKey,
    bindFloatingBar: bindFloatingBar,
    syncEditorExitHint: syncEditorExitHint,
    updateEditorExitHintVisibility: updateEditorExitHintVisibility,
    resolveEditorExitShortcut: resolveEditorExitShortcut,
    FOCUSABLE: FOCUSABLE
  };
  global.A11y = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (typeof document !== 'undefined') {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () { init(document); });
    } else {
      setTimeout(function () { init(document); }, 0);
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
