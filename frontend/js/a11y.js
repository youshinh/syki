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
    return phrase('dialogClose', 'Close', global.document);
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

  const DIALOG_SELECTOR = '.modal-backdrop, [data-a11y-dialog="true"]';

  function isA11yDialog(el) {
    return !!(el && typeof el.getAttribute === 'function' && el.getAttribute('data-a11y-dialog') === 'true');
  }

  function isDialogElement(el) {
    if (!el || el.nodeType !== 1) return false;
    return !!((el.classList && el.classList.contains('modal-backdrop')) || isA11yDialog(el));
  }

  function closestDialog(el) {
    if (!el || typeof el.closest !== 'function') return null;
    return el.closest('.modal-backdrop') || el.closest('[data-a11y-dialog="true"]');
  }

  function dialogCardOf(backdrop) {
    if (!backdrop) return null;
    const modalCard = typeof backdrop.querySelector === 'function' ? backdrop.querySelector('.modal-card') : null;
    if (modalCard) return modalCard;
    if (isA11yDialog(backdrop)) return backdrop;
    return backdrop.firstElementChild || null;
  }

  function openDialogs(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    return Array.prototype.filter.call(doc.querySelectorAll(DIALOG_SELECTOR), function (b) {
      if (b.classList && b.classList.contains('hidden')) return false;
      if (b.closest && b.closest('.hidden')) return false;
      return true;
    });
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
    const card = dialogCardOf(backdrop);
    if (!card) return null;
    const backdropRole = backdrop.getAttribute && backdrop.getAttribute('role');
    if (card !== backdrop && (backdropRole === 'dialog' || backdropRole === 'alertdialog')) {
      ['role', 'aria-modal', 'aria-labelledby', 'aria-label', 'aria-describedby'].forEach(function (attr) {
        const val = backdrop.getAttribute(attr);
        if (val !== null && !card.getAttribute(attr)) card.setAttribute(attr, val);
        if (typeof backdrop.removeAttribute === 'function') backdrop.removeAttribute(attr);
      });
    }
    if (!card.getAttribute('role')) {
      card.setAttribute('role', 'dialog');
    }
    const cardRole = card.getAttribute('role');
    if (cardRole === 'dialog' || cardRole === 'alertdialog') {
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
    doc.querySelectorAll(DIALOG_SELECTOR).forEach(function (backdrop) {
      markDialog(backdrop);
    });
  }

  function markLiveRegions(doc) {
    const msg = doc.getElementById('stat-message');
    if (msg) {
      msg.setAttribute('role', 'status');
      if (msg.getAttribute('aria-live') !== 'off') msg.setAttribute('aria-live', 'polite');
    }
    const llm = doc.getElementById('stat-llm-indicator');
    if (llm) { llm.setAttribute('role', 'status'); llm.setAttribute('aria-live', 'polite'); }
    const loopBadge = doc.getElementById('pty-loop-badge');
    if (loopBadge) {
      loopBadge.setAttribute('role', 'status');
      loopBadge.setAttribute('aria-atomic', 'true');
      if (loopBadge.getAttribute('aria-live') !== 'off') loopBadge.setAttribute('aria-live', 'polite');
    }
    const toast = doc.getElementById('floating-toast');
    if (toast) {
      toast.setAttribute('role', 'region');
      toast.setAttribute('aria-label', phrase('floatingToastRegion', 'Notification', doc));
    }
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

  function resolveI18n() {
    if (global.SykiI18n) return global.SykiI18n;
    try { return typeof require === 'function' ? require('./i18n.js') : null; } catch (e) { return null; }
  }

  // A phrase of the UI language (the tables load before this file; the English default when they are not there).
  function phrase(key, fallback, doc) {
    const i18n = resolveI18n();
    if (i18n && typeof i18n.translate === 'function') {
      return i18n.translate(key, {
        doc: doc || global.document,
        defaultLang: 'en',
        fallback: fallback
      });
    }
    return fallback !== undefined ? fallback : key;
  }

  function isEditorElement(el) {
    if (!el) return false;
    if (el.id === 'editor' || el.id === 'editor-secondary') return true;
    return !!(typeof el.closest === 'function' && el.closest('#editor, #editor-secondary'));
  }

  function isTerminalInputElement(el) {
    if (!el || typeof el.closest !== 'function') return false;
    if (!el.closest('#secondary-agent-pane')) return false;
    return el.tagName === 'TEXTAREA' && !!(el.classList && typeof el.classList.contains === 'function' && el.classList.contains('xterm-helper-textarea'));
  }

  function resolveEditorExitShortcut(shortcut) {
    const raw = typeof shortcut === 'string' ? shortcut.trim() : '';
    return raw || 'F6';
  }

  function syncDescribedByToken(el, tokenId, active) {
    if (!el || !tokenId || typeof el.getAttribute !== 'function' || typeof el.setAttribute !== 'function') return;
    const cur = String(el.getAttribute('aria-describedby') || '').trim();
    const tokens = cur ? cur.split(/\s+/).filter(function (tok) { return tok && tok !== tokenId; }) : [];
    if (active) tokens.push(tokenId);
    if (tokens.length > 0) {
      el.setAttribute('aria-describedby', tokens.join(' '));
    } else if (typeof el.removeAttribute === 'function') {
      el.removeAttribute('aria-describedby');
    } else {
      el.setAttribute('aria-describedby', '');
    }
  }

  function ensureDescribedByToken(el, hintId) {
    syncDescribedByToken(el, hintId, true);
  }

  function handleEscapeClose(e, onClose) {
    if (e.key !== 'Escape' || typeof onClose !== 'function') return false;
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    onClose(e);
    return true;
  }

  function ensureEditorDescribedBy(doc) {
    const hintId = 'stat-editor-exit-hint';
    ['editor', 'editor-secondary'].forEach(function (id) {
      const el = doc.getElementById(id);
      const target = (el && el.__sykiVirtualEditor && el.__sykiVirtualEditor.inputEl)
        ? el.__sykiVirtualEditor.inputEl
        : el;
      ensureDescribedByToken(target, hintId);
    });
  }

  function ensureTerminalDescribedBy(doc, root) {
    doc = doc || global.document;
    const hintId = 'stat-terminal-exit-hint';
    const scope = root || (doc && typeof doc.getElementById === 'function' ? doc.getElementById('secondary-agent-pane') : null);
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    const inputs = scope.querySelectorAll('textarea.xterm-helper-textarea');
    if (!inputs || typeof inputs.length !== 'number') return;
    for (let i = 0; i < inputs.length; i++) {
      ensureDescribedByToken(inputs[i], hintId);
    }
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
    const termText = phrase('terminalExitHint', 'Tab: terminal input · {key}: exit terminal', doc).replace('{key}', key);
    const termHint = doc.getElementById('stat-terminal-exit-hint');
    if (termHint) termHint.textContent = termText;
    ensureTerminalDescribedBy(doc);
    return text;
  }

  function updateEditorExitHintVisibility(doc, activeEl) {
    doc = doc || global.document;
    if (!doc) return false;
    const target = activeEl !== undefined ? activeEl : doc.activeElement;
    const editorVisible = isEditorElement(target);
    const terminalVisible = isTerminalInputElement(target);
    const hint = doc.getElementById('stat-editor-exit-hint');
    if (hint && hint.classList) {
      if (editorVisible) hint.classList.remove('visually-hidden');
      else hint.classList.add('visually-hidden');
    }
    const termHint = doc.getElementById('stat-terminal-exit-hint');
    if (termHint && termHint.classList) {
      if (terminalVisible) {
        ensureDescribedByToken(target, 'stat-terminal-exit-hint');
        termHint.classList.remove('visually-hidden');
      } else {
        termHint.classList.add('visually-hidden');
      }
    }
    return editorVisible || terminalVisible;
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

  function containsNode(parent, node) {
    return !!(parent && node && typeof parent.contains === 'function' && parent.contains(node));
  }

  function canFocusNode(node, doc) {
    if (!node || (doc && node === doc.body)) return false;
    if (node.disabled || node.hidden || node.isConnected === false || typeof node.focus !== 'function') return false;
    for (let cur = node; cur && cur !== doc && cur !== (doc && doc.body); cur = cur.parentElement || cur.parentNode) {
      if (cur.hidden || (cur.classList && typeof cur.classList.contains === 'function' && cur.classList.contains('hidden'))) return false;
    }
    if (typeof node.getBoundingClientRect === 'function' && !isVisible(node)) return false;
    return true;
  }

  function collectFocusCandidates(input, out) {
    if (!input) return;
    if (typeof input === 'function') {
      collectFocusCandidates(input(), out);
      return;
    }
    if (Array.isArray(input)) {
      for (let i = 0; i < input.length; i++) {
        collectFocusCandidates(input[i], out);
      }
      return;
    }
    out.push(input);
  }

  function findNearbyFocusable(container, doc) {
    let scope = container && container.parentElement ? container.parentElement : null;
    while (scope && scope !== (doc && doc.body)) {
      if (typeof scope.querySelectorAll === 'function') {
        const list = scope.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])');
        for (let i = 0; i < list.length; i++) {
          const el = list[i];
          if (!containsNode(container, el) && canFocusNode(el, doc)) return el;
        }
      }
      scope = scope.parentElement;
    }
    return null;
  }

  function restoreFocus(doc, candidates, container, opts) {
    const ownerDoc = doc || global.document;
    const list = [];
    collectFocusCandidates(candidates, list);
    for (let i = 0; i < list.length; i++) {
      const target = list[i];
      if (!containsNode(container, target) && canFocusNode(target, ownerDoc)) {
        target.focus();
        return target;
      }
    }
    if (opts && opts.fallback !== undefined) {
      const fallback = typeof opts.fallback === 'function' ? opts.fallback() : opts.fallback;
      if (fallback && typeof fallback.focus === 'function') {
        fallback.focus();
        return fallback;
      }
    }
    if (opts && opts.findNearby) {
      const nearby = findNearbyFocusable(container, ownerDoc);
      if (nearby) {
        nearby.focus();
        return nearby;
      }
    }
    return null;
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
      const target = candidate !== undefined ? candidate : captureOpener(doc, null, barEl);
      if (!target || target === (doc && doc.body) || containsNode(barEl, target)) return;
      opener = target;
    }

    function restoreBarFocus(fallbackEl) {
      const remembered = opener;
      opener = null;
      return restoreFocus(doc, remembered, barEl, { fallback: fallbackEl });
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
      handleEscapeClose(e, o.onClose);
    }

    if (barEl && typeof barEl.addEventListener === 'function') {
      barEl.addEventListener('keydown', onKeyDown);
    }

    return {
      rememberOpener: rememberOpener,
      restoreFocus: restoreBarFocus,
      destroy: function () {
        if (barEl && typeof barEl.removeEventListener === 'function') {
          barEl.removeEventListener('keydown', onKeyDown);
        }
      }
    };
  }

  // Shared accessibility controller for non-modal voice recovery surfaces
  // (#voice-inline-banner, #voice-recovery-bar, #voice-rescue-pill):
  // standardizes opener capture, safe focus restoration, in-surface focus handoff,
  // and Escape dismissal without trapping Tab/Shift+Tab or stealing focus on open (WCAG 2.2 G59).
  function bindRecoverySurface(surfaceEl, opts) {
    const o = opts || {};
    const doc = o.doc || (surfaceEl && surfaceEl.ownerDocument) || global.document;
    let opener = null;
    let focusInside = false;

    function resolveFallback(fallbackEl) {
      const candidate = fallbackEl !== undefined ? fallbackEl : o.fallbackFocus;
      if (typeof candidate === 'function') return candidate();
      if (candidate) return candidate;
      return doc && typeof doc.getElementById === 'function' ? doc.getElementById('editor') : null;
    }

    function rememberOpener(candidate) {
      const target = candidate !== undefined ? candidate : captureOpener(doc, null, surfaceEl);
      if (!target || target === (doc && doc.body) || containsNode(surfaceEl, target)) return;
      opener = target;
    }

    function restoreSurfaceFocus(fallbackEl) {
      const remembered = opener;
      const active = doc ? doc.activeElement : null;
      const shouldRestore = !active || active === (doc && doc.body) || containsNode(surfaceEl, active);
      opener = null;
      focusInside = false;
      if (!shouldRestore) return null;
      return restoreFocus(doc, remembered, surfaceEl, {
        fallback: function () { return resolveFallback(fallbackEl); }
      });
    }

    function handoffFocus(preferredTargets, fallbackEl) {
      const active = doc ? doc.activeElement : null;
      const activeInSurface = containsNode(surfaceEl, active);
      const activeLostToBody = (!active || active === (doc && doc.body)) && focusInside;
      if (!activeInSurface && !activeLostToBody) return null;
      if (activeInSurface && canFocusNode(active, doc)) return active;

      const list = Array.isArray(preferredTargets) ? preferredTargets : (preferredTargets ? [preferredTargets] : []);
      for (let i = 0; i < list.length; i++) {
        const candidate = typeof list[i] === 'function' ? list[i]() : list[i];
        if (candidate && containsNode(surfaceEl, candidate) && canFocusNode(candidate, doc)) {
          candidate.focus();
          focusInside = true;
          return candidate;
        }
      }
      if (surfaceEl && typeof surfaceEl.querySelectorAll === 'function') {
        const items = Array.prototype.filter.call(surfaceEl.querySelectorAll(FOCUSABLE), function (el) {
          return canFocusNode(el, doc);
        });
        if (items.length > 0) {
          items[0].focus();
          focusInside = true;
          return items[0];
        }
      }
      return restoreSurfaceFocus(fallbackEl);
    }

    function onFocusIn(e) {
      if (containsNode(surfaceEl, e && e.target)) focusInside = true;
    }

    function onFocusOut(e) {
      const next = e && e.relatedTarget;
      if (next && !containsNode(surfaceEl, next) && next !== (doc && doc.body)) {
        focusInside = false;
      }
    }

    function onKeyDown(e) {
      if (!e || isImeComposingKey(e)) return;
      if (typeof o.isOpen === 'function' && !o.isOpen()) return;
      handleEscapeClose(e, o.onClose);
    }

    if (surfaceEl && typeof surfaceEl.addEventListener === 'function') {
      surfaceEl.addEventListener('keydown', onKeyDown);
      surfaceEl.addEventListener('focusin', onFocusIn);
      surfaceEl.addEventListener('focusout', onFocusOut);
    }

    return {
      rememberOpener: rememberOpener,
      restoreFocus: restoreSurfaceFocus,
      handoffFocus: handoffFocus,
      destroy: function () {
        focusInside = false;
        opener = null;
        if (surfaceEl && typeof surfaceEl.removeEventListener === 'function') {
          surfaceEl.removeEventListener('keydown', onKeyDown);
          surfaceEl.removeEventListener('focusin', onFocusIn);
          surfaceEl.removeEventListener('focusout', onFocusOut);
        }
      }
    };
  }

  function activeInteractiveToast(doc) {
    if (!doc || typeof doc.getElementById !== 'function') return null;
    const toast = doc.getElementById('floating-toast');
    if (!toast || !toast.classList) return null;
    if (toast.classList.contains('hidden')) return null;
    if (!toast.classList.contains('floating-toast-interactive')) return null;
    if (typeof toast.getAttribute === 'function' && toast.getAttribute('aria-hidden') === 'true') return null;
    if (typeof toast.closest === 'function' && toast.closest('.hidden')) return null;
    return toast;
  }

  function trapTab(doc, e) {
    if (!e || isImeComposingKey(e)) return;
    if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return;
    const dialogs = openDialogs(doc);
    if (!dialogs.length) return;
    const top = dialogs[dialogs.length - 1];
    const modalItems = top.querySelectorAll ? Array.prototype.filter.call(top.querySelectorAll(FOCUSABLE), isVisible) : [];
    const toast = activeInteractiveToast(doc);
    const toastItems = (toast && toast !== top && !(top.contains && top.contains(toast)) && typeof toast.querySelectorAll === 'function')
      ? Array.prototype.filter.call(toast.querySelectorAll(FOCUSABLE), isVisible)
      : [];
    const items = toastItems.length ? modalItems.concat(toastItems) : modalItems;
    if (!items.length) return;
    const active = doc.activeElement;
    const idx = items.indexOf(active);
    let next = null;
    if (toastItems.length && modalItems.length && idx >= 0) {
      if (!e.shiftKey && idx === modalItems.length - 1) {
        next = modalItems.length;
      } else if (e.shiftKey && idx === modalItems.length) {
        next = modalItems.length - 1;
      } else {
        next = nextTrapIndex(items.length, idx, e.shiftKey);
      }
    } else if (idx < 0 && active && active !== top && top.contains && top.contains(active)) {
      next = neighbourIndex(modalItems.length ? modalItems : items, active, e.shiftKey);
    } else if (idx < 0 && toast && active && active !== toast && toast.contains && toast.contains(active)) {
      const localNext = neighbourIndex(toastItems, active, e.shiftKey);
      next = localNext !== null ? modalItems.length + localNext : null;
    } else {
      next = nextTrapIndex(items.length, idx, e.shiftKey);
    }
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
    if (!el || el.disabled || typeof el.focus !== 'function') return false;
    if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains('hidden')) return false;
    return isVisible(el);
  }

  function captureOpener(doc, explicitOpener, container) {
    if (explicitOpener !== undefined && explicitOpener !== null) {
      const explicitList = [];
      collectFocusCandidates(explicitOpener, explicitList);
      if (explicitList.length > 0) return explicitList[0];
    }
    const active = doc && doc.activeElement;
    if (container !== undefined) {
      if (!active || active === (doc && doc.body) || containsNode(container, active)) return null;
      return active;
    }
    if (active && active !== doc.body && !closestDialog(active)) {
      return active;
    }
    return lastOutside;
  }

  function ensureDialogFocus(backdrop, doc, state) {
    if (!backdrop || backdrop.isConnected === false || (backdrop.classList && backdrop.classList.contains('hidden'))) return;
    const card = dialogCardOf(backdrop) || backdrop;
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
    const fallbackFocus = state && state.fallbackFocus;
    const restore = function () {
      if (backdrop && backdrop.isConnected !== false && backdrop.classList && !backdrop.classList.contains('hidden')) return;
      if (openDialogs(doc).length > 0) return;
      const a = doc && doc.activeElement;
      if (a && a !== doc.body && a.isConnected !== false && !(backdrop && backdrop.contains && backdrop.contains(a))) return;
      let target = null;
      if (opener && opener.isConnected !== false && !opener.disabled && isVisible(opener)) {
        target = opener;
      } else if (fallbackFocus) {
        const fb = resolveFocusTarget(doc, fallbackFocus);
        if (fb && fb.isConnected !== false && !fb.disabled && isVisible(fb)) target = fb;
      }
      if (!target && doc && doc.getElementById) {
        target = doc.getElementById('editor');
      }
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
        fallbackFocus: options && options.fallbackFocus !== undefined ? options.fallbackFocus : null,
        classObserver: null
      };
      dialogState.set(backdrop, state);
    } else if (options) {
      if (options.initialFocus !== undefined) state.initialFocus = options.initialFocus;
      if (options.opener !== undefined) state.explicitOpener = options.opener;
      if (options.fallbackFocus !== undefined) state.fallbackFocus = options.fallbackFocus;
    }

    const isOpen = !backdrop.classList.contains('hidden');
    if (isOpen && !state.wasOpen) {
      state.wasOpen = true;
      state.opener = captureOpener(doc, state.explicitOpener);
      if (!(options && options.skipInitialFocus)) {
        ensureDialogFocus(backdrop, doc, state);
      }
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

  function unregisterDialog(backdrop, options) {
    if (!backdrop) return null;
    const opts = options || {};
    const doc = opts.doc || (backdrop.ownerDocument) || global.document;
    const st = dialogState.get(backdrop);
    if (!st) return null;
    if (st.classObserver) {
      try { st.classObserver.disconnect(); } catch (e) { /* ignore */ }
      st.classObserver = null;
    }
    const wasOpen = st.wasOpen;
    st.wasOpen = false;
    dialogState.delete(backdrop);
    if (typeof backdrop.removeAttribute === 'function') {
      backdrop.removeAttribute('data-a11y-watched');
    }
    if (wasOpen && opts.restoreFocus !== false) {
      scheduleFocusRestore(backdrop, doc, st);
    }
    return st.opener || null;
  }

  function watchNewDialogs(doc) {
    if (!global.MutationObserver) return;
    doc.querySelectorAll(DIALOG_SELECTOR).forEach(function (backdrop) {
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
            if (isDialogElement(node)) {
              watchDialog(node, doc);
            }
          }
        }
        if (m.removedNodes && m.removedNodes.length) {
          for (let j = 0; j < m.removedNodes.length; j++) {
            const node = m.removedNodes[j];
            if (isDialogElement(node)) {
              unregisterDialog(node, { doc: doc });
            }
          }
        }
      }
    }).observe(doc.body, { childList: true });
  }

  function watchDialogs(doc) {
    doc.addEventListener('focusin', function (e) {
      const t = e.target;
      const toast = activeInteractiveToast(doc);
      if (t && !closestDialog(t) && !(toast && toast.contains && toast.contains(t))) lastOutside = t;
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
      if (!isOpen || !e) return;
      if (e.key === 'Escape') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        e.stopPropagation();
        close({ focus: true });
        return;
      }
      if (opts.arrowKeys && !e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        const list = controls();
        if (!list.length) return;
        const active = doc.activeElement;
        const idx = list.indexOf(active);
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const next = idx < 0
          ? (delta < 0 ? list.length - 1 : 0)
          : (idx + delta + list.length) % list.length;
        if (list[next]) {
          e.preventDefault();
          list[next].focus();
        }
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
      if (!isOpen || !e || e.key !== 'Escape' || isImeComposingKey(e)) return;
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
      if (typeof opts.canOpen === 'function' && !opts.canOpen()) return;
      if (typeof opts.onOpen === 'function') opts.onOpen();
      popover.classList.remove('hidden');
      isOpen = true;
      if (typeof opts.position === 'function') opts.position();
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
          if (typeof popover.setAttribute === 'function' && (typeof popover.hasAttribute !== 'function' || !popover.hasAttribute('tabindex'))) {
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
      trigger.setAttribute('aria-expanded', 'false');
      doc.removeEventListener('pointerdown', onDocPress, true);
      doc.removeEventListener('keydown', onDocKey, true);
      if (win && typeof win.removeEventListener === 'function') win.removeEventListener('resize', onResize);
      if (typeof opts.onClose === 'function') opts.onClose();
      if (closeOpts && closeOpts.focus) {
        if (typeof opts.restoreFocus === 'function') opts.restoreFocus();
        else if (typeof trigger.focus === 'function') trigger.focus();
      }
    }

    function onTriggerClick(e) {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (isOpen) close({ focus: true });
      else open();
    }

    const bindTriggerClick = opts.bindTriggerClick !== false;
    if (bindTriggerClick) {
      trigger.addEventListener('click', onTriggerClick);
    }
    popover.addEventListener('keydown', onPopKey);
    popover.addEventListener('focusout', onFocusOut);

    return {
      open: open,
      close: close,
      toggle: function () { if (isOpen) close({ focus: true }); else open(); },
      isOpen: function () { return isOpen; },
      destroy: function () {
        close({ focus: false });
        if (bindTriggerClick && typeof trigger.removeEventListener === 'function') {
          trigger.removeEventListener('click', onTriggerClick);
        }
        if (typeof popover.removeEventListener === 'function') {
          popover.removeEventListener('keydown', onPopKey);
          popover.removeEventListener('focusout', onFocusOut);
        }
      }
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

  function formatFootnoteBackrefLabel(num, doc) {
    const n = String(num == null ? '' : num).trim();
    const i18n = resolveI18n();
    if (i18n && typeof i18n.translate === 'function') {
      return i18n.translate('footnoteBackrefLabel', {
        doc: doc || global.document,
        defaultLang: 'en',
        params: { n: n },
        fallback: 'Back to footnote reference {n}'
      });
    }
    return 'Back to footnote reference ' + n;
  }

  function buildHtmlPreviewTitle(noteTitle, doc) {
    const title = String(noteTitle == null ? '' : noteTitle).trim();
    const i18n = resolveI18n();
    if (title) {
      if (i18n && typeof i18n.translate === 'function') {
        return i18n.translate('htmlPreviewFrameTitleWithNote', {
          doc: doc || global.document,
          defaultLang: 'en',
          params: { title: title },
          fallback: 'HTML preview: {title}'
        });
      }
      return 'HTML preview: ' + title;
    }
    if (i18n && typeof i18n.translate === 'function') {
      return i18n.translate('htmlPreviewFrameTitle', {
        doc: doc || global.document,
        defaultLang: 'en',
        fallback: 'HTML preview'
      });
    }
    return 'HTML preview';
  }

  function formatPreviewCodeBlockLabel(doc) {
    const i18n = resolveI18n();
    if (i18n && typeof i18n.translate === 'function') {
      return i18n.translate('previewCodeBlockLabel', {
        doc: doc || global.document,
        defaultLang: 'en',
        fallback: 'Code block'
      });
    }
    return 'Code block';
  }

  function formatPreviewMermaidRegionLabel(doc) {
    const i18n = resolveI18n();
    if (i18n && typeof i18n.translate === 'function') {
      return i18n.translate('previewMermaidRegionLabel', {
        doc: doc || global.document,
        defaultLang: 'en',
        fallback: 'Mermaid diagram'
      });
    }
    return 'Mermaid diagram';
  }

  function formatMermaidDiagramLabel(doc) {
    const i18n = resolveI18n();
    if (i18n && typeof i18n.translate === 'function') {
      return i18n.translate('mermaidDiagramLabel', {
        doc: doc || global.document,
        defaultLang: 'en',
        fallback: 'Mermaid diagram'
      });
    }
    return 'Mermaid diagram';
  }

  function extractFootnoteBackrefNum(link) {
    if (!link || typeof link.getAttribute !== 'function') return '';
    const href = link.getAttribute('href') || '';
    const hrefMatch = /#fnref-(\d+)$/.exec(href);
    if (hrefMatch) return hrefMatch[1];
    const parentLi = typeof link.closest === 'function' ? link.closest('li[id^="fn-"]') : link.parentElement;
    if (parentLi && parentLi.id) {
      const liMatch = /^fn-(\d+)$/.exec(parentLi.id);
      if (liMatch) return liMatch[1];
    }
    return '';
  }

  function makeScrollableRegion(el, label) {
    if (!el || typeof el.setAttribute !== 'function') return el;
    el.setAttribute('tabindex', '0');
    el.setAttribute('role', 'region');
    el.setAttribute('data-a11y-scroll-region', '1');
    if (label != null) {
      const text = String(label).trim();
      if (text) el.setAttribute('aria-label', text);
    }
    return el;
  }

  // Shared preview accessibility helper for both #preview-pane and #secondary-preview-pane.
  // Applies static tabindex="0", role="region", and localized accessible names to scrollable
  // code blocks and .mermaid-card-body containers without synchronous layout reads, removes
  // duplicate tabindex/role/aria-label on pre.mermaid-card, and refreshes localized fallback
  // Mermaid SVG labels, footnote back-reference labels, and HTML preview iframe titles.
  function enhancePreviewRoot(root, doc) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const ownerDoc = doc || root.ownerDocument || global.document;
    const codeBlockLabel = formatPreviewCodeBlockLabel(ownerDoc);
    const mermaidRegionLabel = formatPreviewMermaidRegionLabel(ownerDoc);
    const mermaidDiagramLabel = formatMermaidDiagramLabel(ownerDoc);

    const pres = root.querySelectorAll('pre');
    for (let i = 0; i < pres.length; i++) {
      const pre = pres[i];
      if (pre.classList && typeof pre.classList.contains === 'function' && pre.classList.contains('mermaid-card')) {
        if (typeof pre.removeAttribute === 'function') {
          pre.removeAttribute('tabindex');
          pre.removeAttribute('role');
          pre.removeAttribute('aria-label');
        }
      } else if (typeof pre.setAttribute === 'function') {
        if (pre.getAttribute('tabindex') !== '0') {
          pre.setAttribute('tabindex', '0');
        }
        if (pre.getAttribute('role') !== 'region') {
          pre.setAttribute('role', 'region');
        }
        const preLabelledBy = typeof pre.getAttribute === 'function' ? String(pre.getAttribute('aria-labelledby') || '').trim() : '';
        if (!preLabelledBy) {
          pre.setAttribute('aria-label', codeBlockLabel);
        }
      }
    }

    const mermaidBodies = root.querySelectorAll('.mermaid-card-body');
    for (let i = 0; i < mermaidBodies.length; i++) {
      const bodyEl = mermaidBodies[i];
      if (typeof bodyEl.setAttribute === 'function') {
        if (bodyEl.getAttribute('tabindex') !== '0') {
          bodyEl.setAttribute('tabindex', '0');
        }
        if (bodyEl.getAttribute('role') !== 'region') {
          bodyEl.setAttribute('role', 'region');
        }
        const bodyLabelledBy = typeof bodyEl.getAttribute === 'function' ? String(bodyEl.getAttribute('aria-labelledby') || '').trim() : '';
        if (!bodyLabelledBy) {
          bodyEl.setAttribute('aria-label', mermaidRegionLabel);
        }
      }
      if (typeof bodyEl.querySelector === 'function') {
        const svgEl = bodyEl.querySelector('svg');
        if (svgEl && typeof svgEl.getAttribute === 'function' && typeof svgEl.setAttribute === 'function' &&
            svgEl.getAttribute('data-syki-fallback-label') === '1') {
          svgEl.setAttribute('aria-label', mermaidDiagramLabel);
        }
      }
    }

    const backrefs = root.querySelectorAll('a.footnote-backref');
    for (let i = 0; i < backrefs.length; i++) {
      const link = backrefs[i];
      const num = extractFootnoteBackrefNum(link);
      if (num && typeof link.setAttribute === 'function') {
        link.setAttribute('aria-label', formatFootnoteBackrefLabel(num, ownerDoc));
      }
    }

    const frames = root.querySelectorAll('iframe.html-preview-frame');
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      const noteTitle = (frame.dataset && frame.dataset.noteTitle) ||
        (typeof frame.getAttribute === 'function' ? (frame.getAttribute('data-note-title') || '') : '');
      const nextTitle = buildHtmlPreviewTitle(noteTitle, ownerDoc);
      if (typeof frame.setAttribute === 'function') {
        frame.setAttribute('title', nextTitle);
      } else {
        frame.title = nextTitle;
      }
    }
  }

  function refreshPreviewAccessibility(doc) {
    doc = doc || global.document;
    if (!doc || typeof doc.getElementById !== 'function') return;
    const primary = doc.getElementById('preview-pane');
    if (primary) enhancePreviewRoot(primary, doc);
    const secondary = doc.getElementById('secondary-preview-pane');
    if (secondary) enhancePreviewRoot(secondary, doc);
  }

  // Everything that depends on the current text (and newly hydrated dialogs): call again after the UI language changes or a modal partial is inserted.
  function refresh(doc) {
    doc = doc || global.document;
    if (!doc) return;
    markDialogs(doc);
    markLiveRegions(doc);
    watchNewDialogs(doc);
    labelButtons(doc);
    labelRecordingControls(doc);
    if (applyTabs) applyTabs();
    if (global.MenuA11y && typeof global.MenuA11y.refresh === 'function') global.MenuA11y.refresh(doc);
    syncEditorExitHint(doc);
    refreshPreviewAccessibility(doc);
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
    unregisterDialog: unregisterDialog,
    bindPopover: bindPopover,
    announce: announce,
    activateSkipLink: activateSkipLink,
    wireSkipLinks: wireSkipLinks,
    needsLabel: needsLabel,
    buildButtonLabel: buildButtonLabel,
    formatFootnoteBackrefLabel: formatFootnoteBackrefLabel,
    buildHtmlPreviewTitle: buildHtmlPreviewTitle,
    enhancePreviewRoot: enhancePreviewRoot,
    refreshPreviewAccessibility: refreshPreviewAccessibility,
    makeScrollableRegion: makeScrollableRegion,
    nextTrapIndex: nextTrapIndex,
    neighbourIndex: neighbourIndex,
    trapTab: trapTab,
    isImeComposingKey: isImeComposingKey,
    isVisible: isVisible,
    canFocusNode: canFocusNode,
    containsNode: containsNode,
    captureOpener: captureOpener,
    restoreFocus: restoreFocus,
    isFloatingBarModeToggleKey: isFloatingBarModeToggleKey,
    bindFloatingBar: bindFloatingBar,
    bindRecoverySurface: bindRecoverySurface,
    syncEditorExitHint: syncEditorExitHint,
    updateEditorExitHintVisibility: updateEditorExitHintVisibility,
    resolveEditorExitShortcut: resolveEditorExitShortcut,
    syncDescribedByToken: syncDescribedByToken,
    ensureTerminalDescribedBy: ensureTerminalDescribedBy,
    isTerminalInputElement: isTerminalInputElement,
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
