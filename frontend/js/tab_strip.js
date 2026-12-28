// syki::sok index tabs (v2, docs/design/v2-plan-P3.md): the pure parts of the thin strip of tabs on the window's edge.
//
// What is here touches no document and starts nothing when it loads, so Node can test all of it (frontend/js/tab_strip_test.js):
//   stripsFor(state)              which strips the four views show: one page / a book (left + right) / preview beside the note / preview only
//   distanceOf(index, selected)   how far a tab is from the selected one (the CSS shades by it: --d)
//   mixFor(distance, ...)         how much accent a tab is filled with at that distance (what css `--tab-o` computes; the tests share the numbers)
//   keyMove(key, index, count)    arrow keys, Home and End inside a strip (a vertical tablist: Up/Down, wraps around)
//   dropTarget(rects, y, id)      where a tab dragged to height `y` would land
//   reorder(ids, from, to, after) the new order of ids after that drop
//   pinnedWidth(raw)              the width a pinned strip takes for a dragged width: clamped, or 'unpin' when dragged past the least that holds its buttons
//   reconcile(listEl, items, cache, hooks)
//                                 keyed update of the tabs: an element per tab that is made once, kept in `cache`, and only written when
//                                 something about its tab changed. Needs nothing of the DOM but `children`, `appendChild` and `innerHTML = ''`
//                                 (the test doubles of the app have no more), and does no work at all for a render that changes nothing.
//
// Cost model: nothing runs per keystroke. The app calls reconcile() when the tab bar is drawn; a draw that changed nothing compares
// N values and writes nothing.
(function (global) {
  'use strict';

  // The shading of a tab by its distance from the selected one: `max(floor, base - step * distance)`, the selected tab being 1. The
  // same three numbers are the CSS variables --tab-mix-floor / --tab-mix-base / --tab-mix-step (css/style.css); a test compares them.
  const MIX_FLOOR = 0.2;
  const MIX_BASE = 0.68;
  const MIX_STEP = 0.12;
  // A tab further away than this is shaded like this one, so moving the selection rewrites only the tabs near it.
  const MAX_DISTANCE = 12;

  // ---- which strips a view shows ------------------------------------------------------------------------------------------------

  // state: { isPreviewMode, isSplitMode, secondaryViewMode }. The views (docs/design/v2-visual-2026-10.md 4.2):
  //   'left'  one page, or the note with its preview beside it (the preview follows the left page, so there is nothing to pick on the right)
  //   'both'  two note pages: each has its own strip
  //   'none'  the preview alone
  function stripsFor(state) {
    const s = state || {};
    if (s.isPreviewMode) return { mode: 'none', left: false, right: false };
    if (s.isSplitMode && (s.secondaryViewMode === 'editor' || s.secondaryViewMode === 'agent')) return { mode: 'both', left: true, right: true };
    return { mode: 'left', left: true, right: false };
  }

  // ---- shading ------------------------------------------------------------------------------------------------------------------

  // The index distance of a tab from the selected one; a strip with no selected tab is "far" for every tab.
  function distanceOf(index, selectedIndex) {
    if (!(selectedIndex >= 0) || !(index >= 0)) return MAX_DISTANCE;
    return Math.min(Math.abs(index - selectedIndex), MAX_DISTANCE);
  }

  function mixFor(distance, floor, base, step) {
    const d = Number(distance);
    if (!(d > 0)) return 1;
    const f = floor === undefined ? MIX_FLOOR : floor;
    const b = base === undefined ? MIX_BASE : base;
    const s = step === undefined ? MIX_STEP : step;
    return Math.max(f, b - s * d);
  }

  // ---- keys ---------------------------------------------------------------------------------------------------------------------

  // The index a key moves the focus to inside a strip of `count` tabs from `index`, or -1 when the key is not a movement. Up/Down walk
  // (and wrap), Left/Right do the same so a strip also answers to the arrows of a horizontal tablist; Home and End jump.
  function keyMove(key, index, count) {
    if (!(count > 0)) return -1;
    const at = index >= 0 && index < count ? index : 0;
    switch (key) {
      case 'ArrowDown': case 'ArrowRight': return (at + 1) % count;
      case 'ArrowUp': case 'ArrowLeft': return (at - 1 + count) % count;
      case 'Home': return 0;
      case 'End': return count - 1;
      default: return -1;
    }
  }

  // ---- reordering ---------------------------------------------------------------------------------------------------------------

  // rects: [{ id, top, bottom }] (vertical) or [{ id, left, right }] (horizontal) in strip order, pos: the pointer's coordinate
  // (clientY or clientX), draggedId: the tab being dragged (never its own target), axis: optional 'vertical' | 'horizontal'.
  // The tab the pointer is over takes the dragged one before it (first half) or after it (second half); before the first or
  // after the last tab the dragged one goes to that end. null when nothing is a target (the pointer is over the dragged tab itself).
  function dropTarget(rects, pos, draggedId, axis) {
    const list = Array.isArray(rects) ? rects : [];
    const useHoriz = (r) => axis === 'horizontal' || (axis !== 'vertical' && r && r.left !== undefined && r.right !== undefined && r.top === undefined && r.bottom === undefined);
    const startOf = (r) => (useHoriz(r) ? r.left : r.top);
    const endOf = (r) => (useHoriz(r) ? r.right : r.bottom);
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      if (r.id === draggedId) continue;
      const start = startOf(r);
      const end = endOf(r);
      if (pos >= start && pos <= end) return { id: r.id, after: pos > start + (end - start) / 2 };
    }
    if (list.length > 1) {
      const first = list[0];
      const last = list[list.length - 1];
      if (pos < startOf(first) && first.id !== draggedId) return { id: first.id, after: false };
      if (pos > endOf(last) && last.id !== draggedId) return { id: last.id, after: true };
    }
    return null;
  }

  // ids: the tabs' ids in order. Moves `fromId` next to `toId` (after it when `after`). Returns the new order, or null when nothing
  // would change (unknown ids, dropped on itself, or already there).
  function reorder(ids, fromId, toId, after) {
    const list = Array.isArray(ids) ? ids.slice() : [];
    const from = list.indexOf(fromId);
    if (from < 0 || fromId === toId || list.indexOf(toId) < 0) return null;
    list.splice(from, 1);
    let to = list.indexOf(toId);
    if (after) to++;
    list.splice(to, 0, fromId);
    for (let i = 0; i < list.length; i++) if (list[i] !== ids[i]) return list;
    return null;
  }

  // ---- keyed update -------------------------------------------------------------------------------------------------------------

  // Makes listEl hold one element per item, in the items' order.
  //   items   the tabs, in order
  //   cache   Map key -> element, owned by the caller; entries are added for new items and dropped for items that are gone
  //   hooks   { keyOf(item), make(item, index) -> a new element, update(el, item, index) }
  // Every element is made once and written only by update() (which is told about every item, every time, and writes only what changed).
  // listEl is touched only when the elements it holds are not already the first ones of the list in order: new ones at the end are
  // appended, anything else (a tab closed or moved, in the middle) empties the list and appends the kept elements again.
  // Returns { structural, created, removed } so the caller knows whether the DOM changed shape (the focus may have been lost then).
  function reconcile(listEl, items, cache, hooks) {
    const want = [];
    const seen = new Set();
    let created = 0;
    let removed = 0;
    for (let i = 0; i < items.length; i++) {
      const key = hooks.keyOf(items[i]);
      let el = cache.get(key);
      if (!el) {
        el = hooks.make(items[i], i);
        cache.set(key, el);
        created++;
      }
      hooks.update(el, items[i], i);
      want.push(el);
      seen.add(key);
    }
    if (cache.size > want.length) {
      Array.from(cache.keys()).forEach((key) => {
        if (!seen.has(key)) { cache.delete(key); removed++; }
      });
    }
    const have = listEl.children || [];
    let structural = false;
    let prefix = true; // the list holds the first elements of `want`, in order (an extra element at the end counts as a mismatch with undefined)
    for (let i = 0; prefix && i < have.length; i++) if (have[i] !== want[i]) prefix = false;
    if (prefix) {
      for (let i = have.length; i < want.length; i++) listEl.appendChild(want[i]);
    } else {
      structural = true;
      listEl.innerHTML = '';
      for (let i = 0; i < want.length; i++) listEl.appendChild(want[i]);
    }
    return { structural, created, removed };
  }

  // ---- the width of a pinned strip ----------------------------------------------------------------------------------------------

  // The strip's foot holds three buttons (four while the All tabs button shows); PINNED_MIN is the least width that keeps them whole (about
  // 24px each). Dragged further than PINNED_UNPIN the strip is let go: it stops being pinned, and the next pin starts from the last width.
  const PINNED_DEFAULT = 200;
  const PINNED_MIN = 96;
  const PINNED_MAX = 480;
  const PINNED_UNPIN = 72;

  // raw: the width the pointer asks for, in px; viewportWidth (optional): clamps max above 520px to leave 320px for workspace.
  function pinnedWidth(raw, viewportWidth) {
    const vp = Number(viewportWidth);
    const max = isFinite(vp) && vp > 520 ? Math.max(PINNED_MIN, Math.min(PINNED_MAX, Math.floor(vp - 320))) : PINNED_MAX;
    const n = Number(raw);
    if (!isFinite(n)) return { width: Math.min(PINNED_DEFAULT, max), unpin: false, max };
    return { width: Math.round(Math.min(max, Math.max(PINNED_MIN, n))), unpin: n < PINNED_UNPIN, max };
  }

  // ---- closed-tab reopen stack & recent files -----------------------------------------------------------------------------------

  // Both lists are capped at 20 entries and deduplicated by normalized path (Windows drive/UNC paths compared case-insensitively).
  // File-backed entries store metadata only (no `content`) so session.json stays compact; untitled entries are byte-capped.
  const HISTORY_MAX = 20;
  const CLOSED_ENTRY_BYTES = 262144;
  const CLOSED_TOTAL_BYTES = 1048576;

  const _platform = (global && global.SykiPlatform) || (typeof require === 'function' && typeof module !== 'undefined' && module.exports ? require('./platform.js') : null);

  function historyPathKey(p) {
    return _platform && typeof _platform.normalizePathKey === 'function' ? _platform.normalizePathKey(p) : String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  }

  function historyLimit(max) {
    const n = Number(max);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : HISTORY_MAX;
  }

  function closedBudget(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  }

  function trimClosedBytes(list, maxTotal) {
    let total = 0;
    for (let i = 0; i < list.length; i++) if (!list[i].path && list[i].content) total += list[i].content.length * 2;
    if (total <= maxTotal) return list;
    const out = list.slice();
    for (let i = 0; i < out.length && total > maxTotal; ) {
      const b = !out[i].path && out[i].content ? out[i].content.length * 2 : 0;
      if (b > 0) { out.splice(i, 1); total -= b; } else i++;
    }
    return out;
  }

  function historyBasename(p) {
    const parts = String(p || '').split(/[\\/]/);
    return parts[parts.length - 1] || String(p || '');
  }

  function historyCursorPos(v, maxLen) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return 0;
    const pos = Math.floor(n);
    return Number.isFinite(maxLen) ? Math.min(pos, maxLen) : pos;
  }

  function historyTimestamp(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  function sanitizeClosedTabEntry(raw, maxEntry) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const path = typeof raw.path === 'string' ? raw.path.trim() : '';
    const encoding = (typeof raw.encoding === 'string' && raw.encoding.trim()) || 'UTF-8';
    const closedAt = historyTimestamp(raw.closedAt);
    if (path) {
      return {
        path,
        title: (typeof raw.title === 'string' && raw.title.trim()) || historyBasename(path),
        encoding,
        cursorPos: historyCursorPos(raw.cursorPos),
        closedAt
      };
    }
    if (typeof raw.content !== 'string' || raw.content.trim().length === 0) return null;
    if (raw.content.length * 2 > (maxEntry || CLOSED_ENTRY_BYTES)) return null;
    return {
      path: '',
      title: (typeof raw.title === 'string' && raw.title.trim()) || 'untitled.md',
      content: raw.content,
      encoding,
      cursorPos: historyCursorPos(raw.cursorPos, raw.content.length),
      closedAt
    };
  }

  function sanitizeRecentFileEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const path = typeof raw.path === 'string' ? raw.path.trim() : '';
    if (!path) return null;
    return {
      path,
      title: (typeof raw.title === 'string' && raw.title.trim()) || historyBasename(path),
      encoding: (typeof raw.encoding === 'string' && raw.encoding.trim()) || 'UTF-8',
      cursorPos: historyCursorPos(raw.cursorPos),
      lastOpenedAt: historyTimestamp(raw.lastOpenedAt)
    };
  }

  // Normalizes a persisted closedTabs array (oldest -> newest, stack top is the last element).
  function normalizeClosedTabs(raw, max, opts) {
    if (!Array.isArray(raw)) return [];
    const limit = historyLimit(max);
    const maxTotal = closedBudget(opts?.maxTotalBytes, CLOSED_TOTAL_BYTES);
    const maxEntry = Math.min(maxTotal, closedBudget(opts?.maxEntryBytes, CLOSED_ENTRY_BYTES));
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const entry = sanitizeClosedTabEntry(raw[i], maxEntry);
      if (!entry) continue;
      if (entry.path) {
        const key = historyPathKey(entry.path);
        for (let j = out.length - 1; j >= 0; j--) {
          if (out[j].path && historyPathKey(out[j].path) === key) out.splice(j, 1);
        }
      }
      out.push(entry);
    }
    return trimClosedBytes(out.length > limit ? out.slice(out.length - limit) : out, maxTotal);
  }

  // Pushes a closed tab onto the LIFO stack (returns a new array; does not mutate `list`).
  function pushClosedTab(list, entry, max, opts) {
    const limit = historyLimit(max);
    const maxTotal = closedBudget(opts?.maxTotalBytes, CLOSED_TOTAL_BYTES);
    const maxEntry = Math.min(maxTotal, closedBudget(opts?.maxEntryBytes, CLOSED_ENTRY_BYTES));
    const base = normalizeClosedTabs(list, limit, opts);
    const clean = sanitizeClosedTabEntry(entry, maxEntry);
    if (!clean) return base;
    if (clean.path) {
      const key = historyPathKey(clean.path);
      for (let i = base.length - 1; i >= 0; i--) {
        if (base[i].path && historyPathKey(base[i].path) === key) base.splice(i, 1);
      }
    }
    base.push(clean);
    return trimClosedBytes(base.length > limit ? base.slice(base.length - limit) : base, maxTotal);
  }

  // Pops the most recently closed tab from the LIFO stack -> { item, list } (does not mutate `list`).
  function popClosedTab(list) {
    if (!Array.isArray(list) || list.length === 0) return { item: null, list: [] };
    return { item: list[list.length - 1], list: list.slice(0, -1) };
  }

  // Normalizes a persisted recentFiles array (most-recent-first).
  // Drops non-file entries, deduplicates by pathKey keeping the first (most recent) occurrence, and caps to `max` (default 20).
  function normalizeRecentFiles(raw, max) {
    if (!Array.isArray(raw)) return [];
    const limit = historyLimit(max);
    const seen = new Set();
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const entry = sanitizeRecentFileEntry(raw[i]);
      if (!entry) continue;
      const key = historyPathKey(entry.path);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
      if (out.length >= limit) break;
    }
    return out;
  }

  // Records a file-backed entry at the front of recentFiles (returns a new array; does not mutate `list`).
  function recordRecentFile(list, entry, max) {
    const limit = historyLimit(max);
    const base = normalizeRecentFiles(list, limit);
    const clean = sanitizeRecentFileEntry(entry);
    if (!clean) return base;
    const key = historyPathKey(clean.path);
    const filtered = base.filter((item) => historyPathKey(item.path) !== key);
    filtered.unshift(clean);
    return filtered.length > limit ? filtered.slice(0, limit) : filtered;
  }

  const api = {
    MIX_FLOOR, MIX_BASE, MIX_STEP, MAX_DISTANCE,
    PINNED_DEFAULT, PINNED_MIN, PINNED_MAX, PINNED_UNPIN,
    HISTORY_MAX,
    stripsFor, distanceOf, mixFor, keyMove, dropTarget, reorder, reconcile, pinnedWidth,
    pushClosedTab, popClosedTab, recordRecentFile, normalizeClosedTabs, normalizeRecentFiles
  };
  global.TabStrip = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
