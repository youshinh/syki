// Pure vanilla JS Markdown document outline parser, deterministic slugger, and lazy pinnable drawer controller.
// Loaded on demand via FEATURE_SCRIPTS.outline in app.js (zero startup parse cost).
(function (global) {
  'use strict';

  function stripInlineMarkdown(raw) {
    let s = String(raw || '');
    // Images: ![alt](url) -> alt
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    // Inline links: [text](url) -> text
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    // Reference links: [text][ref] -> text
    s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
    // Inline code spans: `code` -> code
    s = s.replace(/`+([^`]*?)`+/g, '$1');
    // Bold / italic / strikethrough markers (loop once for nested emphasis)
    s = s.replace(/(\*\*|__|~~)(.*?)\1/g, '$2');
    s = s.replace(/(\*|_)(.*?)\1/g, '$2');
    // Backslash escapes of ASCII punctuation
    s = s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1');
    return s.replace(/\s+/g, ' ').trim();
  }

  function slugifyHeading(text) {
    let s = String(text || '');
    if (typeof s.normalize === 'function') s = s.normalize('NFKC');
    s = s
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\s_-]+/gu, '')
      .replace(/[\s]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    return s || 'section';
  }

  function createSlugger() {
    const used = new Set();
    const counts = new Map();
    return function slug(text) {
      const base = slugifyHeading(text);
      if (!used.has(base)) {
        used.add(base);
        counts.set(base, 1);
        return base;
      }
      let n = counts.get(base) || 1;
      let candidate = base + '-' + n;
      while (used.has(candidate)) {
        n++;
        candidate = base + '-' + n;
      }
      counts.set(base, n + 1);
      used.add(candidate);
      return candidate;
    };
  }

  function stripAtxClosingHashes(text) {
    // CommonMark: optional closing sequence of #s preceded by spaces/tabs and followed only by spaces/tabs.
    return text.replace(/[ \t]+#+[ \t]*$/, '').replace(/^#+[ \t]*$/, '').trim();
  }

  function isSetextCandidateLine(line) {
    if (!line || !line.trim()) return false;
    // Indented code block (4+ leading spaces or tab)
    if (/^(?: {4}|\t)/.test(line)) return false;
    // Blockquote, list item, thematic break, ATX heading
    if (/^ {0,3}>/.test(line)) return false;
    if (/^ {0,3}(?:[-+*][ \t]+|\d{1,9}[.)][ \t]+)/.test(line)) return false;
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) return false;
    if (/^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/.test(line)) return false;
    return true;
  }

  // Extract ATX (#..######) and Setext (===/---) headings outside fenced code blocks and HTML comments.
  // Returns [{ level, text, rawText, line, offset, slug }].
  function parseHeadings(markdown) {
    const src = String(markdown || '');
    if (!src) return [];

    const headings = [];
    const slugger = createSlugger();

    let openFenceChar = '';
    let openFenceLen = 0;
    let inHtmlComment = false;
    let inFrontmatter = false;

    // Track previous non-empty candidate line for Setext headings
    let prevCandidate = null; // { line, offset, text }

    let pos = 0;
    let lineNum = 0;
    const len = src.length;

    while (pos <= len) {
      if (pos === len) break;
      lineNum++;
      const lineStart = pos;
      let lineEnd = src.indexOf('\n', pos);
      let nextPos;
      if (lineEnd === -1) {
        lineEnd = len;
        nextPos = len;
      } else {
        nextPos = lineEnd + 1;
      }
      let line = src.slice(lineStart, lineEnd);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      pos = nextPos;

      // 0. YAML frontmatter at top of file (--- ... --- or ...)
      if (lineNum === 1 && /^---[ \t]*$/.test(line)) {
        // Only treat as frontmatter if a closing --- or ... exists later
        const rest = src.slice(pos);
        if (/^(?:---|\.\.\.)[ \t]*$/m.test(rest)) {
          inFrontmatter = true;
          prevCandidate = null;
          continue;
        }
      }
      if (inFrontmatter) {
        if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
          inFrontmatter = false;
        }
        prevCandidate = null;
        continue;
      }

      // 1. Inside fenced code block
      if (openFenceChar) {
        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (closeMatch && closeMatch[1][0] === openFenceChar && closeMatch[1].length >= openFenceLen) {
          openFenceChar = '';
          openFenceLen = 0;
        }
        prevCandidate = null;
        continue;
      }

      // 2. Inside multi-line HTML comment
      if (inHtmlComment) {
        const closeIdx = line.indexOf('-->');
        if (closeIdx === -1) {
          prevCandidate = null;
          continue;
        }
        inHtmlComment = false;
        line = line.slice(closeIdx + 3);
        if (!line.trim()) {
          prevCandidate = null;
          continue;
        }
      }

      // 3. Strip inline/multi-line HTML comments starting on this line (outside code fences)
      if (line.indexOf('<!--') !== -1) {
        let cleaned = '';
        let cursor = 0;
        while (cursor < line.length) {
          const openIdx = line.indexOf('<!--', cursor);
          if (openIdx === -1) {
            cleaned += line.slice(cursor);
            break;
          }
          cleaned += line.slice(cursor, openIdx);
          const closeIdx = line.indexOf('-->', openIdx + 4);
          if (closeIdx === -1) {
            inHtmlComment = true;
            break;
          }
          cursor = closeIdx + 3;
        }
        line = cleaned;
        if (!line.trim()) {
          prevCandidate = null;
          continue;
        }
      }

      // 4. Opening fenced code block
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const info = fenceMatch[2] || '';
        if (!(marker[0] === '`' && info.indexOf('`') !== -1)) {
          openFenceChar = marker[0];
          openFenceLen = marker.length;
          prevCandidate = null;
          continue;
        }
      }

      // 5. Setext heading underline (=== or ---) immediately following a valid paragraph line
      if (prevCandidate) {
        const setextMatch = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
        if (setextMatch) {
          const level = setextMatch[1][0] === '=' ? 1 : 2;
          const rawText = prevCandidate.text.trim();
          const displayText = stripInlineMarkdown(rawText);
          if (displayText) {
            headings.push({
              level: level,
              text: displayText,
              rawText: rawText,
              line: prevCandidate.line,
              offset: prevCandidate.offset,
              slug: slugger(displayText)
            });
          }
          prevCandidate = null;
          continue;
        }
      }

      // 6. ATX heading (# through ######)
      const atxMatch = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
      if (atxMatch) {
        const level = atxMatch[1].length;
        const rawText = stripAtxClosingHashes(atxMatch[2] || '');
        const displayText = stripInlineMarkdown(rawText);
        if (displayText) {
          headings.push({
            level: level,
            text: displayText,
            rawText: rawText,
            line: lineNum,
            offset: lineStart,
            slug: slugger(displayText)
          });
        }
        prevCandidate = null;
        continue;
      }

      // 7. Track potential Setext heading line
      if (isSetextCandidateLine(line)) {
        prevCandidate = { line: lineNum, offset: lineStart, text: line };
      } else {
        prevCandidate = null;
      }
    }

    return headings;
  }

  // Binary search for the last heading whose 1-based line <= lineNumber. Returns -1 if none.
  function findActiveHeadingIndex(headings, lineNumber) {
    if (!Array.isArray(headings) || headings.length === 0) return -1;
    const ln = Number(lineNumber) || 1;
    let lo = 0;
    let hi = headings.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (headings[mid].line <= ln) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  // Filter headings by case-insensitive substring match against heading text or slug.
  function filterHeadings(headings, query) {
    if (!Array.isArray(headings)) return [];
    const q = String(query || '').trim().toLowerCase();
    if (!q) return headings.slice();
    return headings.filter(function (h) {
      return (h.text && h.text.toLowerCase().indexOf(q) !== -1) ||
        (h.slug && h.slug.toLowerCase().indexOf(q) !== -1);
    });
  }

  // ---- Lazy Pinnable Outline Drawer Controller ---------------------------------------------

  function createOutlineDrawer(options) {
    const opts = options || {};
    const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    const mountTarget = opts.mountTarget || (doc && doc.getElementById('workspace')) || (doc && doc.body);
    const t = typeof opts.t === 'function' ? opts.t : function (k, fallback) { return fallback || k; };
    const onSelect = typeof opts.onSelect === 'function' ? opts.onSelect : function () {};
    const onPinChange = typeof opts.onPinChange === 'function' ? opts.onPinChange : function () {};
    const onClose = typeof opts.onClose === 'function' ? opts.onClose : function () {};

    let rootEl = null;
    let titleEl = null;
    let pinBtn = null;
    let closeBtn = null;
    let navEl = null;
    let listEl = null;
    let emptyEl = null;

    let isOpen = false;
    let isPinned = !!opts.initialPinned;
    let headings = [];
    let activeIndex = -1;
    let focusedIndex = 0;
    let itemEls = [];

    function label(key, fallback) {
      const val = t(key);
      return (val && val !== key) ? val : fallback;
    }

    function updateLabels() {
      if (!rootEl) return;
      rootEl.setAttribute('aria-label', label('outlineNavAria', 'Document Outline'));
      if (titleEl) titleEl.textContent = label('outlineTitle', 'Outline');
      if (navEl) navEl.setAttribute('aria-label', label('outlineHeadingsAria', 'Headings'));
      if (listEl) listEl.setAttribute('aria-label', label('outlineHeadingsAria', 'Headings'));
      if (pinBtn) {
        const pinLabel = isPinned
          ? label('outlineUnpinTitle', 'Unpin Outline')
          : label('outlinePinTitle', 'Pin Outline');
        pinBtn.setAttribute('title', pinLabel);
        pinBtn.setAttribute('aria-label', pinLabel);
        pinBtn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
        pinBtn.classList.toggle('is-pinned', isPinned);
      }
      if (closeBtn) {
        const closeLabel = label('outlineCloseTitle', 'Close Outline');
        closeBtn.setAttribute('title', closeLabel);
        closeBtn.setAttribute('aria-label', closeLabel);
      }
      if (emptyEl) {
        emptyEl.textContent = label('outlineEmpty', 'No headings in this note');
      }
    }

    function ensureDom() {
      if (rootEl || !doc || !mountTarget) return rootEl;

      rootEl = doc.createElement('aside');
      rootEl.id = 'document-outline-drawer';
      rootEl.className = 'outline-drawer hidden';
      rootEl.setAttribute('role', 'complementary');
      rootEl.setAttribute('data-syki-part', 'outline');

      const header = doc.createElement('header');
      header.className = 'outline-drawer-header';

      titleEl = doc.createElement('h2');
      titleEl.className = 'outline-drawer-title';
      titleEl.id = 'outline-drawer-heading';

      const actions = doc.createElement('div');
      actions.className = 'outline-drawer-actions';

      pinBtn = doc.createElement('button');
      pinBtn.type = 'button';
      pinBtn.id = 'btn-outline-pin';
      pinBtn.className = 'outline-drawer-btn outline-pin-btn';
      pinBtn.setAttribute('data-a11y-keep', '1');
      pinBtn.innerHTML =
        '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">' +
        '<path d="M16 3a1 1 0 0 1 .707.293l4 4a1 1 0 0 1-.217 1.59l-3.09 1.545-.78 4.682a1 1 0 0 1-1.693.543L11.793 12.52l-4.95 4.95a1 1 0 0 1-1.414-1.414l4.95-4.95-3.133-3.134a1 1 0 0 1 .543-1.693l4.682-.78 1.545-3.09A1 1 0 0 1 15 3h1z"></path>' +
        '</svg>';
      pinBtn.addEventListener('click', function () {
        setPinned(!isPinned);
      });

      closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.id = 'btn-outline-close';
      closeBtn.className = 'outline-drawer-btn outline-close-btn';
      closeBtn.setAttribute('data-a11y-keep', '1');
      closeBtn.innerHTML =
        '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<line x1="18" y1="6" x2="6" y2="18"></line>' +
        '<line x1="6" y1="6" x2="18" y2="18"></line>' +
        '</svg>';
      closeBtn.addEventListener('click', function () {
        close({ restoreFocus: true });
      });

      actions.appendChild(pinBtn);
      actions.appendChild(closeBtn);
      header.appendChild(titleEl);
      header.appendChild(actions);

      navEl = doc.createElement('nav');
      navEl.className = 'outline-drawer-nav';

      listEl = doc.createElement('ul');
      listEl.id = 'outline-list';
      listEl.className = 'outline-list';
      listEl.setAttribute('role', 'listbox');
      listEl.setAttribute('aria-labelledby', 'outline-drawer-heading');

      emptyEl = doc.createElement('div');
      emptyEl.className = 'outline-empty hidden';
      emptyEl.setAttribute('role', 'status');

      navEl.appendChild(listEl);
      navEl.appendChild(emptyEl);

      rootEl.appendChild(header);
      rootEl.appendChild(navEl);

      rootEl.addEventListener('keydown', onDrawerKeyDown);
      mountTarget.appendChild(rootEl);

      updateLabels();
      if (global.A11y && typeof global.A11y.refresh === 'function') {
        global.A11y.refresh(doc);
      }
      return rootEl;
    }

    function setFocusedIndex(idx, moveDomFocus) {
      if (itemEls.length === 0) return;
      const clamped = Math.max(0, Math.min(itemEls.length - 1, idx));
      focusedIndex = clamped;
      for (let i = 0; i < itemEls.length; i++) {
        itemEls[i].setAttribute('tabindex', i === clamped ? '0' : '-1');
      }
      const target = itemEls[clamped];
      if (target && moveDomFocus && typeof target.focus === 'function') {
        target.focus();
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ block: 'nearest' });
        }
      }
    }

    function onDrawerKeyDown(e) {
      if (!isOpen || !e) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        close({ restoreFocus: true });
        return;
      }
      if (itemEls.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setFocusedIndex((focusedIndex + 1) % itemEls.length, true);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setFocusedIndex((focusedIndex - 1 + itemEls.length) % itemEls.length, true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        setFocusedIndex(0, true);
      } else if (e.key === 'End') {
        e.preventDefault();
        setFocusedIndex(itemEls.length - 1, true);
      } else if (e.key === 'Enter' || e.key === ' ') {
        const active = doc && doc.activeElement;
        if (active && itemEls.indexOf(active) !== -1) {
          e.preventDefault();
          const idx = itemEls.indexOf(active);
          if (headings[idx]) {
            setActiveIndex(idx);
            onSelect(headings[idx], idx);
          }
        }
      }
    }

    function render(nextHeadings, nextActiveIndex) {
      ensureDom();
      if (!listEl || !emptyEl) return;

      headings = Array.isArray(nextHeadings) ? nextHeadings : [];
      listEl.textContent = '';
      itemEls = [];

      if (headings.length === 0) {
        emptyEl.classList.remove('hidden');
        listEl.classList.add('hidden');
        activeIndex = -1;
        focusedIndex = 0;
        return;
      }

      emptyEl.classList.add('hidden');
      listEl.classList.remove('hidden');

      const frag = doc.createDocumentFragment();
      for (let i = 0; i < headings.length; i++) {
        const h = headings[i];
        const li = doc.createElement('li');
        li.className = 'outline-item-row';
        li.setAttribute('role', 'none');

        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'outline-item outline-level-' + h.level;
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', 'false');
        btn.setAttribute('data-level', String(h.level));
        btn.setAttribute('data-line', String(h.line));
        btn.setAttribute('data-slug', h.slug);
        btn.setAttribute('tabindex', i === 0 ? '0' : '-1');
        btn.setAttribute('title', h.text + ' (Ln ' + h.line + ')');
        btn.textContent = h.text;

        (function (heading, index) {
          btn.addEventListener('click', function () {
            setFocusedIndex(index, false);
            setActiveIndex(index);
            onSelect(heading, index);
          });
          btn.addEventListener('focus', function () {
            setFocusedIndex(index, false);
          });
        })(h, i);

        li.appendChild(btn);
        frag.appendChild(li);
        itemEls.push(btn);
      }
      listEl.appendChild(frag);

      const targetActive = typeof nextActiveIndex === 'number' ? nextActiveIndex : activeIndex;
      activeIndex = -1;
      setActiveIndex(targetActive);
      focusedIndex = activeIndex >= 0 ? activeIndex : 0;
      setFocusedIndex(focusedIndex, false);
    }

    function setActiveIndex(idx) {
      const next = (typeof idx === 'number' && idx >= 0 && idx < itemEls.length) ? idx : -1;
      if (next === activeIndex) return;
      if (activeIndex >= 0 && itemEls[activeIndex]) {
        itemEls[activeIndex].classList.remove('is-active');
        itemEls[activeIndex].setAttribute('aria-selected', 'false');
        itemEls[activeIndex].removeAttribute('aria-current');
      }
      activeIndex = next;
      if (activeIndex >= 0 && itemEls[activeIndex]) {
        itemEls[activeIndex].classList.add('is-active');
        itemEls[activeIndex].setAttribute('aria-selected', 'true');
        itemEls[activeIndex].setAttribute('aria-current', 'location');
        if (isOpen && typeof itemEls[activeIndex].scrollIntoView === 'function') {
          itemEls[activeIndex].scrollIntoView({ block: 'nearest' });
        }
      }
    }

    function setPinned(pinned) {
      const next = !!pinned;
      isPinned = next;
      if (rootEl) rootEl.classList.toggle('is-pinned', isPinned);
      updateLabels();
      onPinChange(isPinned);
    }

    function open(openOpts) {
      ensureDom();
      if (!rootEl) return;
      isOpen = true;
      rootEl.classList.remove('hidden');
      rootEl.classList.toggle('is-pinned', isPinned);
      updateLabels();
      if (openOpts && openOpts.focusList) {
        if (itemEls.length > 0) {
          setFocusedIndex(activeIndex >= 0 ? activeIndex : 0, true);
        } else if (closeBtn && typeof closeBtn.focus === 'function') {
          closeBtn.focus();
        }
      }
    }

    function close(closeOpts) {
      if (!isOpen) return;
      isOpen = false;
      if (rootEl) rootEl.classList.add('hidden');
      onClose(closeOpts || {});
    }

    return {
      open: open,
      close: close,
      render: render,
      setActiveIndex: setActiveIndex,
      setPinned: setPinned,
      updateLabels: updateLabels,
      isOpen: function () { return isOpen; },
      isPinned: function () { return isPinned; },
      getElement: function () { return rootEl; },
      getHeadings: function () { return headings; },
      getActiveIndex: function () { return activeIndex; }
    };
  }

  const api = {
    stripInlineMarkdown: stripInlineMarkdown,
    slugifyHeading: slugifyHeading,
    createSlugger: createSlugger,
    parseHeadings: parseHeadings,
    findActiveHeadingIndex: findActiveHeadingIndex,
    filterHeadings: filterHeadings,
    createOutlineDrawer: createOutlineDrawer
  };

  global.DocOutline = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
