// The header and the status bar are overlays: they sit over the top and the bottom of the window and the text scrolls under them
// (css/chrome.css; docs/design/v2-plan-P2.md). This module is the small part of that which needs script.
//
// Auto-hide. While you write or scroll the bars fade away (body.chrome-faded: opacity 0 and pointer-events none, nothing else -
// no layout, no visibility change, so they stay in the reading order and a screen reader still reads the status line); a mouse
// move brings them back. Two states, no timer:
//   SHOWN  the bars are there. Listening: a trusted `input` or `compositionstart` in a note editor (Japanese IME keydowns say
//          key "Process", so keydown is no use), a scroll the person caused (see below), and where the pointer is (two numbers).
//   AWAY   body.chrome-faded. Listening: the mouse moving more than a few px, a touch, focus leaving the note for something else
//          (the ask bar, a dialog). Not listening to typing or scrolling any more.
//   The bars stay visible in AWAY while keyboard focus is inside them (:focus-within, in CSS), while a menu of the header is open,
//   and while the status bar has something to say (data-pin, set here from FOOTER_PINS / HEADER_PINS).
// A scroll hides the bars only after a wheel, a navigation key or a press on the text or on its scrollbar (INTENT_MS): switching
// tabs or jumping to a search hit scrolls the text by script, and that must not make the header you just clicked disappear.
// Switched off (autoHide false) or never configured, nothing is listening at all.
//
// Zen mode (setZen; body.zen-mode is the permanent switch, Shift+F11) is the same away state made permanent, with a narrower way
// back: the mouse moving does NOT bring the bars back. A bar comes back (data-pin, so it fades in like any other) when the pointer
// stays HOT_DWELL_MS in the 6px band at the top (the header) or at the bottom (the status bar) edge of the window, and goes
// HOT_LEAVE_MS after the pointer left the bar again; when focus is inside it (F6 / Tab, CSS :focus-within); while a failure is
// on the status line (a message shown with showMessage's { important: true }); while something is being recorded; and while a
// menu of the bar is open. The two timers exist only inside Zen mode. Zen needs no autoHide: it brings its own listeners.
//
//   insets(el)   how much of the top and of the bottom of `el` the two bars cover, in px, read from where the bars really are. The
//                code that places things by hand (a panel docked under the header, the line a search jumps to, the Jev panel) asks
//                this instead of knowing the bars' heights: an element that starts below the header (the second pane's own strip)
//                gets 0 at the top, and a bar that is hidden by Zen mode (height 0) covers nothing. Without the bars (a page that
//                does not have them, a test) it answers 0 and 0.
(function (global) {
  'use strict';

  const DEAD_ZONE = 6; // px the mouse has to travel, from where it was when the bars went away, to bring them back
  const HOT_ZONE = 6; // Zen mode: px of the window's top and bottom edge that call a bar
  const HOT_DWELL_MS = 150; // Zen mode: how long the pointer has to stay in that band
  const HOT_LEAVE_MS = 700; // Zen mode: how long after the pointer left the bar before the bar goes
  const INTENT_MS = 300; // a scroll this soon after a wheel / navigation key / press is the person's
  const AWAY_CLASS = 'chrome-faded';
  // What keeps the status bar in view while the rest is away: something is being said, running or recorded, or its popover is open.
  // A quiet message (the automatic "Saved") does not count.
  const FOOTER_PINS = [
    '#stat-message:not(:empty):not([data-quiet]):not([data-toast-active])',
    '#stat-llm-indicator:not(.hidden)',
    '#stat-tasks:not(.hidden)',
    '#stat-recording:not(.hidden)',
    '#stat-ai[aria-expanded="true"]',
    '#stat-overflow-btn[aria-expanded="true"]',
    '#stat-zoom[aria-expanded="true"]',
    '#stat-encoding[aria-expanded="true"]'
  ];
  // In Zen mode the status line stays away for everything but a failure (a message shown with { important: true }), a recording and its
  // own open popover: a running task or AI request, an ordinary message and the like do not call it back.
  const ZEN_FOOTER_PINS = [
    '#stat-message[data-important]:not(:empty):not([data-toast-active])',
    '#stat-recording:not(.hidden)',
    '#stat-ai[aria-expanded="true"]',
    '#stat-overflow-btn[aria-expanded="true"]',
    '#stat-zoom[aria-expanded="true"]',
    '#stat-encoding[aria-expanded="true"]'
  ];
  // The header stays while one of its menus (Help, All tabs) is open.
  const HEADER_PINS = ['[aria-expanded="true"]'];
  const NAV_KEYS = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '];

  // ---- pure parts (exported for Node tests) -------------------------------------------------------------------------------

  function rectOf(el) {
    return el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  }

  // The part of `box`'s top and bottom edge that is under `header` / `footer` (all rectangles in the same viewport coordinates).
  function coverage(box, header, footer) {
    if (!box) return { top: 0, bottom: 0 };
    const top = header ? Math.max(0, Math.min(header.bottom, box.bottom) - box.top) : 0;
    const bottom = footer ? Math.max(0, box.bottom - Math.max(footer.top, box.top)) : 0;
    return { top: Math.round(top), bottom: Math.round(bottom) };
  }

  function insets(el, doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d || typeof d.getElementById !== 'function') return { top: 0, bottom: 0 };
    try {
      return coverage(rectOf(el), rectOf(d.getElementById('header')), rectOf(d.getElementById('status-bar')));
    } catch (e) {
      return { top: 0, bottom: 0 };
    }
  }

  // Which edge band of a window `height` px tall is the pointer at `y` in? 'top', 'bottom' or null.
  function hotZoneOf(y, height, zone) {
    const z = zone === undefined ? HOT_ZONE : zone;
    if (typeof y !== 'number' || !(y >= 0)) return null;
    if (y < z) return 'top';
    if (height > 0 && y >= height - z && y <= height) return 'bottom';
    return null;
  }

  // Has the pointer left the dead zone around `anchor` ({x, y})? A mouse that only trembles, or a synthetic move to the same
  // spot, stays inside.
  function movedFar(anchor, x, y, zone) {
    if (!anchor) return false;
    return Math.abs(x - anchor.x) + Math.abs(y - anchor.y) >= (zone === undefined ? DEAD_ZONE : zone);
  }

  // A key that scrolls the text by itself. Ctrl+Home / Ctrl+End too; Alt and Cmd chords are commands, not scrolling.
  function isNavigationKey(e) {
    if (!e || e.altKey || e.metaKey) return false;
    if (NAV_KEYS.indexOf(e.key) === -1) return false;
    if (e.ctrlKey && e.key !== 'Home' && e.key !== 'End') return false;
    return true;
  }

  // ---- the controller -----------------------------------------------------------------------------------------------------

  // create(opts) -> controller
  //   opts.isEditor(node)    is `node` one of the note editors (the textareas)?
  //   opts.scrollers()       the elements whose scrolling counts: the editors and the two previews
  //   opts.focusNote()       put the focus back in the note (F6 round trip, Esc from a bar)
  //   opts.strips()          the strips of the index tabs (docs/design/v2-plan-P3.md) that F6 stops at between the header and the status bar,
  //                          left page first: elements, or nothing for a strip that is not there
  //   opts.footerPins / opts.headerPins   selector lists (default: FOOTER_PINS / HEADER_PINS)
  //   opts.doc / opts.win / opts.setTimeout / opts.MutationObserver   test seams
  // Nothing is listened to until configure({ autoHide: true }).
  function create(opts) {
    const o = opts || {};
    const doc = o.doc || (typeof document !== 'undefined' ? document : null);
    const win = o.win || (typeof window !== 'undefined' ? window : null);
    const body = o.body || (doc && doc.body);
    const header = o.header || (doc && doc.getElementById('header'));
    const footer = o.footer || (doc && doc.getElementById('status-bar'));
    const topTabs = o.topTabs !== undefined ? o.topTabs : (doc && doc.getElementById('tab-index-left'));
    const footerPins = o.footerPins || FOOTER_PINS;
    const zenFooterPins = o.zenFooterPins || ZEN_FOOTER_PINS;
    const headerPins = o.headerPins || HEADER_PINS;
    const later = o.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    const unlater = o.clearTimeout || ((id) => clearTimeout(id));
    const Observer = o.MutationObserver || (win && win.MutationObserver) || null;
    const isEditor = typeof o.isEditor === 'function' ? o.isEditor : () => false;
    const scrollersOf = typeof o.scrollers === 'function' ? o.scrollers : () => [];

    let enabled = false;
    let away = false;
    let intentAt = -Infinity; // timeStamp of the last wheel / navigation key / press on the text
    let lastX = null; // where the pointer was last seen while the bars were shown
    let lastY = null;
    let anchor = null; // where it was when the bars went away
    let shownSet = [];
    let awaySet = [];
    let zenSet = [];
    let attached = 0;
    let observer = null;
    // Zen mode: the permanent away state, and the bar the pointer has called back (peek) with where that bar ends (the pointer is
    // still "on" it above/below that line).
    let zen = false;
    const peek = { top: false, bottom: false };
    const peekEdge = { top: 0, bottom: 0 };
    let dwellZone = null; // the edge band the pointer is in now, while it is not yet called a bar
    let dwellTimer = null;
    let leaveTimer = null;
    let lastLiveTop = null;

    function trusted(e) { return !!e && e.isTrusted !== false; }

    function inScroller(node) {
      const list = scrollersOf();
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (el && (el === node || (typeof el.contains === 'function' && el.contains(node)))) return true;
      }
      return false;
    }

    // ---- listeners: one set while the bars are shown, another while they are away; never both ----

    function listen(list, type, fn) {
      if (!doc || typeof doc.addEventListener !== 'function') return;
      doc.addEventListener(type, fn, { capture: true, passive: true });
      list.push([type, fn]);
      attached++;
    }

    function unlisten(list) {
      for (let i = 0; i < list.length; i++) {
        doc.removeEventListener(list[i][0], list[i][1], { capture: true });
        attached--;
      }
      list.length = 0;
    }

    function onInput(e) {
      if (trusted(e) && isEditor(e.target)) goAway();
    }

    function onWheel(e) {
      if (trusted(e) && inScroller(e.target)) intentAt = e.timeStamp;
    }

    function onKey(e) {
      if (!trusted(e) || !isNavigationKey(e)) return;
      if (inScroller(e.target) || e.target === doc.body || e.target === doc.documentElement) intentAt = e.timeStamp;
    }

    // A press on the text, or on its scrollbar (the scrollbar belongs to the scrolling box, so the press lands on it).
    function onPointerDown(e) {
      if (trusted(e) && inScroller(e.target)) intentAt = e.timeStamp;
    }

    function onScroll(e) {
      const target = e.target;
      if (!target || e.timeStamp - intentAt > INTENT_MS) return;
      const list = scrollersOf();
      for (let i = 0; i < list.length; i++) {
        if (list[i] === target) { goAway(); return; }
      }
    }

    // While the bars are shown the pointer's position is only noted (two numbers per move, no work); when the bars have gone away that
    // spot is the anchor, and the mouse has to leave it by a few px to bring them back. A pointer that has not been seen at all (the
    // first move since the page opened, a mouse that jumps in from elsewhere) is a real move: the bars come back at once. The moves
    // the browser makes itself after a scroll or a layout change stay on the spot and do nothing.
    function onPointerNote(e) {
      lastX = e.clientX;
      lastY = e.clientY;
    }

    function onPointerMove(e) {
      if (!trusted(e)) return;
      if (!anchor) {
        if (lastX === null) { onPointerNote(e); goShown(); return; }
        anchor = { x: lastX, y: lastY };
      }
      if (movedFar(anchor, e.clientX, e.clientY)) {
        onPointerNote(e); // the move that brings the bars back is where the pointer is now
        goShown();
      }
    }

    // A finger or a pen that touches the screen has no moves before it: the bars come back for the touch itself.
    function onPointerDownAway(e) {
      if (trusted(e) && e.pointerType && e.pointerType !== 'mouse') goShown();
    }

    // Focus left a note editor: if it did not go to the other pane, the person is doing something else (the ask bar, a dialog).
    function onFocusOut(e) {
      if (!isEditor(e.target)) return;
      later(() => {
        if (away && doc && !isEditor(doc.activeElement)) goShown();
      }, 0);
    }

    function attachShown() {
      listen(shownSet, 'input', onInput);
      listen(shownSet, 'compositionstart', onInput);
      listen(shownSet, 'wheel', onWheel);
      listen(shownSet, 'keydown', onKey);
      listen(shownSet, 'pointerdown', onPointerDown);
      listen(shownSet, 'scroll', onScroll);
      listen(shownSet, 'pointermove', onPointerNote);
    }

    function attachAway() {
      anchor = null; // made from the last spot seen at the first move
      listen(awaySet, 'pointermove', onPointerMove);
      listen(awaySet, 'pointerdown', onPointerDownAway);
      listen(awaySet, 'focusout', onFocusOut);
      watchPins();
    }

    // ---- what keeps a bar in view (data-pin), kept up to date only while the bars are away ----

    function anyMatch(root, selectors) {
      if (!root || typeof root.querySelector !== 'function') return false;
      for (let i = 0; i < selectors.length; i++) {
        if (root.querySelector(selectors[i])) return true;
      }
      return false;
    }

    function setPin(el, on) {
      if (!el || typeof el.setAttribute !== 'function') return;
      if (on) {
        if (!el.hasAttribute('data-pin')) el.setAttribute('data-pin', '');
      } else if (el.hasAttribute('data-pin')) {
        el.removeAttribute('data-pin');
      }
    }

    function isTabsTop() {
      return !!(body && body.classList && typeof body.classList.contains === 'function' && body.classList.contains('tabs-top'));
    }

    function topPeekBottom() {
      const hr = rectOf(header);
      let bottom = hr ? hr.bottom : 0;
      if (isTabsTop()) {
        const tr = rectOf(topTabs);
        if (tr && tr.bottom > bottom) bottom = tr.bottom;
      }
      return bottom;
    }

    function publishLiveTop(height) {
      const px = Math.max(0, Math.round(height || 0));
      if (px === lastLiveTop) return px;
      lastLiveTop = px;
      const root = doc && doc.documentElement;
      if (root && root.style && typeof root.style.setProperty === 'function') {
        root.style.setProperty(LIVE_TOP_PROP, px + 'px');
      }
      return px;
    }

    function isTopChromeFocused(activeEl) {
      const a = activeEl !== undefined ? activeEl : (doc && doc.activeElement);
      if (!a) return false;
      if (isIn(header, a)) return true;
      if (isTabsTop() && isIn(topTabs, a)) return true;
      return false;
    }

    function syncLiveTop(activeEl) {
      if (!zen) {
        publishLiveTop(0);
        return;
      }
      const topPinned = peek.top || anyMatch(header, headerPins);
      const revealed = topPinned || isTopChromeFocused(activeEl);
      if (revealed) {
        const bottom = topPeekBottom();
        if (peek.top) peekEdge.top = bottom;
        publishLiveTop(bottom);
      } else {
        publishLiveTop(0);
      }
    }

    function syncPins() {
      const topPinned = (zen && peek.top) || anyMatch(header, headerPins);
      setPin(footer, (zen && peek.bottom) || anyMatch(footer, zen ? zenFooterPins : footerPins));
      setPin(header, topPinned);
      setPin(topTabs, !!(zen && isTabsTop() && topPinned));
      if (zen && peek.top) peekEdge.top = topPeekBottom();
      syncLiveTop();
    }

    function watchPins() {
      syncPins();
      if (!Observer || observer) return;
      try {
        observer = new Observer(syncPins);
        if (header) observer.observe(header, { attributes: true, attributeFilter: ['aria-expanded'], subtree: true });
        if (footer) {
          observer.observe(footer, { attributes: true, attributeFilter: ['class', 'aria-expanded', 'data-quiet', 'data-important', 'data-toast-active'], subtree: true });
          const message = footer.querySelector && footer.querySelector('#stat-message');
          if (message) observer.observe(message, { childList: true, characterData: true, subtree: true });
        }
        if (zen && topTabs && body) observer.observe(body, { attributes: true, attributeFilter: ['class'] });
      } catch (e) {
        observer = null; // no pins: the bars simply stay away until the mouse moves
      }
    }

    function unwatchPins() {
      if (observer) { observer.disconnect(); observer = null; }
      setPin(footer, false);
      setPin(header, false);
      setPin(topTabs, false);
    }

    // ---- the two transitions ----

    function goAway() {
      if (!enabled || away || !body) return;
      away = true;
      unlisten(shownSet);
      body.classList.add(AWAY_CLASS);
      attachAway();
    }

    function goShown() {
      if (!away || zen) return; // Zen mode is left with setZen(false), not by the mouse or by show()
      away = false;
      unlisten(awaySet);
      unwatchPins();
      if (body) body.classList.remove(AWAY_CLASS);
      intentAt = -Infinity;
      if (enabled) attachShown();
    }

    // ---- Zen mode: away for good; a bar is called back by the pointer waiting at its edge, by focus, or by a failure ----

    function cancelDwell() {
      if (dwellTimer !== null) { unlater(dwellTimer); dwellTimer = null; }
    }

    function cancelLeave() {
      if (leaveTimer !== null) { unlater(leaveTimer); leaveTimer = null; }
    }

    function peekAway() {
      peek.top = false;
      peek.bottom = false;
      syncPins();
    }

    function startLeave() {
      if (leaveTimer !== null) return;
      leaveTimer = later(() => { leaveTimer = null; if (zen) peekAway(); }, HOT_LEAVE_MS);
    }

    // Call the bar of this edge back. Where it ends is read once now (it keeps its place while it is away, only its opacity is 0).
    function revealEdge(zone) {
      dwellTimer = null;
      if (!zen || peek[zone]) return;
      if (zone === 'top') {
        peekEdge.top = topPeekBottom();
      } else {
        const r = rectOf(footer);
        peekEdge.bottom = r ? r.top : Infinity;
      }
      peek[zone] = true;
      cancelLeave();
      syncPins();
    }

    function zenMove(e) {
      if (!trusted(e)) return;
      const y = e.clientY;
      const height = win && win.innerHeight ? win.innerHeight : (doc.documentElement && doc.documentElement.clientHeight) || 0;
      const zone = hotZoneOf(y, height);
      if (zone !== dwellZone) {
        cancelDwell();
        dwellZone = zone;
        if (zone && !peek[zone]) dwellTimer = later(() => revealEdge(zone), HOT_DWELL_MS);
      }
      if (peek.top || peek.bottom) {
        const onBar = zone !== null || (peek.top && y < peekEdge.top) || (peek.bottom && y >= peekEdge.bottom);
        if (onBar) cancelLeave(); else startLeave();
      }
    }

    // The pointer left the window: it is nowhere near a bar any more.
    function zenOut(e) {
      if (e.relatedTarget) return;
      cancelDwell();
      dwellZone = null;
      if (peek.top || peek.bottom) startLeave();
    }

    function onZenFocusIn(e) {
      if (!zen) return;
      syncLiveTop(e && e.target ? e.target : undefined);
    }

    function onZenFocusOut(e) {
      if (!zen) return;
      syncLiveTop(e && 'relatedTarget' in e ? e.relatedTarget : null);
    }

    function setZen(on) {
      const want = !!on;
      if (want === zen || !body) return;
      zen = want;
      cancelDwell();
      cancelLeave();
      dwellZone = null;
      peek.top = false;
      peek.bottom = false;
      if (zen) {
        if (away) {
          unlisten(awaySet);
        } else {
          unlisten(shownSet);
          away = true;
          body.classList.add(AWAY_CLASS);
        }
        unwatchPins();
        listen(zenSet, 'pointermove', zenMove);
        listen(zenSet, 'pointerout', zenOut);
        if (win && typeof win.addEventListener === 'function') {
          win.addEventListener('focusin', onZenFocusIn, { capture: true, passive: true });
          win.addEventListener('focusout', onZenFocusOut, { capture: true, passive: true });
        }
        watchPins();
      } else {
        unlisten(zenSet);
        if (win && typeof win.removeEventListener === 'function') {
          win.removeEventListener('focusin', onZenFocusIn, { capture: true });
          win.removeEventListener('focusout', onZenFocusOut, { capture: true });
        }
        unwatchPins();
        publishLiveTop(0);
        away = false;
        body.classList.remove(AWAY_CLASS);
        intentAt = -Infinity;
        if (enabled) attachShown();
      }
    }

    // ---- the controller ----

    function configure(settings) {
      const want = !!(settings && settings.autoHide);
      if (want === enabled) return;
      enabled = want;
      if (enabled) {
        if (!away) attachShown();
      } else {
        goShown();
        unlisten(shownSet);
      }
    }

    function isIn(bar, node) {
      return !!(bar && node && bar.contains && bar.contains(node));
    }

    // The strips of the index tabs that can be stopped at now.
    function stripEls() {
      const list = typeof o.strips === 'function' ? o.strips() : [];
      return Array.isArray(list) ? list.filter(Boolean) : [];
    }

    function isInteractiveToastEl(el) {
      if (!el || el.hidden) return false;
      if (!el.classList || typeof el.classList.contains !== 'function') return false;
      if (el.classList.contains('hidden')) return false;
      if (!el.classList.contains('floating-toast-interactive')) return false;
      if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
      return visible(el);
    }

    function toastEl() {
      const el = typeof o.toast === 'function' ? o.toast() : (o.toast || null);
      return isInteractiveToastEl(el) ? el : null;
    }

    // Is keyboard focus inside one of the bars, one of the strips, or an active interactive toast?
    function focusInBar() {
      const a = doc && doc.activeElement;
      const toast = toastEl();
      return isIn(header, a) || isIn(footer, a) || isIn(toast, a) || stripEls().some((strip) => isIn(strip, a));
    }

    function visible(el) {
      return !!el && (el.offsetParent !== null || (el.getClientRects && el.getClientRects().length > 0));
    }

    // The first control of a bar that takes the focus (a hidden or disabled one, or one that cannot be focused, is passed over). A stop that is
    // itself a roving tab stop (the divider between two pages: tabindex="0", nothing inside) takes the focus itself.
    function focusFirstIn(bar) {
      if (bar && typeof bar.getAttribute === 'function' && bar.getAttribute('tabindex') === '0' && visible(bar) && typeof bar.focus === 'function') {
        bar.focus();
        return doc.activeElement === bar;
      }
      if (!bar || typeof bar.querySelectorAll !== 'function') return false;
      if (typeof bar.getAttribute === 'function' && bar.getAttribute('data-side') && typeof bar.querySelector === 'function') {
        const activeTab = bar.querySelector('.tab-select[tabindex="0"], [role="tab"][tabindex="0"]');
        if (activeTab && !activeTab.disabled && visible(activeTab) && typeof activeTab.focus === 'function') {
          activeTab.focus();
          if (doc.activeElement === activeTab) return true;
        }
      }
      const all = bar.querySelectorAll('button, [tabindex="0"]');
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        if (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('tabindex') === '-1') || !visible(el) || typeof el.focus !== 'function') continue;
        el.focus();
        if (doc.activeElement === el) return true;
      }
      return false;
    }

    // The name a stop of the round goes by in what focusBar returns: 'strip-left' / 'strip-right' (by data-side), else its data-stop (the
    // divider between two pages is 'divider'), else 'strip'.
    function stripName(strip) {
      const get = (k) => (strip && typeof strip.getAttribute === 'function' ? strip.getAttribute(k) : null);
      const side = get('data-side');
      return side ? 'strip-' + side : get('data-stop') || 'strip';
    }

    // F6 / Shift+F6: the note -> the header -> the strips of the index tabs (the left page's, then the right page's, when there are two)
    // -> the divider between the two pages (when there are two; the editors keep Tab for indenting, so F6 is how the keyboard gets to it)
    // -> the status bar -> an active interactive toast (when visible) -> the note. The bars come back for it; a stop that cannot take the
    // focus (a strip that is hidden, a bar with nothing in it) is passed over.
    function focusBar(direction) {
      const step = direction < 0 ? -1 : 1;
      const a = doc && doc.activeElement;
      const strips = stripEls();
      const toast = toastEl();
      const stops = [{ name: 'note' }, { name: 'header', el: header }]
        .concat(strips.map((el) => ({ name: stripName(el), el })))
        .concat([{ name: 'footer', el: footer }])
        .concat(toast ? [{ name: 'toast', el: toast }] : []);
      let at = 0;
      for (let i = 1; i < stops.length; i++) if (isIn(stops[i].el, a)) { at = i; break; }
      goShown();
      for (let n = 1; n <= stops.length; n++) {
        const stop = stops[(((at + step * n) % stops.length) + stops.length) % stops.length];
        if (stop.name === 'note') {
          if (typeof o.focusNote === 'function') o.focusNote();
          if (zen) syncLiveTop();
          return 'note';
        }
        if (focusFirstIn(stop.el)) {
          if (zen) syncLiveTop();
          return stop.name;
        }
      }
      return null;
    }

    // Esc in a bar: back to the note. True when it did something (the caller then stops handling Esc).
    function leaveBar() {
      if (!focusInBar()) return false;
      if (typeof o.focusNote === 'function') o.focusNote();
      if (zen) syncLiveTop();
      return true;
    }

    const controller = {
      configure, setZen, isZen: () => zen, show: goShown, away: goAway,
      isAway: () => away, isEnabled: () => enabled, focusBar, focusInBar, leaveBar,
      scrolled: goAway, syncLiveTop: () => syncLiveTop(),
      listenerCount: () => attached, footerPins, zenFooterPins, headerPins
    };
    api.current = controller;
    return controller;
  }

  // ---- bottom-edge overlay layout registry --------------------------------------------------------------------------------
  // Coordinates bottom-anchored overlays (#inline-prompt-bar, #cli-filter-bar, #running-tasks-panel, #status-ai-pop,
  // #status-overflow-menu, #voice-rescue-pill, .voice-indicator, #floating-toast) above the live rendered height of
  // #status-bar without mutating --ov-bottom or --ov-inset-bottom.

  const OVERLAY_GAP = 8;
  const TOAST_GAP = 10;
  const POPOVER_GAP = 6;
  const TOP_SAFE_MARGIN = 8;
  const LIVE_TOP_PROP = '--ov-live-top';
  const LIVE_BOTTOM_PROP = '--ov-live-bottom';
  const TOP_BANNER_PROP = '--ov-top-banner-h';
  const VOICE_BANNER_HEIGHT_PROP = '--ov-voice-banner-h';
  const MODAL_DIALOG_ALL_SELECTOR = '.modal-backdrop, [data-a11y-dialog="true"]';
  const MODAL_DIALOG_OPEN_SELECTOR = '.modal-backdrop:not(.hidden), [data-a11y-dialog="true"]:not(.hidden)';
  const MODAL_TOAST_TOP = 12;
  const MODAL_TOAST_GAP = 8;

  function isElVisible(el, win) {
    if (!el) return false;
    if (el.isConnected === false) return false;
    if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains('hidden')) return false;
    if (el.style && el.style.display === 'none') return false;
    const w = win || (typeof window !== 'undefined' ? window : null);
    if (w && typeof w.getComputedStyle === 'function') {
      try {
        const cs = w.getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
      } catch (e) { /* ignore mock DOM */ }
    }
    return true;
  }

  function measureBarHeight(el, win) {
    if (!isElVisible(el, win)) return 0;
    const r = rectOf(el);
    if (!r || !(r.height > 0)) return 0;
    return Math.max(0, Math.round(r.height));
  }

  function rectsIntersectX(a, b) {
    if (!a || !b) return false;
    // In minimal mock DOMs where horizontal geometry is omitted (both width 0), assume intersection so stacking still applies.
    const aHasX = (a.width > 0) || (a.right > a.left);
    const bHasX = (b.width > 0) || (b.right > b.left);
    if (!aHasX || !bHasX) return true;
    return a.left < b.right && a.right > b.left;
  }

  function viewportHeightOf(win, doc) {
    if (win && typeof win.innerHeight === 'number' && win.innerHeight > 0) return win.innerHeight;
    if (doc && doc.documentElement && typeof doc.documentElement.clientHeight === 'number' && doc.documentElement.clientHeight > 0) {
      return doc.documentElement.clientHeight;
    }
    return 0;
  }

  // Given a candidate rect `targetRect`, a list of lower-priority-index obstacle rects (already positioned),
  // a `baseBottom` (px from viewport bottom), `gap` (px), `vpHeight`, and `topMargin` (px from top),
  // compute the minimum `bottom` offset that clears every horizontally intersecting obstacle while staying inside the viewport.
  function computeStackedBottom(targetRect, obstacles, baseBottom, gap, vpHeight, topMargin) {
    let bottom = Math.max(0, Math.round(baseBottom || 0));
    const g = typeof gap === 'number' ? gap : OVERLAY_GAP;
    const vh = vpHeight || 0;
    for (let i = 0; i < obstacles.length; i++) {
      const ob = obstacles[i];
      if (!ob || !(ob.height > 0)) continue;
      if (!rectsIntersectX(targetRect, ob)) continue;
      const obTopFromBottom = vh > 0 ? Math.round(vh - ob.top) : Math.round(ob.height);
      const needed = obTopFromBottom + g;
      if (needed > bottom) bottom = needed;
    }
    if (vh > 0 && targetRect && targetRect.height > 0) {
      const topSafe = typeof topMargin === 'number' ? topMargin : TOP_SAFE_MARGIN;
      const maxBottom = Math.max(Math.round(baseBottom || 0), Math.floor(vh - topSafe - targetRect.height));
      if (bottom > maxBottom) bottom = maxBottom;
    }
    return Math.max(0, Math.round(bottom));
  }

  function isBottomDockedBar(el, vh) {
    if (!el) return false;
    if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains('panel-dock-bottom')) {
      return true;
    }
    const r = rectOf(el);
    if (!r || !(r.height > 0)) return false;
    // Fallback for bars docked near the bottom edge (e.g. #cli-filter-bar in compact windows).
    return vh > 0 && (vh - r.top) < 220 && r.bottom > vh * 0.5;
  }

  function resolveObs(opt, win, name) {
    if (opt !== undefined) return opt;
    if (win && typeof win[name] === 'function') return win[name];
    return typeof global[name] === 'function' ? global[name] : null;
  }

  function setRootPx(doc, prop, px) {
    const s = doc && doc.documentElement && doc.documentElement.style;
    if (s && typeof s.setProperty === 'function') s.setProperty(prop, px + 'px');
  }

  function createBottomLayout(opts) {
    const o = opts || {};
    const doc = o.doc || (typeof document !== 'undefined' ? document : null);
    const win = o.win || (typeof window !== 'undefined' ? window : null);
    const ResizeObs = resolveObs(o.ResizeObserver, win, 'ResizeObserver');
    const MutationObs = resolveObs(o.MutationObserver, win, 'MutationObserver');

    const entries = new Map();
    let started = false;
    let resizeObserver = null;
    let observedBar = null;
    let modalClassObserver = null;
    let modalBodyObserver = null;
    let observedModals = new WeakSet();
    let clearedBackdrops = new Set();
    let lastLiveBottom = null;
    let recalculating = false;

    function isDialogNode(node) {
      if (!node || (node.nodeType !== undefined && node.nodeType !== 1)) return false;
      if (node.classList && typeof node.classList.contains === 'function' && node.classList.contains('modal-backdrop')) return true;
      if (typeof node.getAttribute === 'function' && node.getAttribute('data-a11y-dialog') === 'true') return true;
      return false;
    }

    function getOpenModals() {
      if (!doc || typeof doc.querySelectorAll !== 'function') return [];
      let list;
      try {
        list = doc.querySelectorAll(MODAL_DIALOG_OPEN_SELECTOR);
      } catch (e) {
        return [];
      }
      if (!list || !list.length) return [];
      const open = [];
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!isElVisible(el, win)) continue;
        if (typeof el.closest === 'function' && el.closest('.hidden')) continue;
        open.push(el);
      }
      return open;
    }

    function clearBackdropClearances(keepSet) {
      clearedBackdrops.forEach((backdrop) => {
        if (keepSet && keepSet.has(backdrop)) return;
        if (typeof backdrop.removeAttribute === 'function') {
          backdrop.removeAttribute('data-toast-clearance');
        }
        if (backdrop.style) {
          backdrop.style.paddingTop = '';
        }
        clearedBackdrops.delete(backdrop);
      });
    }

    function observeModalEl(el) {
      if (!modalClassObserver || !el || !isDialogNode(el) || observedModals.has(el)) return;
      try {
        modalClassObserver.observe(el, { attributes: true, attributeFilter: ['class'] });
        observedModals.add(el);
      } catch (e) { /* ignore mock DOM */ }
    }

    function attachModalObservers() {
      if (!MutationObs || !doc) return;
      if (!modalClassObserver) {
        try {
          modalClassObserver = new MutationObs(() => {
            recalculate();
          });
        } catch (e) {
          modalClassObserver = null;
        }
      }
      if (modalClassObserver && typeof doc.querySelectorAll === 'function') {
        let allDialogs;
        try {
          allDialogs = doc.querySelectorAll(MODAL_DIALOG_ALL_SELECTOR);
        } catch (e) {
          allDialogs = null;
        }
        if (allDialogs && allDialogs.length) {
          for (let i = 0; i < allDialogs.length; i++) {
            observeModalEl(allDialogs[i]);
          }
        }
      }
      if (!modalBodyObserver) {
        const appRoot = typeof doc.getElementById === 'function' ? doc.getElementById('app') : null;
        const containers = [];
        if (doc.body) containers.push(doc.body);
        if (appRoot && appRoot !== doc.body) containers.push(appRoot);
        if (containers.length) {
          try {
            modalBodyObserver = new MutationObs((mutations) => {
              let shouldRecalc = false;
              for (let i = 0; i < mutations.length; i++) {
                const m = mutations[i];
                if (m && m.addedNodes && m.addedNodes.length) {
                  for (let j = 0; j < m.addedNodes.length; j++) {
                    const node = m.addedNodes[j];
                    if (isDialogNode(node)) {
                      observeModalEl(node);
                      if (isElVisible(node, win)) shouldRecalc = true;
                    } else if (node && typeof node.querySelectorAll === 'function') {
                      let nested;
                      try { nested = node.querySelectorAll(MODAL_DIALOG_ALL_SELECTOR); } catch (e) { nested = null; }
                      if (nested && nested.length) {
                        for (let k = 0; k < nested.length; k++) {
                          observeModalEl(nested[k]);
                          if (isElVisible(nested[k], win)) shouldRecalc = true;
                        }
                      }
                    }
                  }
                }
                if (m && m.removedNodes && m.removedNodes.length) {
                  for (let j = 0; j < m.removedNodes.length; j++) {
                    const node = m.removedNodes[j];
                    if (isDialogNode(node) || clearedBackdrops.has(node)) {
                      shouldRecalc = true;
                    }
                  }
                }
              }
              if (shouldRecalc) recalculate();
            });
            for (let i = 0; i < containers.length; i++) {
              modalBodyObserver.observe(containers[i], { childList: true });
            }
          } catch (e) {
            modalBodyObserver = null;
          }
        }
      }
    }

    function statusBarEl() {
      if (o.footer) return o.footer;
      return doc && typeof doc.getElementById === 'function' ? doc.getElementById('status-bar') : null;
    }

    function headerHeight() {
      const h = o.header || (doc && typeof doc.getElementById === 'function' ? doc.getElementById('header') : null);
      return measureBarHeight(h, win);
    }

    function publishLiveBottom(height) {
      const px = Math.max(0, Math.round(height || 0));
      if (px === lastLiveBottom) return px;
      lastLiveBottom = px;
      setRootPx(doc, LIVE_BOTTOM_PROP, px);
      return px;
    }

    function measureStatusBar() {
      const bar = statusBarEl();
      const h = measureBarHeight(bar, win);
      return publishLiveBottom(h);
    }

    function getBottomInset() {
      return measureStatusBar();
    }

    function onViewportResize() {
      recalculate();
      if (api.current && typeof api.current.syncLiveTop === 'function') {
        api.current.syncLiveTop();
      }
    }

    function attachStatusBarObserver() {
      const bar = statusBarEl();
      if (!ResizeObs || !bar || observedBar === bar) return;
      if (resizeObserver) {
        try { resizeObserver.disconnect(); } catch (e) { /* ignore */ }
      }
      try {
        resizeObserver = new ResizeObs(() => {
          recalculate();
        });
        resizeObserver.observe(bar);
        observedBar = bar;
      } catch (e) {
        resizeObserver = null;
        observedBar = null;
      }
    }

    function start() {
      if (started) {
        attachStatusBarObserver();
        attachModalObservers();
        measureStatusBar();
        return;
      }
      started = true;
      attachStatusBarObserver();
      attachModalObservers();
      measureStatusBar();
      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('resize', onViewportResize, { passive: true });
      }
    }

    function stop() {
      if (!started) return;
      started = false;
      if (resizeObserver) {
        try { resizeObserver.disconnect(); } catch (e) { /* ignore */ }
        resizeObserver = null;
      }
      observedBar = null;
      if (modalClassObserver) {
        try { modalClassObserver.disconnect(); } catch (e) { /* ignore */ }
        modalClassObserver = null;
      }
      if (modalBodyObserver) {
        try { modalBodyObserver.disconnect(); } catch (e) { /* ignore */ }
        modalBodyObserver = null;
      }
      observedModals = new WeakSet();
      clearBackdropClearances(null);
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('resize', onViewportResize);
      }
    }

    function register(id, config) {
      if (!id || !config) return;
      entries.set(id, Object.assign({ id: id, priority: 50, group: null, gap: OVERLAY_GAP }, config));
    }

    function unregister(id) {
      entries.delete(id);
    }

    function closeCompeting(id) {
      const target = entries.get(id);
      if (!target || !target.group) return;
      const group = target.group;
      entries.forEach((entry, key) => {
        if (key === id || entry.group !== group) return;
        const open = typeof entry.isOpen === 'function' ? entry.isOpen() : isElVisible(resolveEl(entry), win);
        if (open && typeof entry.close === 'function') {
          try { entry.close(); } catch (e) { /* ignore */ }
        }
      });
    }

    function resolveEl(entry) {
      if (!entry) return null;
      if (typeof entry.getEl === 'function') return entry.getEl();
      return entry.el || null;
    }

    function getDomEl(id, selector) {
      if (!doc) return null;
      if (id && typeof doc.getElementById === 'function') {
        const byId = doc.getElementById(id);
        if (byId) return byId;
      }
      if (selector && typeof doc.querySelector === 'function') {
        return doc.querySelector(selector);
      }
      return null;
    }

    function collectActiveById(id, el, vh) {
      if (!el || !isElVisible(el, win)) return null;
      if ((id === 'inline-prompt-bar' || id === 'cli-filter-bar') && !isBottomDockedBar(el, vh)) return null;
      const r = rectOf(el);
      if (!r || !(r.height > 0)) return null;
      return { id: id, el: el, rect: r };
    }

    function clampPopoverMaxHeight(el, bottomPx, vh, topSafe, reserveAbove) {
      if (!el || !el.style || !(vh > 0)) return;
      const avail = Math.max(120, Math.floor(vh - bottomPx - topSafe - reserveAbove));
      const defaultMax = 480;
      const targetMax = Math.min(defaultMax, avail);
      el.style.maxHeight = targetMax + 'px';
    }

    function applyVerticalOffset(el, obstacles, baseBottom, gap, vh, topSafe, resetWhenUnobstructed) {
      if (!el || !el.style) return null;
      // Clear previous inline override before measuring unobstructed horizontal rect if needed,
      // or measure current horizontal span (left/right/width do not depend on bottom).
      const r = rectOf(el);
      if (!r || !(r.height > 0)) return null;
      const stacked = computeStackedBottom(r, obstacles, baseBottom, gap, vh, topSafe);
      const unobstructed = Math.max(0, Math.round(baseBottom));
      if (resetWhenUnobstructed && stacked <= unobstructed) {
        el.style.bottom = '';
      } else {
        el.style.bottom = stacked + 'px';
      }
      // Return the updated rect (synthetic if DOM doesn't reflow synchronously in mock tests)
      const after = rectOf(el);
      if (after && after.height > 0 && vh > 0) {
        const expectedBottom = vh - stacked;
        if (Math.abs(after.bottom - expectedBottom) <= 2) return after;
      }
      return {
        left: r.left,
        right: r.right,
        width: r.width,
        height: r.height,
        bottom: vh > 0 ? vh - stacked : r.bottom,
        top: vh > 0 ? vh - stacked - r.height : r.top
      };
    }

    function recalculate() {
      if (recalculating) return;
      recalculating = true;
      try {
        attachStatusBarObserver();
        const liveBottom = measureStatusBar();
        const vh = viewportHeightOf(win, doc);
        const topSafe = headerHeight() + TOP_SAFE_MARGIN;

        // 1. Gather Priority 10 docked bars (#inline-prompt-bar, #cli-filter-bar)
        const placedRects = [];
        const inlineBar = resolveEl(entries.get('inline-prompt-bar')) || getDomEl('inline-prompt-bar');
        const cliBar = resolveEl(entries.get('cli-filter-bar')) || getDomEl('cli-filter-bar');
        const inlineActive = collectActiveById('inline-prompt-bar', inlineBar, vh);
        if (inlineActive) placedRects.push(inlineActive.rect);
        const cliActive = collectActiveById('cli-filter-bar', cliBar, vh);
        if (cliActive) placedRects.push(cliActive.rect);

        // Pre-measure rescue pill & toast height so tall right-column popovers leave room when both are open.
        const openModals = getOpenModals();
        const hasOpenModal = openModals.length > 0;
        if (started && hasOpenModal) {
          for (let i = 0; i < openModals.length; i++) {
            observeModalEl(openModals[i]);
          }
        }
        const rescueEl = resolveEl(entries.get('voice-rescue-pill')) || getDomEl('voice-rescue-pill', '.voice-rescue-pill');
        const rescueVisible = isElVisible(rescueEl, win);
        const rescueRect0 = rescueVisible ? rectOf(rescueEl) : null;
        const toastEl = resolveEl(entries.get('floating-toast')) || getDomEl('floating-toast');
        const toastVisible = isElVisible(toastEl, win);
        const toastRect0 = toastVisible ? rectOf(toastEl) : null;

        // 2. Priority 20 right-column popovers (#running-tasks-panel, #status-ai-pop, #status-overflow-menu, #zoom-popover, #encoding-popover)
        const popoverIds = ['running-tasks-panel', 'status-ai-pop', 'status-overflow-menu', 'zoom-popover', 'encoding-popover'];
        for (let i = 0; i < popoverIds.length; i++) {
          const pid = popoverIds[i];
          const entry = entries.get(pid);
          const el = resolveEl(entry) || getDomEl(pid);
          if (!el || !isElVisible(el, win)) {
            if (el && el.style && pid === 'running-tasks-panel') el.style.maxHeight = '';
            continue;
          }
          const baseBottom = liveBottom + POPOVER_GAP;
          const r0 = rectOf(el);
          if (!r0 || !(r0.height > 0)) continue;

          // Respect any trigger-derived baseBottom, never drop below liveBottom + POPOVER_GAP,
          // and lift above any horizontally intersecting bottom-docked bar.
          const hasBaseFn = entry && typeof entry.baseBottom === 'function';
          const entryBase = hasBaseFn ? entry.baseBottom(liveBottom) : baseBottom;
          const startBottom = Number.isFinite(entryBase) ? Math.max(baseBottom, Math.round(entryBase)) : baseBottom;
          const neededBottom = computeStackedBottom(r0, placedRects, startBottom, OVERLAY_GAP, vh, topSafe);

          let reserveAbove = 0;
          if (rescueRect0 && rescueRect0.height > 0 && rectsIntersectX(r0, rescueRect0)) {
            reserveAbove += Math.round(rescueRect0.height) + OVERLAY_GAP;
          }
          if (!hasOpenModal && toastRect0 && toastRect0.height > 0 && rectsIntersectX(r0, toastRect0)) {
            reserveAbove += Math.round(toastRect0.height) + TOAST_GAP;
          }
          if (pid === 'running-tasks-panel' || pid === 'status-ai-pop') {
            clampPopoverMaxHeight(el, neededBottom, vh, topSafe, reserveAbove);
          }
          if (el.style) {
            if (!hasBaseFn && neededBottom <= baseBottom) {
              el.style.bottom = '';
            } else {
              el.style.bottom = neededBottom + 'px';
            }
          }
          const afterPop = rectOf(el);
          const finalRect = (afterPop && afterPop.height > 0 && vh > 0 && Math.abs(afterPop.bottom - (vh - neededBottom)) <= 2)
            ? afterPop
            : {
              left: r0.left,
              right: r0.right,
              width: r0.width,
              height: r0.height,
              bottom: vh > 0 ? vh - neededBottom : r0.bottom,
              top: vh > 0 ? vh - neededBottom - r0.height : r0.top
            };
          placedRects.push(finalRect);
        }

        // 3. Priority 30 .voice-rescue-pill
        if (rescueVisible && rescueEl) {
          const defaultRescueBottom = liveBottom + 12;
          const rescueFinal = applyVerticalOffset(rescueEl, placedRects, defaultRescueBottom, OVERLAY_GAP, vh, topSafe, false);
          if (rescueFinal) placedRects.push(rescueFinal);
        }

        // 4. Priority 35 .voice-indicator (fallback left-bottom pill)
        const indicatorEl = resolveEl(entries.get('voice-indicator')) || getDomEl(null, '.voice-indicator');
        if (indicatorEl && isElVisible(indicatorEl, win)) {
          const defaultIndicatorBottom = liveBottom + 12;
          const indicatorFinal = applyVerticalOffset(indicatorEl, placedRects, defaultIndicatorBottom, OVERLAY_GAP, vh, topSafe, true);
          if (indicatorFinal) placedRects.push(indicatorFinal);
        }

        // 5. Priority 40 #floating-toast
        const nextCleared = new Set();
        if (hasOpenModal) {
          if (toastEl) {
            if (typeof toastEl.setAttribute === 'function') {
              toastEl.setAttribute('data-modal-anchor', 'top');
            }
            if (toastEl.style) {
              toastEl.style.bottom = '';
            }
          }
          if (toastVisible && toastEl) {
            const toastRect = rectOf(toastEl) || toastRect0;
            const toastHeight = toastRect && toastRect.height > 0 ? Math.ceil(toastRect.height) : 0;
            const neededTop = toastHeight > 0 ? (MODAL_TOAST_TOP + toastHeight + MODAL_TOAST_GAP) : 0;
            if (neededTop > 0) {
              for (let i = 0; i < openModals.length; i++) {
                const modal = openModals[i];
                if (!modal || !modal.classList || typeof modal.classList.contains !== 'function' || !modal.classList.contains('modal-backdrop')) {
                  continue;
                }
                const card = typeof modal.querySelector === 'function' ? modal.querySelector('.modal-card') : null;
                const cardRect = card ? rectOf(card) : null;
                if (!cardRect || !(cardRect.height > 0)) continue;
                if (!rectsIntersectX(toastRect, cardRect)) continue;
                const alreadyCleared = typeof modal.getAttribute === 'function' && modal.getAttribute('data-toast-clearance') === 'top';
                const naturalTop = vh > 0 ? Math.floor((vh - cardRect.height) / 2) : cardRect.top;
                const wouldIntersect = alreadyCleared
                  ? (naturalTop < neededTop || cardRect.top < neededTop)
                  : (cardRect.top < neededTop);
                if (wouldIntersect) {
                  if (typeof modal.setAttribute === 'function') {
                    modal.setAttribute('data-toast-clearance', 'top');
                  }
                  if (modal.style) {
                    modal.style.paddingTop = neededTop + 'px';
                  }
                  clearedBackdrops.add(modal);
                  nextCleared.add(modal);
                }
              }
            }
          }
        } else {
          if (toastEl && typeof toastEl.removeAttribute === 'function') {
            toastEl.removeAttribute('data-modal-anchor');
          }
          if (toastVisible && toastEl) {
            const defaultToastBottom = liveBottom + 12;
            applyVerticalOffset(toastEl, placedRects, defaultToastBottom, TOAST_GAP, vh, topSafe, true);
          } else if (toastEl && toastEl.style) {
            toastEl.style.bottom = '';
          }
        }
        clearBackdropClearances(nextCleared);
      } finally {
        recalculating = false;
      }
    }

    function notifyOpen(id) {
      closeCompeting(id);
      recalculate();
    }

    function notifyClose() {
      recalculate();
    }

    function computeFloatingToastBottom(toastEl) {
      const liveBottom = measureStatusBar();
      const el = toastEl || resolveEl(entries.get('floating-toast')) || getDomEl('floating-toast');
      if (!el || !isElVisible(el, win)) return null;
      if (getOpenModals().length > 0) return null;
      const vh = viewportHeightOf(win, doc);
      const topSafe = headerHeight() + TOP_SAFE_MARGIN;
      const obstacles = [];
      const ids = [
        ['inline-prompt-bar', null],
        ['cli-filter-bar', null],
        ['running-tasks-panel', null],
        ['status-ai-pop', null],
        ['status-overflow-menu', null],
        ['zoom-popover', null],
        ['encoding-popover', null],
        ['voice-rescue-pill', '.voice-rescue-pill'],
        ['voice-indicator', '.voice-indicator']
      ];
      for (let i = 0; i < ids.length; i++) {
        const entry = entries.get(ids[i][0]);
        const node = resolveEl(entry) || getDomEl(ids[i][0], ids[i][1]);
        const active = collectActiveById(ids[i][0], node, vh);
        if (active) obstacles.push(active.rect);
      }
      const tr = rectOf(el);
      if (!tr) return liveBottom + 12;
      return computeStackedBottom(tr, obstacles, liveBottom + 12, TOAST_GAP, vh, topSafe);
    }

    return {
      start, stop, measureStatusBar, getBottomInset, register, unregister,
      notifyOpen, notifyClose, recalculate, computeFloatingToastBottom,
      getLastLiveBottom: () => lastLiveBottom
    };
  }

  let sharedBottomLayout = null;
  function getBottomLayout() {
    if (!sharedBottomLayout) {
      sharedBottomLayout = createBottomLayout();
    }
    return sharedBottomLayout;
  }

  // ---- top-edge overlay layout coordinator ----
  function createTopLayout(opts) {
    const o = opts || {};
    const doc = o.doc || (typeof document !== 'undefined' ? document : null);
    const win = o.win || (typeof window !== 'undefined' ? window : null);
    const ResizeObs = resolveObs(o.ResizeObserver, win, 'ResizeObserver');
    let started = false, resizeObserver = null, observedEls = [], listeningResize = false;
    let lastTopBannerH = null, lastVoiceBannerH = null, recalculating = false;

    const getEl = (k, id) => o[k] || (doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null);
    const pub = (prop, px, prev) => { if (px !== prev) setRootPx(doc, prop, px); return px; };
    const onResize = () => recalculate();

    function detachWatchers() {
      if (resizeObserver) { try { resizeObserver.disconnect(); } catch (e) {} resizeObserver = null; }
      observedEls = [];
      if (listeningResize && win && typeof win.removeEventListener === 'function') win.removeEventListener('resize', onResize);
      listeningResize = false;
    }

    function syncWatchers(targets) {
      if (!targets.length) { detachWatchers(); return; }
      if (!listeningResize && win && typeof win.addEventListener === 'function') {
        win.addEventListener('resize', onResize, { passive: true });
        listeningResize = true;
      }
      if (!ResizeObs) return;
      if (resizeObserver && observedEls.length === targets.length && targets.every((el, i) => observedEls[i] === el)) return;
      if (resizeObserver) { try { resizeObserver.disconnect(); } catch (e) {} }
      try {
        resizeObserver = new ResizeObs(onResize);
        targets.forEach((el) => resizeObserver.observe(el));
        observedEls = targets.slice();
      } catch (e) { resizeObserver = null; observedEls = []; }
    }

    function recalculate() {
      if (recalculating) return { bannerHeight: lastVoiceBannerH || 0, recoveryHeight: 0, topBannerHeight: lastTopBannerH || 0 };
      recalculating = true;
      try {
        const bannerEl = getEl('voiceBanner', 'voice-inline-banner');
        const recoveryEl = getEl('voiceRecoveryBar', 'voice-recovery-bar');
        const bannerVis = isElVisible(bannerEl, win);
        const recoveryVis = isElVisible(recoveryEl, win);
        if (!bannerVis && !recoveryVis) {
          lastVoiceBannerH = pub(VOICE_BANNER_HEIGHT_PROP, 0, lastVoiceBannerH);
          lastTopBannerH = pub(TOP_BANNER_PROP, 0, lastTopBannerH);
          detachWatchers();
          return { bannerHeight: 0, recoveryHeight: 0, topBannerHeight: 0 };
        }
        const bannerH = bannerVis ? measureBarHeight(bannerEl, win) : 0;
        const recoveryH = recoveryVis ? measureBarHeight(recoveryEl, win) : 0;
        const topBannerH = bannerH && recoveryH ? bannerH + OVERLAY_GAP + recoveryH : bannerH || (recoveryH ? OVERLAY_GAP + recoveryH : 0);
        lastVoiceBannerH = pub(VOICE_BANNER_HEIGHT_PROP, bannerH, lastVoiceBannerH);
        lastTopBannerH = pub(TOP_BANNER_PROP, topBannerH, lastTopBannerH);
        syncWatchers([bannerVis && bannerEl, recoveryVis && recoveryEl].filter(Boolean));
        return { bannerHeight: bannerH, recoveryHeight: recoveryH, topBannerHeight: topBannerH };
      } finally {
        recalculating = false;
      }
    }

    return {
      start: () => { started = true; return recalculate(); },
      stop: () => { started = false; detachWatchers(); },
      recalculate,
      notifyChange: recalculate,
      notifyOpen: recalculate,
      notifyClose: recalculate,
      isStarted: () => started,
      getLastTopBannerHeight: () => lastTopBannerH || 0,
      getLastVoiceBannerHeight: () => lastVoiceBannerH || 0
    };
  }

  let sharedTopLayout = null;
  const getTopLayout = () => (sharedTopLayout || (sharedTopLayout = createTopLayout()));

  const api = {
    DEAD_ZONE, HOT_ZONE, HOT_DWELL_MS, HOT_LEAVE_MS, INTENT_MS, AWAY_CLASS,
    FOOTER_PINS, ZEN_FOOTER_PINS, HEADER_PINS, OVERLAY_GAP, TOAST_GAP, POPOVER_GAP,
    LIVE_TOP_PROP, LIVE_BOTTOM_PROP, TOP_BANNER_PROP, VOICE_BANNER_HEIGHT_PROP,
    coverage, insets, hotZoneOf, movedFar, isNavigationKey, measureBarHeight,
    rectsIntersectX, computeStackedBottom, create, createBottomLayout, createTopLayout,
    get bottomLayout() { return getBottomLayout(); },
    get topLayout() { return getTopLayout(); },
    current: null
  };
  global.ChromeOverlay = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
