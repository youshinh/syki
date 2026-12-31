// syki::sok Mermaid diagram tone. Diagrams were always drawn with Mermaid's "dark" theme on the dark
// preview, and some of them are unreadable that way (a mindmap's root and first branch come out
// near-black with black text). The tone is a setting (Settings > General, general.mermaidTone) and a
// one-click flip on every diagram: dark, or one of three light tones drawn on a white card.
//
// Nothing here costs anything until a note has a diagram: app.js calls it while rendering one.
(function (global) {
  'use strict';

  // 'auto' (the default) follows the look of the window: the dark tone on ink, the light tone on paper. The other four are
  // fixed, whatever the look is.
  const TONES = ['auto', 'dark', 'light', 'neutral', 'forest'];
  const DEFAULT_TONE = 'auto';

  // Mermaid theme behind each tone.
  const THEME = { dark: 'dark', light: 'default', neutral: 'neutral', forest: 'forest' };

  const FLOW_DIRECTIONS = ['auto', 'TD', 'LR'];
  const TEXT_STYLES = ['default', 'large', 'bold', 'mono', 'accent'];
  const BG_STYLES = ['auto', 'light', 'gray', 'dark', 'grid', 'transparent'];

  const _platform = (global && global.SykiPlatform) || (typeof require === 'function' && typeof module !== 'undefined' && module.exports ? require('./platform.js') : null);

  function normalizeFlowDirection(value) {
    return _platform && typeof _platform.normalizeFlowDirection === 'function' ? _platform.normalizeFlowDirection(value) : 'auto';
  }

  function detectFlowDirection(src) {
    return _platform && typeof _platform.detectFlowDirection === 'function' ? _platform.detectFlowDirection(src) : null;
  }

  function applyFlowDirection(src, direction) {
    const dir = normalizeFlowDirection(direction);
    if (dir === 'auto') return String(src || '');
    const text = String(src || '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    let inFm = false;
    for (let i = 0; i < lines.length; i++) {
      const tr = lines[i].trim();
      if (!tr) continue;
      if (i === 0 && tr === '---') { inFm = true; continue; }
      if (inFm) { if (tr === '---') inFm = false; continue; }
      if (tr.startsWith('%%')) continue;
      if (/^(flowchart|graph)(?:\s+(?:TB|TD|BT|RL|LR))?\b/i.test(tr)) {
        lines[i] = lines[i].replace(
          /^([ \t]*)(flowchart|graph)(?:[ \t]+(?:TB|TD|BT|RL|LR))?/i,
          '$1$2 ' + dir
        );
        return lines.join('\n');
      }
      break;
    }
    return text;
  }

  function normalizeTextStyle(value) {
    return TEXT_STYLES.indexOf(value) >= 0 ? value : 'default';
  }

  function normalizeBgStyle(value) {
    return BG_STYLES.indexOf(value) >= 0 ? value : 'auto';
  }

  function normalizeTone(value) {
    return TONES.indexOf(value) >= 0 ? value : DEFAULT_TONE;
  }

  // The tone that is drawn: 'auto' resolved with the look ('ink' | 'paper'; anything else counts as ink).
  function resolveTone(value, look) {
    const t = normalizeTone(value);
    if (t !== 'auto') return t;
    return look === 'paper' ? 'light' : 'dark';
  }

  // The tone to save when the Settings dialog is saved. Every config saved before 'auto' existed holds 'dark' (it was the default that
  // a save wrote), so a saved 'dark' cannot be told from a choice. When the look goes from ink to paper in the same save and the tone
  // select was left as it was ('dark'), the tone becomes 'auto' (a light diagram on paper); a person who wants dark diagrams on paper
  // picks Dark after that. Anything else is what the select says.
  function toneToSave(selected, previous, previousLook, newLook) {
    const chosen = normalizeTone(selected);
    if (chosen === 'dark' && previous === 'dark' && previousLook === 'ink' && newLook === 'paper') return 'auto';
    return chosen;
  }

  // What mermaid.initialize() gets. The dark tone is the configuration the app has always used; its three colours are the
  // card's tokens (css/tokens.css: --bg-mermaid-dark, --mermaid-primary, --text-mermaid-dark), read by the caller from the page,
  // because Mermaid parses colours itself (it derives lighter and darker shades) and cannot take var(). Without `palette`
  // (a caller that has no page) the dark tone leaves them to Mermaid's own dark theme.
  function resolveSurfaceSelection(tone, bgStyle) {
    const bg = normalizeBgStyle(bgStyle);
    if (bg !== 'auto') return bg;
    const t = normalizeTone(tone);
    if (t === 'dark' || t === 'light') return t;
    if (t === 'neutral') return 'gray';
    return 'auto';
  }

  function surfaceToTone(surface, currentTone) {
    const bg = normalizeBgStyle(surface);
    if (bg === 'auto') return 'auto';
    if (bg === 'light') return 'light';
    if (bg === 'gray') return 'neutral';
    if (bg === 'dark') return 'dark';
    const cur = normalizeTone(currentTone);
    if (bg === 'grid') return cur === 'dark' ? 'light' : cur;
    return cur;
  }

  function toneToBgStyle(tone) {
    const t = normalizeTone(tone);
    if (t === 'light') return 'light';
    if (t === 'dark') return 'dark';
    if (t === 'neutral') return 'gray';
    return 'auto';
  }

  function resolveToneForSettingsSelect(tone, bgStyle) {
    const bg = normalizeBgStyle(bgStyle);
    if (bg === 'light') return 'light';
    if (bg === 'dark') return 'dark';
    if (bg === 'gray') return 'neutral';
    const t = normalizeTone(tone);
    if (bg === 'grid') return t === 'dark' ? 'light' : t;
    return t;
  }

  function resolveEffectiveTone(tone, look, styleOpts) {
    const base = resolveTone(tone, look);
    const bg = styleOpts ? normalizeBgStyle(styleOpts.bgStyle) : 'auto';
    if (bg === 'dark') return 'dark';
    if (bg === 'gray') return 'neutral';
    if (bg === 'light' || bg === 'grid') return base === 'dark' ? 'light' : base;
    if (bg === 'transparent') return look === 'paper' ? (base === 'forest' ? 'forest' : 'light') : 'dark';
    return base;
  }

  function mermaidConfig(tone, palette, look, styleOpts) {
    const t = resolveEffectiveTone(tone, look, styleOpts);
    const bg = styleOpts ? normalizeBgStyle(styleOpts.bgStyle) : 'auto';
    const cfg = { startOnLoad: false, securityLevel: 'strict', theme: THEME[t] };
    const textStyle = styleOpts ? normalizeTextStyle(styleOpts.textStyle) : 'default';
    if (t === 'dark') {
      cfg.themeVariables = { darkMode: true };
      if (palette && palette.background) cfg.themeVariables.background = palette.background;
      if (palette && palette.primary) cfg.themeVariables.primaryColor = palette.primary;
      if (palette && palette.text) cfg.themeVariables.textColor = palette.text;
    } else if (bg === 'gray') {
      cfg.themeVariables = {
        background: '#e5e7eb',
        textColor: '#111827',
        primaryTextColor: '#111827',
        secondaryTextColor: '#111827',
        tertiaryTextColor: '#111827',
        nodeTextColor: '#111827',
        lineColor: '#334155'
      };
    }
    if (textStyle !== 'default') {
      if (!cfg.themeVariables) cfg.themeVariables = {};
      if (textStyle === 'large') {
        cfg.themeVariables.fontSize = '18px';
      } else if (textStyle === 'bold') {
        cfg.themeVariables.fontSize = '16px';
        cfg.themeVariables.textColor = t === 'dark' ? '#ffffff' : '#111827';
        cfg.themeVariables.primaryTextColor = t === 'dark' ? '#ffffff' : '#111827';
      } else if (textStyle === 'mono') {
        cfg.themeVariables.fontFamily = '"Cascadia Code", "Consolas", "SF Mono", "Menlo", monospace';
      } else if (textStyle === 'accent') {
        cfg.themeVariables.textColor = t === 'dark' ? '#93c5fd' : '#1d4ed8';
        cfg.themeVariables.primaryTextColor = t === 'dark' ? '#e0f2fe' : '#1e3a8a';
        cfg.themeVariables.lineColor = t === 'dark' ? '#60a5fa' : '#2563eb';
      }
    }
    return cfg;
  }

  // CSS classes for the card a diagram sits in (style.css: .mermaid-card / .tone-*).
  function cardClasses(tone, look, styleOpts) {
    const classes = ['mermaid-card', 'tone-' + resolveEffectiveTone(tone, look, styleOpts)];
    if (styleOpts) {
      const bg = normalizeBgStyle(styleOpts.bgStyle);
      if (bg !== 'auto') classes.push('mermaid-bg-' + bg);
      const ts = normalizeTextStyle(styleOpts.textStyle);
      if (ts !== 'default') classes.push('mermaid-text-' + ts);
    }
    return classes;
  }

  const STYLE_ICON =
    '<svg class="mermaid-header-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<line x1="4" y1="7" x2="20" y2="7"/><circle cx="9" cy="7" r="2" fill="currentColor"/>' +
    '<line x1="4" y1="12" x2="20" y2="12"/><circle cx="15" cy="12" r="2" fill="currentColor"/>' +
    '<line x1="4" y1="17" x2="20" y2="17"/><circle cx="10" cy="17" r="2" fill="currentColor"/>' +
    '</svg>';

  const COPY_ICON =
    '<svg class="mermaid-header-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>' +
    '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>' +
    '</svg>';

  const SAVE_ICON =
    '<svg class="mermaid-header-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<polyline points="7 10 12 15 17 10"/>' +
    '<line x1="12" y1="15" x2="12" y2="3"/>' +
    '</svg>';

  const EDIT_ICON =
    '<svg class="mermaid-header-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 20h9"/>' +
    '<path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/>' +
    '</svg>';

  let activePopoverClose = null;
  let popoverSeq = 0;
  let captionSeq = 0;
  const popoverControllers = new WeakMap();

  function closeActivePopover(returnFocus) {
    if (typeof activePopoverClose === 'function') {
      const fn = activePopoverClose;
      activePopoverClose = null;
      fn(Boolean(returnFocus));
    }
  }

  function buildHeaderButton(doc, className, iconSvg, label, title, onClick) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'mermaid-header-btn ' + className;
    if (title) btn.title = title;
    const visibleLabel = String(label == null ? '' : label).trim();
    if (!visibleLabel && title) {
      btn.setAttribute('aria-label', title);
    }
    btn.innerHTML = iconSvg;
    const textSpan = doc.createElement('span');
    textSpan.className = 'mermaid-header-btn-label';
    textSpan.textContent = label;
    btn.appendChild(textSpan);
    if (typeof onClick === 'function') {
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        onClick(e, btn);
      });
    }
    return btn;
  }

  function clampPopoverToBounds(popover, container, doc) {
    if (!popover || !popover.style || typeof popover.getBoundingClientRect !== 'function') return;
    popover.style.right = '0px';
    popover.style.left = 'auto';
    popover.style.top = 'calc(100% + 6px)';
    popover.style.bottom = 'auto';
    popover.style.maxHeight = '';
    const boundsEl = (container && typeof container.closest === 'function' &&
      container.closest('#preview-pane, #secondary-preview-pane, .agent-mermaid-body')) ||
      (doc && doc.documentElement);
    if (!boundsEl || typeof boundsEl.getBoundingClientRect !== 'function') return;
    const pad = 8;
    const popRect = popover.getBoundingClientRect();
    const boundsRect = boundsEl.getBoundingClientRect();
    if (!popRect.width || !boundsRect.width) return;
    if (popRect.left < boundsRect.left + pad) {
      const shiftRight = (boundsRect.left + pad) - popRect.left;
      popover.style.right = (-shiftRight) + 'px';
    } else if (popRect.right > boundsRect.right - pad) {
      const shiftLeft = popRect.right - (boundsRect.right - pad);
      popover.style.right = shiftLeft + 'px';
    }
    const anchorEl = popover.parentElement || container;
    if (anchorEl && typeof anchorEl.getBoundingClientRect === 'function') {
      const win = (doc && doc.defaultView) || global;
      const vh = win && typeof win.innerHeight === 'number' && win.innerHeight > 0 ? win.innerHeight : boundsRect.bottom;
      const topBound = Math.max(0, boundsRect.top || 0);
      const bottomBound = Math.min(vh, boundsRect.bottom || vh);
      const anchorRect = anchorEl.getBoundingClientRect();
      const spaceBelow = bottomBound - anchorRect.bottom - pad - 6;
      const spaceAbove = anchorRect.top - topBound - pad - 6;
      if (popRect.height > spaceBelow && spaceAbove > spaceBelow) {
        popover.style.top = 'auto';
        popover.style.bottom = 'calc(100% + 6px)';
        if (spaceAbove > 0 && popRect.height > spaceAbove) {
          popover.style.maxHeight = Math.max(120, Math.floor(spaceAbove)) + 'px';
        }
      } else if (spaceBelow > 0 && popRect.height > spaceBelow) {
        popover.style.maxHeight = Math.max(120, Math.floor(spaceBelow)) + 'px';
      }
    }
  }

  function buildPillGroup(doc, groupId, groupLabel, options, activeValue, onSelect, closeFn) {
    const section = doc.createElement('div');
    section.className = 'mermaid-style-group';
    section.setAttribute('role', 'group');
    section.setAttribute('aria-labelledby', groupId);

    const heading = doc.createElement('div');
    heading.className = 'mermaid-style-group-label';
    heading.id = groupId;
    heading.textContent = groupLabel;
    section.appendChild(heading);

    const pillsWrap = doc.createElement('div');
    pillsWrap.className = 'mermaid-style-pills';
    const buttons = [];

    options.forEach(function (opt) {
      const pill = doc.createElement('button');
      pill.type = 'button';
      const isSelected = opt.value === activeValue;
      pill.className = 'mermaid-style-pill' + (isSelected ? ' is-active' : '');
      pill.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      pill.setAttribute('data-style-value', opt.value);
      pill.textContent = opt.label;
      pill.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        closeFn(true);
        if (typeof onSelect === 'function') onSelect(opt.value);
      });
      pillsWrap.appendChild(pill);
      buttons.push(pill);
    });

    section.appendChild(pillsWrap);
    return { section: section, buttons: buttons };
  }

  // Turns the <pre> that held the diagram source into the diagram's card with a dedicated header bar
  // in normal document flow and an anchored Style popover.
  function decorate(container, tone, title, onFlip, look, extraActions) {
    if (!container) return;
    container.classList.remove(
      'tone-dark', 'tone-light', 'tone-neutral', 'tone-forest',
      'mermaid-bg-light', 'mermaid-bg-gray', 'mermaid-bg-dark', 'mermaid-bg-grid', 'mermaid-bg-transparent',
      'mermaid-text-large', 'mermaid-text-bold', 'mermaid-text-mono', 'mermaid-text-accent'
    );
    const opts = extraActions || {};
    const styleOpts = extraActions ? { textStyle: opts.textStyle, bgStyle: opts.bgStyle } : null;
    cardClasses(tone, look, styleOpts).forEach(function (c) { container.classList.add(c); });
    if (typeof container.removeAttribute === 'function') {
      container.removeAttribute('tabindex');
      container.removeAttribute('role');
      container.removeAttribute('aria-label');
    }
    const doc = container.ownerDocument;

    const prevController = popoverControllers.get(container);
    if (prevController && typeof prevController.destroy === 'function') {
      prevController.destroy();
    }
    popoverControllers.delete(container);

    let captionId = '';
    if (typeof container.querySelector === 'function') {
      const oldHeader = container.querySelector('.mermaid-card-header');
      if (oldHeader) {
        if (typeof oldHeader.querySelector === 'function') {
          const oldCaption = oldHeader.querySelector('.mermaid-card-caption');
          if (oldCaption && oldCaption.id) captionId = oldCaption.id;
        }
        if (typeof oldHeader.remove === 'function') oldHeader.remove();
      }
      const oldActions = container.querySelector('.mermaid-card-actions');
      if (oldActions && typeof oldActions.remove === 'function') oldActions.remove();
    }
    if (!captionId) captionId = 'mermaid-card-caption-' + (++captionSeq);

    let bodyEl = typeof container.querySelector === 'function' ? container.querySelector('.mermaid-card-body') : null;
    if (!bodyEl) {
      bodyEl = doc.createElement('div');
      bodyEl.className = 'mermaid-card-body';
      if ('firstChild' in container) {
        while (container.firstChild) {
          bodyEl.appendChild(container.firstChild);
        }
      }
      container.appendChild(bodyEl);
    }
    if (typeof bodyEl.setAttribute === 'function') {
      bodyEl.setAttribute('tabindex', '0');
      bodyEl.setAttribute('role', 'region');
      bodyEl.setAttribute('aria-labelledby', captionId);
    }
    if (typeof bodyEl.removeAttribute === 'function') {
      bodyEl.removeAttribute('aria-label');
    }

    const svgEl = typeof bodyEl.querySelector === 'function' ? bodyEl.querySelector('svg') : null;
    if (svgEl) {
      const currentRole = typeof svgEl.getAttribute === 'function' ? String(svgEl.getAttribute('role') || '').trim() : '';
      if (!currentRole && typeof svgEl.setAttribute === 'function') {
        svgEl.setAttribute('role', 'img');
      }
      const titleEl = typeof svgEl.querySelector === 'function' ? svgEl.querySelector('title') : null;
      const hasTitle = Boolean(titleEl && String(titleEl.textContent || '').trim().length > 0);
      const currentLabelledBy = typeof svgEl.getAttribute === 'function' ? String(svgEl.getAttribute('aria-labelledby') || '').trim() : '';
      const currentLabel = typeof svgEl.getAttribute === 'function' ? String(svgEl.getAttribute('aria-label') || '').trim() : '';
      const isFallbackLabel = typeof svgEl.getAttribute === 'function' && svgEl.getAttribute('data-syki-fallback-label') === '1';
      if (!hasTitle && !currentLabelledBy && (!currentLabel || isFallbackLabel)) {
        if (typeof svgEl.setAttribute === 'function') {
          svgEl.setAttribute('aria-label', opts.diagramLabel || 'Mermaid diagram');
          svgEl.setAttribute('data-syki-fallback-label', '1');
        }
      }
    }

    const header = doc.createElement('div');
    header.className = 'mermaid-card-header';

    const caption = doc.createElement('span');
    caption.className = 'mermaid-card-caption';
    caption.id = captionId;
    if (typeof caption.setAttribute === 'function') caption.setAttribute('id', captionId);
    caption.textContent = opts.caption || 'Mermaid';
    header.appendChild(caption);

    const actionsRow = doc.createElement('div');
    actionsRow.className = 'mermaid-card-header-actions';

    const hasPopoverControls = Boolean(
      opts.onSelectSurface || opts.onSelectTextStyle || opts.onSelectFlowDirection || typeof onFlip === 'function'
    );

    if (hasPopoverControls) {
      const anchor = doc.createElement('div');
      anchor.className = 'mermaid-style-anchor';

      const popId = 'mermaid-style-popover-' + (++popoverSeq);
      const popover = doc.createElement('div');
      popover.className = 'mermaid-style-popover hidden';
      if (popover.classList && typeof popover.classList.add === 'function') {
        popover.classList.add('hidden');
      }
      popover.id = popId;
      popover.setAttribute('role', 'dialog');
      popover.setAttribute('aria-label', opts.styleTitle || title || 'Diagram style options');
      popover.hidden = true;

      const groupRows = [];
      let styleBtn = null;
      let popoverController = null;

      const closePopover = function (returnFocus) {
        if (popoverController && typeof popoverController.close === 'function') {
          popoverController.close({ focus: Boolean(returnFocus) });
        }
      };

      const findInitialFocus = function () {
        const firstRow = groupRows[0] || [];
        return firstRow.find(function (b) {
          return b.getAttribute && b.getAttribute('aria-pressed') === 'true';
        }) || firstRow[0] || null;
      };

      const handleArrowNav = function (e) {
        const target = e.target;
        let rowIdx = -1;
        let colIdx = -1;
        for (let r = 0; r < groupRows.length; r++) {
          const idx = groupRows[r].indexOf(target);
          if (idx >= 0) { rowIdx = r; colIdx = idx; break; }
        }
        if (rowIdx < 0) return;
        const row = groupRows[rowIdx];
        let nextBtn = null;
        if (e.key === 'ArrowRight') {
          nextBtn = row[(colIdx + 1) % row.length];
        } else if (e.key === 'ArrowLeft') {
          nextBtn = row[(colIdx - 1 + row.length) % row.length];
        } else if (e.key === 'Home') {
          nextBtn = row[0];
        } else if (e.key === 'End') {
          nextBtn = row[row.length - 1];
        } else if (e.key === 'ArrowDown' && groupRows.length > 1) {
          const nextRow = groupRows[(rowIdx + 1) % groupRows.length];
          nextBtn = nextRow.find(function (b) { return b.getAttribute && b.getAttribute('aria-pressed') === 'true'; }) || nextRow[0];
        } else if (e.key === 'ArrowUp' && groupRows.length > 1) {
          const prevRow = groupRows[(rowIdx - 1 + groupRows.length) % groupRows.length];
          nextBtn = prevRow.find(function (b) { return b.getAttribute && b.getAttribute('aria-pressed') === 'true'; }) || prevRow[0];
        }
        if (nextBtn && typeof nextBtn.focus === 'function') {
          e.preventDefault();
          nextBtn.focus();
        }
      };

      const surfaceLabels = opts.surfaceLabels || {};
      const activeSurface = opts.surface || resolveSurfaceSelection(tone, opts.bgStyle);
      const surfaceHandler = opts.onSelectSurface || (typeof onFlip === 'function' ? function () { onFlip(); } : null);
      if (surfaceHandler) {
        const gSurface = buildPillGroup(
          doc,
          popId + '-surface',
          opts.surfaceLabel || 'Surface',
          [
            { value: 'auto', label: surfaceLabels.auto || 'Auto' },
            { value: 'light', label: surfaceLabels.light || 'Light' },
            { value: 'gray', label: surfaceLabels.gray || 'Gray' },
            { value: 'dark', label: surfaceLabels.dark || 'Dark' },
            { value: 'grid', label: surfaceLabels.grid || 'Grid' },
            { value: 'transparent', label: surfaceLabels.transparent || 'Transparent' }
          ],
          activeSurface,
          surfaceHandler,
          closePopover
        );
        popover.appendChild(gSurface.section);
        groupRows.push(gSurface.buttons);
      }

      if (opts.onSelectTextStyle) {
        const textLabels = opts.textLabels || {};
        const activeText = normalizeTextStyle(opts.textStyle);
        const gText = buildPillGroup(
          doc,
          popId + '-text',
          opts.textLabel || 'Text',
          [
            { value: 'default', label: textLabels.default || 'Default' },
            { value: 'large', label: textLabels.large || 'Large' },
            { value: 'bold', label: textLabels.bold || 'High contrast' },
            { value: 'mono', label: textLabels.mono || 'Monospace' },
            { value: 'accent', label: textLabels.accent || 'Accent color' }
          ],
          activeText,
          opts.onSelectTextStyle,
          closePopover
        );
        popover.appendChild(gText.section);
        groupRows.push(gText.buttons);
      }

      if (opts.isFlowchart && opts.onSelectFlowDirection) {
        const flowLabels = opts.flowLabels || {};
        const activeFlow = normalizeFlowDirection(opts.flowDirection);
        const gFlow = buildPillGroup(
          doc,
          popId + '-flow',
          opts.flowLabel || 'Flow',
          [
            { value: 'auto', label: flowLabels.auto || 'Auto' },
            { value: 'TD', label: flowLabels.TD || 'Vertical (TD)' },
            { value: 'LR', label: flowLabels.LR || 'Horizontal (LR)' }
          ],
          activeFlow,
          opts.onSelectFlowDirection,
          closePopover
        );
        popover.appendChild(gFlow.section);
        groupRows.push(gFlow.buttons);
      }

      const note = doc.createElement('div');
      note.className = 'mermaid-style-note';
      note.textContent = opts.scopeNote || 'Applies to all preview diagrams';
      popover.appendChild(note);

      const useSharedPopover = Boolean(global.A11y && typeof global.A11y.bindPopover === 'function');
      const styleLabel = opts.styleLabel !== undefined ? opts.styleLabel : 'Style';
      const styleTitle = opts.styleTitle || title || 'Diagram style options';

      if (useSharedPopover) {
        styleBtn = buildHeaderButton(
          doc,
          'mermaid-style-btn',
          STYLE_ICON,
          styleLabel,
          styleTitle,
          null
        );
        styleBtn.setAttribute('aria-haspopup', 'dialog');
        styleBtn.setAttribute('aria-expanded', 'false');
        styleBtn.setAttribute('aria-controls', popId);

        const onArrowKey = function (e) {
          if (!e || !e.key) return;
          handleArrowNav(e);
        };
        popover.addEventListener('keydown', onArrowKey);

        const sharedCtrl = global.A11y.bindPopover({
          trigger: styleBtn,
          popover: popover,
          doc: doc,
          win: (doc && doc.defaultView) || global,
          initialFocus: findInitialFocus,
          position: function () {
            clampPopoverToBounds(popover, container, doc);
          },
          onOpen: function () {
            closeActivePopover(false);
            popover.hidden = false;
            if (styleBtn && styleBtn.classList) styleBtn.classList.add('is-open');
            activePopoverClose = closePopover;
          },
          onClose: function () {
            popover.hidden = true;
            if (styleBtn && styleBtn.classList) styleBtn.classList.remove('is-open');
            if (activePopoverClose === closePopover) activePopoverClose = null;
          }
        });

        popoverController = {
          close: function (closeOpts) {
            if (sharedCtrl && typeof sharedCtrl.close === 'function') {
              sharedCtrl.close(closeOpts);
            }
          },
          destroy: function () {
            if (sharedCtrl && typeof sharedCtrl.destroy === 'function') {
              sharedCtrl.destroy();
            }
            if (typeof popover.removeEventListener === 'function') {
              popover.removeEventListener('keydown', onArrowKey);
            }
            if (activePopoverClose === closePopover) activePopoverClose = null;
          }
        };
      } else {
        let isOpen = false;
        let docKeyHandler = null;
        let docPressHandler = null;

        const detachDocListeners = function () {
          if (doc && typeof doc.removeEventListener === 'function') {
            if (docKeyHandler) doc.removeEventListener('keydown', docKeyHandler, true);
            if (docPressHandler) {
              doc.removeEventListener('pointerdown', docPressHandler, true);
              doc.removeEventListener('mousedown', docPressHandler, true);
            }
          }
          docKeyHandler = null;
          docPressHandler = null;
        };

        const closeFallback = function (closeOpts) {
          if (!isOpen) return;
          isOpen = false;
          popover.hidden = true;
          if (popover.classList && typeof popover.classList.add === 'function') {
            popover.classList.add('hidden');
          }
          if (styleBtn) {
            styleBtn.setAttribute('aria-expanded', 'false');
            if (styleBtn.classList) styleBtn.classList.remove('is-open');
          }
          detachDocListeners();
          if (activePopoverClose === closePopover) activePopoverClose = null;
          if (closeOpts && closeOpts.focus && styleBtn && typeof styleBtn.focus === 'function') {
            styleBtn.focus();
          }
        };

        const openFallback = function () {
          closeActivePopover(false);
          isOpen = true;
          popover.hidden = false;
          if (popover.classList && typeof popover.classList.remove === 'function') {
            popover.classList.remove('hidden');
          }
          if (styleBtn) {
            styleBtn.setAttribute('aria-expanded', 'true');
            if (styleBtn.classList) styleBtn.classList.add('is-open');
          }
          clampPopoverToBounds(popover, container, doc);
          activePopoverClose = closePopover;

          if (doc && typeof doc.addEventListener === 'function') {
            docKeyHandler = function (e) {
              if (e && e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeFallback({ focus: true });
              }
            };
            docPressHandler = function (e) {
              const target = e && e.target;
              if (popover.isConnected === false) {
                closeFallback({ focus: false });
                return;
              }
              const inPop = typeof popover.contains === 'function' && target ? popover.contains(target) : false;
              const inBtn = styleBtn && typeof styleBtn.contains === 'function' && target ? styleBtn.contains(target) : (target === styleBtn);
              if (!inPop && !inBtn) {
                closeFallback({ focus: false });
              }
            };
            doc.addEventListener('keydown', docKeyHandler, true);
            doc.addEventListener('pointerdown', docPressHandler, true);
            doc.addEventListener('mousedown', docPressHandler, true);
          }

          const focusTarget = findInitialFocus();
          if (focusTarget && typeof focusTarget.focus === 'function') {
            focusTarget.focus();
          }
        };

        const onFallbackPopKey = function (e) {
          if (!e || !e.key) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeFallback({ focus: true });
            return;
          }
          if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) {
            const allPills = [];
            for (let r = 0; r < groupRows.length; r++) {
              for (let c = 0; c < groupRows[r].length; c++) {
                if (!groupRows[r][c].disabled) allPills.push(groupRows[r][c]);
              }
            }
            if (allPills.length > 0) {
              const active = (doc && doc.activeElement) || e.target;
              const idx = allPills.indexOf(active);
              let nextIdx = null;
              if (idx < 0) nextIdx = e.shiftKey ? allPills.length - 1 : 0;
              else if (e.shiftKey && idx === 0) nextIdx = allPills.length - 1;
              else if (!e.shiftKey && idx === allPills.length - 1) nextIdx = 0;
              if (nextIdx !== null && allPills[nextIdx] && typeof allPills[nextIdx].focus === 'function') {
                e.preventDefault();
                allPills[nextIdx].focus();
              }
            }
            return;
          }
          handleArrowNav(e);
        };

        const onFallbackFocusOut = function (e) {
          const to = e && e.relatedTarget;
          if (!isOpen || !to) return;
          const inPop = typeof popover.contains === 'function' ? popover.contains(to) : false;
          const inBtn = styleBtn && typeof styleBtn.contains === 'function' ? styleBtn.contains(to) : (to === styleBtn);
          if (!inPop && !inBtn) {
            closeFallback({ focus: false });
          }
        };

        popover.addEventListener('keydown', onFallbackPopKey);
        popover.addEventListener('focusout', onFallbackFocusOut);

        styleBtn = buildHeaderButton(
          doc,
          'mermaid-style-btn',
          STYLE_ICON,
          styleLabel,
          styleTitle,
          function () {
            if (isOpen) {
              closeFallback({ focus: true });
            } else {
              openFallback();
            }
          }
        );
        styleBtn.setAttribute('aria-haspopup', 'dialog');
        styleBtn.setAttribute('aria-expanded', 'false');
        styleBtn.setAttribute('aria-controls', popId);

        popoverController = {
          close: closeFallback,
          destroy: function () {
            closeFallback({ focus: false });
            if (typeof popover.removeEventListener === 'function') {
              popover.removeEventListener('keydown', onFallbackPopKey);
              popover.removeEventListener('focusout', onFallbackFocusOut);
            }
          }
        };
      }

      popoverControllers.set(container, popoverController);
      anchor.appendChild(styleBtn);
      anchor.appendChild(popover);
      actionsRow.appendChild(anchor);
    }

    if (opts.onEdit) {
      actionsRow.appendChild(
        buildHeaderButton(
          doc,
          'mermaid-edit-btn',
          EDIT_ICON,
          opts.editLabel || 'Edit',
          opts.editTitle || 'Edit this diagram with a natural-language instruction',
          function () { opts.onEdit(); }
        )
      );
    }

    if (opts.onCopy) {
      actionsRow.appendChild(
        buildHeaderButton(
          doc,
          'mermaid-copy-btn',
          COPY_ICON,
          opts.copyLabel || 'Copy PNG',
          opts.copyTitle || 'Copy diagram as PNG image to clipboard',
          function () { opts.onCopy(); }
        )
      );
    }

    if (opts.onSave) {
      actionsRow.appendChild(
        buildHeaderButton(
          doc,
          'mermaid-save-btn',
          SAVE_ICON,
          opts.saveLabel || 'Save PNG',
          opts.saveTitle || 'Save diagram as PNG file',
          function () { opts.onSave(); }
        )
      );
    }

    header.appendChild(actionsRow);
    if (typeof container.insertBefore === 'function' && bodyEl.parentNode === container) {
      container.insertBefore(header, bodyEl);
    } else if (typeof container.insertBefore === 'function' && container.firstChild) {
      container.insertBefore(header, container.firstChild);
    } else {
      container.appendChild(header);
    }
  }

  function cleanMindmapLabel(raw) {
    return String(raw || '')
      .replace(/<br\s*\/?>/gi, ' / ')
      .replace(/"/g, '')
      .replace(/\(/g, '（')
      .replace(/\)/g, '）')
      .replace(/\[/g, '［')
      .replace(/\]/g, '］')
      .replace(/\{/g, '｛')
      .replace(/\}/g, '｝')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function sanitizeMindmapSource(src) {
    const rawLines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    let headerIdx = -1;
    for (let i = 0; i < rawLines.length; i++) {
      const tr = rawLines[i].trim();
      if (!tr || tr.startsWith('%%')) continue;
      if (/^mindmap\b/i.test(tr)) headerIdx = i;
      break;
    }
    if (headerIdx < 0) return src;

    const out = rawLines.slice(0, headerIdx + 1);
    const body = [];
    for (let i = headerIdx + 1; i < rawLines.length; i++) {
      const expanded = rawLines[i].replace(/\t/g, '  ').replace(/^([ \u3000]+)/, (m) => m.replace(/\u3000/g, '  '));
      const trimmed = expanded.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('%%')) {
        body.push({ indent: expanded.length - expanded.trimStart().length, text: trimmed, isDirective: true });
        continue;
      }
      const indent = expanded.length - expanded.trimStart().length;
      if (/^::icon\(/.test(trimmed) || /^:::/.test(trimmed)) {
        body.push({ indent: indent, text: trimmed, isDirective: true });
        continue;
      }
      // Normalize flowchart-style `id["Label"]`, `id("Label")`, `id(("Label"))`, `id{"Label"}`, `id(["Label"])`
      // as well as unquoted shape labels containing `<br/>` or nested brackets.
      let normalized = trimmed;
      let m;
      if ((m = /^([A-Za-z0-9_-]+)\s*\(\(\s*"?([\s\S]*?)"?\s*\)\)$/.exec(trimmed))) {
        normalized = m[1] + '((' + cleanMindmapLabel(m[2]) + '))';
      } else if ((m = /^([A-Za-z0-9_-]+)\s*\(\[\s*"?([\s\S]*?)"?\s*\]\)$/.exec(trimmed))) {
        normalized = m[1] + '(' + cleanMindmapLabel(m[2]) + ')';
      } else if ((m = /^([A-Za-z0-9_-]+)\s*\[\s*"([\s\S]*?)"\s*\]$/.exec(trimmed))) {
        const label = cleanMindmapLabel(m[2]);
        normalized = m[1] === 'root' ? 'root((' + label + '))' : m[1] + '[' + label + ']';
      } else if ((m = /^([A-Za-z0-9_-]+)\s*\(\s*"([\s\S]*?)"\s*\)$/.exec(trimmed))) {
        normalized = m[1] + '(' + cleanMindmapLabel(m[2]) + ')';
      } else if ((m = /^([A-Za-z0-9_-]+)\s*\{\{\s*"?([\s\S]*?)"?\s*\}\}$/.exec(trimmed))) {
        normalized = m[1] + '{{' + cleanMindmapLabel(m[2]) + '}}';
      } else if ((m = /^([A-Za-z0-9_-]+)\s*\{\s*"?([\s\S]*?)"?\s*\}$/.exec(trimmed))) {
        normalized = m[1] + '[' + cleanMindmapLabel(m[2]) + ']';
      } else if ((m = /^([A-Za-z0-9_-]+)\s*\[([^\[\]]*)\]$/.exec(trimmed))) {
        normalized = m[1] + '[' + cleanMindmapLabel(m[2]) + ']';
      } else if ((m = /^([A-Za-z0-9_-]+)\s*\(([^()]*)\)$/.exec(trimmed))) {
        normalized = m[1] + '(' + cleanMindmapLabel(m[2]) + ')';
      } else {
        normalized = cleanMindmapLabel(trimmed);
      }
      body.push({ indent: indent, text: normalized, isDirective: false });
    }

    // Ensure exactly one root node (Mermaid mindmap throws "There can be only one root" otherwise).
    let minIndent = Infinity;
    for (let i = 0; i < body.length; i++) {
      if (!body[i].isDirective && body[i].indent < minIndent) {
        minIndent = body[i].indent;
      }
    }
    let rootCount = 0;
    for (let i = 0; i < body.length; i++) {
      if (!body[i].isDirective && body[i].indent === minIndent) {
        rootCount++;
      }
    }
    if (rootCount > 1) {
      out.push('  root((Mindmap))');
      for (let i = 0; i < body.length; i++) {
        const shifted = Math.max(0, body[i].indent - minIndent) + 4;
        out.push(' '.repeat(shifted) + body[i].text);
      }
    } else {
      const baseShift = minIndent === 0 ? 2 : 0;
      for (let i = 0; i < body.length; i++) {
        const pad = body[i].indent + baseShift;
        out.push(' '.repeat(pad) + body[i].text);
      }
    }
    return out.join('\n');
  }

  function sanitizeSequenceSource(src) {
    const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    const active = Object.create(null);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      let m;
      if ((m = /^activate\s+([^\s]+)\s*$/i.exec(trimmed))) {
        const p = m[1];
        active[p] = (active[p] || 0) + 1;
        out.push(line);
        continue;
      }
      if ((m = /^deactivate\s+([^\s]+)\s*$/i.exec(trimmed))) {
        const p = m[1];
        if ((active[p] || 0) > 0) {
          active[p] -= 1;
          out.push(line);
        }
        continue;
      }
      // Track shorthand activation/deactivation arrows like A->>+B: msg or B-->>-A: msg
      if ((m = /(?:->>|-->>|->|-->|-x|--x|-\)|--\))([+-])([^:\s]+)\s*:/.exec(trimmed))) {
        const sign = m[1];
        const target = m[2];
        if (sign === '+') {
          active[target] = (active[target] || 0) + 1;
        } else if (sign === '-') {
          if ((active[target] || 0) > 0) {
            active[target] -= 1;
          } else {
            out.push(line.replace(/((?:->>|-->>|->|-->|-x|--x|-\)|--\)))-([^:\s]+\s*:)/, '$1$2'));
            continue;
          }
        }
      }
      out.push(line);
    }
    return out.join('\n');
  }

  function sanitizeSource(src) {
    let text = String(src || '').replace(/^\uFEFF/, '');
    // 0. Normalize smart/curly/fullwidth double quotes to ASCII ".
    text = text.replace(/[\u201C\u201D\uFF02]/g, '"');
    // 0.5. Mindmap has its own indentation-based grammar (no flowchart `id["..."]`, `<br/>`, or multiple roots).
    if (/^\s*(?:%%[^\n]*\n\s*)*mindmap\b/i.test(text)) {
      return sanitizeMindmapSource(text);
    }
    // 0.6. sequenceDiagram: drop redundant `deactivate` calls (common LLM bug across alt/else branches).
    if (/^\s*(?:%%[^\n]*\n\s*)*sequenceDiagram\b/i.test(text)) {
      return sanitizeSequenceSource(text);
    }
    // 1. Normalize hyphenated/spaced/capitalized `sub-graph` / `sub graph` at line starts.
    text = text.replace(/^([ \t]*)sub[- ]?graph([ \t]+)/gim, '$1subgraph$2');
    // 2. Normalize Unicode box-drawing / typographic arrows outside quoted strings and node label brackets.
    text = text.replace(
      /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[[^\]\r\n]*\]|\([^)\r\n]*\)|\{[^}\r\n]*\}|[\u2500\u2501\u2013\u2014\u2212]+>|[\u2550]+>|[\u2500\u2501\u2013\u2014\u2212]{2,}|[\u2550]{2,}|([ \t])\u2192([ \t])/g,
      function (tok, preSp, postSp) {
        if (preSp !== undefined && postSp !== undefined) return preSp + '-->' + postSp;
        var ch = tok[0];
        if (ch === '"' || ch === "'" || ch === '[' || ch === '(' || ch === '{') return tok;
        if (tok[tok.length - 1] === '>') {
          var dashLen = tok.length - 1;
          if (ch === '\u2550') return (dashLen === 1 ? '==' : '='.repeat(dashLen)) + '>';
          return (dashLen === 1 ? '--' : '-'.repeat(dashLen)) + '>';
        }
        if (ch === '\u2550') return '='.repeat(tok.length);
        return '-'.repeat(tok.length);
      }
    );
    // 3. Normalize subgraph headers (missing [] brackets, unquoted titles, smart quotes).
    var idx = 0;
    return text.replace(/^([ \t]*subgraph[ \t]+)(.+)$/gm, function (full, prefix, rest) {
      var title = rest.trim();
      if (!title) return full;
      if (/^[A-Za-z0-9_-]+\s*\["[\s\S]*"\]$/.test(title) || /^[A-Za-z0-9_-]+$/.test(title)) {
        return full;
      }
      var mIdQuoted = /^([A-Za-z0-9_-]+)\s+"([^"\r\n]*)"$/.exec(title);
      if (mIdQuoted) {
        return prefix + mIdQuoted[1] + '["' + mIdQuoted[2] + '"]';
      }
      var mIdBracket = /^([A-Za-z0-9_-]+)\[([^"\r\n][^\r\n]*)\]$/.exec(title);
      if (mIdBracket) {
        return prefix + mIdBracket[1] + '["' + mIdBracket[2].replace(/"/g, '\\"') + '"]';
      }
      var mQuotedOnly = /^"([^"\r\n]*)"$/.exec(title);
      if (mQuotedOnly) {
        idx += 1;
        return prefix + 'sg_' + idx + '["' + mQuotedOnly[1] + '"]';
      }
      idx += 1;
      return prefix + 'sg_' + idx + '["' + title.replace(/"/g, '\\"') + '"]';
    });
  }

  global.MermaidTone = {
    TONES: TONES,
    FLOW_DIRECTIONS: FLOW_DIRECTIONS,
    TEXT_STYLES: TEXT_STYLES,
    BG_STYLES: BG_STYLES,
    normalizeTone: normalizeTone,
    resolveTone: resolveTone,
    resolveSurfaceSelection: resolveSurfaceSelection,
    surfaceToTone: surfaceToTone,
    toneToBgStyle: toneToBgStyle,
    resolveToneForSettingsSelect: resolveToneForSettingsSelect,
    resolveEffectiveTone: resolveEffectiveTone,
    toneToSave: toneToSave,
    normalizeFlowDirection: normalizeFlowDirection,
    detectFlowDirection: detectFlowDirection,
    applyFlowDirection: applyFlowDirection,
    normalizeTextStyle: normalizeTextStyle,
    normalizeBgStyle: normalizeBgStyle,
    mermaidConfig: mermaidConfig,
    cardClasses: cardClasses,
    decorate: decorate,
    sanitizeSource: sanitizeSource
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = global.MermaidTone;
  }
})(typeof window !== 'undefined' ? window : globalThis);
