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
  const BG_STYLES = ['auto', 'light', 'dark', 'grid', 'transparent'];

  function normalizeFlowDirection(value) {
    const v = String(value || '').trim().toUpperCase();
    if (v === 'TD' || v === 'TB') return 'TD';
    if (v === 'LR') return 'LR';
    return 'auto';
  }

  function detectFlowDirection(src) {
    const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    let inFm = false;
    for (let i = 0; i < lines.length; i++) {
      const tr = lines[i].trim();
      if (!tr) continue;
      if (i === 0 && tr === '---') { inFm = true; continue; }
      if (inFm) { if (tr === '---') inFm = false; continue; }
      if (tr.startsWith('%%')) continue;
      const m = /^(?:flowchart|graph)\s+(TB|TD|BT|RL|LR)\b/i.exec(tr);
      if (m) {
        const d = m[1].toUpperCase();
        return (d === 'TB' || d === 'TD') ? 'TD' : d;
      }
      if (/^(?:flowchart|graph)\s*$/i.test(tr)) return 'TD';
      return null;
    }
    return null;
  }

  function isFlowchartSource(src) {
    return detectFlowDirection(src) !== null;
  }

  function flipFlowDirection(currentSetting, sourceDirection) {
    const norm = normalizeFlowDirection(currentSetting);
    const active = norm === 'auto' ? (sourceDirection || 'TD') : norm;
    return active === 'LR' ? 'TD' : 'LR';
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

  function cycleTextStyle(value) {
    const cur = normalizeTextStyle(value);
    return TEXT_STYLES[(TEXT_STYLES.indexOf(cur) + 1) % TEXT_STYLES.length];
  }

  function normalizeBgStyle(value) {
    return BG_STYLES.indexOf(value) >= 0 ? value : 'auto';
  }

  function cycleBgStyle(value) {
    const cur = normalizeBgStyle(value);
    return BG_STYLES[(BG_STYLES.indexOf(cur) + 1) % BG_STYLES.length];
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

  // The one-click switch: dark <-> light (of the tone that is drawn now). The other two tones are picked in Settings.
  function flipTone(value, look) {
    return resolveTone(value, look) === 'dark' ? 'light' : 'dark';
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
  function resolveEffectiveTone(tone, look, styleOpts) {
    const base = resolveTone(tone, look);
    const bg = styleOpts ? normalizeBgStyle(styleOpts.bgStyle) : 'auto';
    if (bg === 'dark') return 'dark';
    if (bg === 'light' || bg === 'grid') return base === 'dark' ? 'light' : base;
    return base;
  }

  function mermaidConfig(tone, palette, look, styleOpts) {
    const t = resolveEffectiveTone(tone, look, styleOpts);
    const cfg = { startOnLoad: false, securityLevel: 'strict', theme: THEME[t] };
    const textStyle = styleOpts ? normalizeTextStyle(styleOpts.textStyle) : 'default';
    if (t === 'dark') {
      cfg.themeVariables = { darkMode: true };
      if (palette && palette.background) cfg.themeVariables.background = palette.background;
      if (palette && palette.primary) cfg.themeVariables.primaryColor = palette.primary;
      if (palette && palette.text) cfg.themeVariables.textColor = palette.text;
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

  const TONE_ICON =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/></svg>';

  const COPY_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>' +
    '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>' +
    '</svg>';

  const SAVE_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<polyline points="7 10 12 15 17 10"/>' +
    '<line x1="12" y1="15" x2="12" y2="3"/>' +
    '</svg>';

  const DIR_TD_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<line x1="12" y1="4" x2="12" y2="20"/>' +
    '<polyline points="8 8 12 4 16 8"/>' +
    '<polyline points="8 16 12 20 16 16"/>' +
    '</svg>';

  const DIR_LR_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<line x1="4" y1="12" x2="20" y2="12"/>' +
    '<polyline points="8 8 4 12 8 16"/>' +
    '<polyline points="16 8 20 12 16 16"/>' +
    '</svg>';

  const TEXT_STYLE_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<polyline points="4 7 4 4 20 4 20 7"/>' +
    '<line x1="9" y1="20" x2="15" y2="20"/>' +
    '<line x1="12" y1="4" x2="12" y2="20"/>' +
    '</svg>';

  const BG_STYLE_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3" y="3" width="18" height="18" rx="2"/>' +
    '<line x1="3" y1="12" x2="21" y2="12"/>' +
    '<line x1="12" y1="3" x2="12" y2="21"/>' +
    '</svg>';

  // Turns the <pre> that held the diagram source into the diagram's card and gives it action buttons.
  // extraActions: { copyTitle, onCopy, saveTitle, onSave, dirTitle, flowDirection, onDirection, textTitle, textStyle, onTextStyle, bgTitle, bgStyle, onBackground }
  function decorate(container, tone, title, onFlip, look, extraActions) {
    if (!container) return;
    container.classList.remove(
      'tone-dark', 'tone-light', 'tone-neutral', 'tone-forest',
      'mermaid-bg-light', 'mermaid-bg-dark', 'mermaid-bg-grid', 'mermaid-bg-transparent',
      'mermaid-text-large', 'mermaid-text-bold', 'mermaid-text-mono', 'mermaid-text-accent'
    );
    const styleOpts = extraActions ? { textStyle: extraActions.textStyle, bgStyle: extraActions.bgStyle } : null;
    cardClasses(tone, look, styleOpts).forEach(function (c) { container.classList.add(c); });
    const doc = container.ownerDocument;

    const toneBtn = doc.createElement('button');
    toneBtn.type = 'button';
    toneBtn.className = 'mermaid-tone-btn' + (extraActions ? ' mermaid-action-btn' : '');
    toneBtn.title = title;
    toneBtn.setAttribute('aria-label', title);
    toneBtn.innerHTML = TONE_ICON;
    toneBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      onFlip();
    });

    const hasExtraBar = Boolean(
      extraActions && (
        extraActions.onCopy ||
        extraActions.onSave ||
        extraActions.onDirection ||
        extraActions.onTextStyle ||
        extraActions.onBackground
      )
    );

    if (hasExtraBar) {
      if (typeof container.querySelector === 'function') {
        const oldActions = container.querySelector('.mermaid-card-actions');
        if (oldActions && typeof oldActions.remove === 'function') oldActions.remove();
      }

      const actionsBar = doc.createElement('div');
      actionsBar.className = 'mermaid-card-actions';

      if (extraActions.onDirection) {
        const dirBtn = doc.createElement('button');
        dirBtn.type = 'button';
        dirBtn.className = 'mermaid-action-btn mermaid-dir-btn';
        const activeDir = normalizeFlowDirection(extraActions.flowDirection);
        dirBtn.title = extraActions.dirTitle || 'Switch flow direction (Vertical / Horizontal)';
        dirBtn.setAttribute('aria-label', dirBtn.title);
        dirBtn.setAttribute('data-flow-dir', activeDir);
        dirBtn.innerHTML = activeDir === 'LR' ? DIR_LR_ICON : DIR_TD_ICON;
        dirBtn.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          extraActions.onDirection();
        });
        actionsBar.appendChild(dirBtn);
      }

      if (extraActions.onTextStyle) {
        const textBtn = doc.createElement('button');
        textBtn.type = 'button';
        textBtn.className = 'mermaid-action-btn mermaid-text-btn';
        const activeText = normalizeTextStyle(extraActions.textStyle);
        textBtn.title = extraActions.textTitle || 'Switch diagram text style';
        textBtn.setAttribute('aria-label', textBtn.title);
        textBtn.setAttribute('data-text-style', activeText);
        textBtn.innerHTML = TEXT_STYLE_ICON;
        textBtn.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          extraActions.onTextStyle();
        });
        actionsBar.appendChild(textBtn);
      }

      if (extraActions.onBackground) {
        const bgBtn = doc.createElement('button');
        bgBtn.type = 'button';
        bgBtn.className = 'mermaid-action-btn mermaid-bg-btn';
        const activeBg = normalizeBgStyle(extraActions.bgStyle);
        bgBtn.title = extraActions.bgTitle || 'Switch diagram background';
        bgBtn.setAttribute('aria-label', bgBtn.title);
        bgBtn.setAttribute('data-bg-style', activeBg);
        bgBtn.innerHTML = BG_STYLE_ICON;
        bgBtn.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          extraActions.onBackground();
        });
        actionsBar.appendChild(bgBtn);
      }

      if (extraActions.onCopy) {
        const copyBtn = doc.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'mermaid-action-btn';
        copyBtn.title = extraActions.copyTitle || 'Copy as image';
        copyBtn.setAttribute('aria-label', copyBtn.title);
        copyBtn.innerHTML = COPY_ICON;
        copyBtn.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          extraActions.onCopy();
        });
        actionsBar.appendChild(copyBtn);
      }

      if (extraActions.onSave) {
        const saveBtn = doc.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'mermaid-action-btn';
        saveBtn.title = extraActions.saveTitle || 'Save as image';
        saveBtn.setAttribute('aria-label', saveBtn.title);
        saveBtn.innerHTML = SAVE_ICON;
        saveBtn.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          extraActions.onSave();
        });
        actionsBar.appendChild(saveBtn);
      }

      actionsBar.appendChild(toneBtn);
      container.appendChild(actionsBar);
    } else {
      container.appendChild(toneBtn);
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
    resolveEffectiveTone: resolveEffectiveTone,
    toneToSave: toneToSave,
    flipTone: flipTone,
    normalizeFlowDirection: normalizeFlowDirection,
    detectFlowDirection: detectFlowDirection,
    isFlowchartSource: isFlowchartSource,
    flipFlowDirection: flipFlowDirection,
    applyFlowDirection: applyFlowDirection,
    normalizeTextStyle: normalizeTextStyle,
    cycleTextStyle: cycleTextStyle,
    normalizeBgStyle: normalizeBgStyle,
    cycleBgStyle: cycleBgStyle,
    mermaidConfig: mermaidConfig,
    cardClasses: cardClasses,
    decorate: decorate,
    sanitizeSource: sanitizeSource
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = global.MermaidTone;
  }
})(typeof window !== 'undefined' ? window : globalThis);
