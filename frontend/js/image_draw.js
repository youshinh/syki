// syki::sok lazy-loaded inline vector drawing overlay for preview images.
// Zero startup cost: loaded on demand only when preview contains <img>.
(function (global) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const PALETTE = ['#ef4444', '#3b82f6', '#eab308', '#22c55e', '#111827', '#ffffff'];
  const PALETTE_COLOR_KEYS = {
    '#ef4444': 'imgDrawColorRed',
    '#3b82f6': 'imgDrawColorBlue',
    '#eab308': 'imgDrawColorYellow',
    '#22c55e': 'imgDrawColorGreen',
    '#111827': 'imgDrawColorBlack',
    '#ffffff': 'imgDrawColorWhite'
  };
  const WIDTHS = [2, 4, 6, 8, 12];
  const ALLOWED_DRAW_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico']);
  const activeControllers = new Set();
  let activeEditSession = null;
  let shapeClipboard = null;
  let pasteCount = 0;

  function isPersistableLocalImagePath(localPath) {
    if (typeof localPath !== 'string') return false;
    const trimmed = localPath.trim();
    if (!trimmed) return false;
    if (/^(?:https?:|data:)/i.test(trimmed)) return false;
    const clean = trimmed.split(/[?#]/)[0];
    const base = clean.split(/[\\/]/).pop() || '';
    const dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return false;
    const ext = base.slice(dot + 1).toLowerCase();
    return ALLOWED_DRAW_IMAGE_EXTS.has(ext);
  }

  function isCanvasSecurityError(err) {
    if (!err) return false;
    if (err.name === 'SecurityError' || err.code === 18) return true;
    const msg = typeof err === 'string' ? err : String(err.message || err);
    return /securityerror|tainted canvas/i.test(msg);
  }

  function extractSaveErrorReason(err) {
    if (!err) return '';
    const raw = typeof err === 'string' ? err : (err.message ? String(err.message) : String(err));
    return raw.replace(/\s+/g, ' ').trim();
  }

  const MIN_SHAPE_SIZE = 8;

  function isTextEditorElement(el) {
    if (!el) return false;
    if (el.classList && el.classList.contains('img-draw-text-editor')) {
      return true;
    }
    if (typeof el.closest === 'function' && el.closest('.img-draw-text-editor')) {
      return true;
    }
    return false;
  }

  function shouldHandleEditKeyDown(wrap, activeElement) {
    if (!wrap || !activeElement) return false;
    if (isTextEditorElement(activeElement)) {
      return false;
    }
    if (wrap === activeElement) return true;
    if (typeof wrap.contains === 'function') {
      return !!wrap.contains(activeElement);
    }
    return false;
  }

  // Unified Lucide-style 24x24 stroke=1.8 icons (icon-only UI, no visible text labels)
  const ICONS = {
    draw: '<path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>',
    paste: '<path d="M15 2H9a1 1 0 0 0-1 1v2c0 .6.4 1 1 1h6c.6 0 1-.4 1-1V3a1 1 0 0 0-1-1Z"></path><path d="M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2"></path>',
    select: '<path d="m4 4 7 16 2.5-6.5L20 11Z"></path>',
    rect: '<rect x="4" y="5" width="16" height="14" rx="2"></rect>',
    ellipse: '<circle cx="12" cy="12" r="8"></circle>',
    line: '<line x1="5" y1="19" x2="19" y2="5"></line>',
    arrow: '<polygon points="4 10 13 10 13 6 20 12 13 18 13 14 4 14"></polygon>',
    pen: '<path d="M3 17c3-4 5 4 8 0s5-4 8 0"></path>',
    text: '<polyline points="5 7 5 5 19 5 19 7"></polyline><line x1="12" y1="5" x2="12" y2="19"></line><line x1="9" y1="19" x2="15" y2="19"></line>',
    stroke: '<circle cx="12" cy="12" r="7"></circle>',
    fill: '<path d="m19 11-8-8-8.6 8.6a2 2 0 0 0 0 2.8l5.2 5.2c.8.8 2 .8 2.8 0L19 11Z"></path><path d="m5 2 5 5"></path><path d="M2 13h15"></path>',
    undo: '<path d="M9 14 4 9l5-5"></path><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"></path>',
    redo: '<path d="m15 14 5-5-5-5"></path><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"></path>',
    del: '<polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>',
    narrow: '<polyline points="9 8 5 12 9 16"></polyline><polyline points="15 8 19 12 15 16"></polyline><line x1="12" y1="6" x2="12" y2="18"></line>',
    widen: '<polyline points="7 8 3 12 7 16"></polyline><polyline points="17 8 21 12 17 16"></polyline><line x1="3" y1="12" x2="21" y2="12"></line>',
    shorter: '<polyline points="8 9 12 5 16 9"></polyline><polyline points="8 15 12 19 16 15"></polyline><line x1="6" y1="12" x2="18" y2="12"></line>',
    taller: '<polyline points="8 7 12 3 16 7"></polyline><polyline points="8 17 12 21 16 17"></polyline><line x1="12" y1="3" x2="12" y2="21"></line>',
    done: '<polyline points="20 6 9 17 4 12"></polyline>'
  };

  function iconSvg(name, size) {
    const sz = size || 16;
    return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
  }

  function nextId() {
    return 's_' + Math.random().toString(36).slice(2, 9);
  }

  function cloneShape(s) {
    if (!s || typeof s !== 'object') return s;
    const copy = {
      id: s.id,
      type: s.type,
      stroke: s.stroke,
      fill: s.fill,
      strokeWidth: s.strokeWidth
    };
    if (s.type === 'rect' || s.type === 'ellipse') {
      copy.x = s.x;
      copy.y = s.y;
      copy.w = s.w;
      copy.h = s.h;
    } else if (s.type === 'line' || s.type === 'arrow') {
      copy.x1 = s.x1;
      copy.y1 = s.y1;
      copy.x2 = s.x2;
      copy.y2 = s.y2;
    } else if (s.type === 'pen') {
      const pts = Array.isArray(s.points) ? s.points : [];
      const clonedPts = new Array(pts.length);
      for (let i = 0; i < pts.length; i++) {
        clonedPts[i] = [pts[i][0], pts[i][1]];
      }
      copy.points = clonedPts;
    } else if (s.type === 'text') {
      copy.x = s.x;
      copy.y = s.y;
      copy.text = s.text;
      copy.fontSize = s.fontSize;
    }
    return copy;
  }

  function normalizeShape(s) {
    if (!s || typeof s !== 'object') return null;
    const type = s.type;
    if (!['rect', 'ellipse', 'line', 'arrow', 'pen', 'text'].includes(type)) return null;
    const base = {
      id: typeof s.id === 'string' && s.id ? s.id : nextId(),
      type: type,
      stroke: typeof s.stroke === 'string' && s.stroke ? s.stroke : '#ef4444',
      fill: typeof s.fill === 'string' && s.fill ? s.fill : 'transparent',
      strokeWidth: Number.isFinite(s.strokeWidth) && s.strokeWidth > 0 ? s.strokeWidth : 3
    };
    if (type === 'rect' || type === 'ellipse') {
      return Object.assign(base, {
        x: Number(s.x) || 0,
        y: Number(s.y) || 0,
        w: Number(s.w) || 0,
        h: Number(s.h) || 0
      });
    }
    if (type === 'line' || type === 'arrow') {
      return Object.assign(base, {
        x1: Number(s.x1) || 0,
        y1: Number(s.y1) || 0,
        x2: Number(s.x2) || 0,
        y2: Number(s.y2) || 0
      });
    }
    if (type === 'pen') {
      const pts = Array.isArray(s.points)
        ? s.points.filter(p => Array.isArray(p) && p.length >= 2).map(p => [Number(p[0]) || 0, Number(p[1]) || 0])
        : [];
      return Object.assign(base, { points: pts });
    }
    if (type === 'text') {
      return Object.assign(base, {
        x: Number(s.x) || 0,
        y: Number(s.y) || 0,
        text: typeof s.text === 'string' ? s.text : '',
        fontSize: Number.isFinite(s.fontSize) && s.fontSize > 0 ? s.fontSize : Math.max(14, base.strokeWidth * 4 + 8)
      });
    }
    return null;
  }

  function serializeDrawing(state) {
    const shapes = (state && Array.isArray(state.shapes)) ? state.shapes.map(normalizeShape).filter(Boolean) : [];
    if (shapes.length === 0) return '';
    return JSON.stringify({
      version: 1,
      width: Number(state.width) || 0,
      height: Number(state.height) || 0,
      shapes: shapes
    });
  }

  function parseDrawing(jsonStr) {
    if (!jsonStr || typeof jsonStr !== 'string' || !jsonStr.trim()) {
      return { version: 1, width: 0, height: 0, shapes: [] };
    }
    try {
      const raw = JSON.parse(jsonStr);
      const shapes = Array.isArray(raw && raw.shapes) ? raw.shapes.map(normalizeShape).filter(Boolean) : [];
      return {
        version: 1,
        width: Number(raw && raw.width) || 0,
        height: Number(raw && raw.height) || 0,
        shapes: shapes
      };
    } catch (_) {
      return { version: 1, width: 0, height: 0, shapes: [] };
    }
  }

  // 7-vertex block arrow polygon: rectangular shaft + triangular head.
  function computeBlockArrowPoints(x1, y1, x2, y2, strokeWidth) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1e-3) {
      return [[x1, y1], [x1, y1], [x1, y1], [x1, y1], [x1, y1], [x1, y1], [x1, y1]];
    }
    const ux = dx / len;
    const uy = dy / len;
    const nx = -uy;
    const ny = ux;
    const sw = Math.max(2, Number(strokeWidth) || 3);
    const shaftHalf = Math.max(3, sw * 1.35);
    const headHalf = shaftHalf * 2.2;
    const headLen = Math.min(len * 0.55, Math.max(12, headHalf * 1.7));
    const neckX = x2 - ux * headLen;
    const neckY = y2 - uy * headLen;
    return [
      [x1 + nx * shaftHalf, y1 + ny * shaftHalf],
      [neckX + nx * shaftHalf, neckY + ny * shaftHalf],
      [neckX + nx * headHalf, neckY + ny * headHalf],
      [x2, y2],
      [neckX - nx * headHalf, neckY - ny * headHalf],
      [neckX - nx * shaftHalf, neckY - ny * shaftHalf],
      [x1 - nx * shaftHalf, y1 - ny * shaftHalf]
    ];
  }

  function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const l2 = dx * dx + dy * dy;
    if (l2 === 0) return Math.hypot(px - x1, py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / l2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function pointInPolygon(px, py, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i][0], yi = pts[i][1];
      const xj = pts[j][0], yj = pts[j][1];
      const intersect = ((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / ((yj - yi) || 1e-9) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function getShapeBounds(s) {
    if (!s) return { x: 0, y: 0, w: 0, h: 0 };
    if (s.type === 'rect' || s.type === 'ellipse') {
      const x = Math.min(s.x, s.x + s.w);
      const y = Math.min(s.y, s.y + s.h);
      return { x: x, y: y, w: Math.abs(s.w), h: Math.abs(s.h) };
    }
    if (s.type === 'line' || s.type === 'arrow') {
      const minX = Math.min(s.x1, s.x2);
      const minY = Math.min(s.y1, s.y2);
      return { x: minX, y: minY, w: Math.abs(s.x2 - s.x1), h: Math.abs(s.y2 - s.y1) };
    }
    if (s.type === 'pen') {
      if (!s.points || s.points.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < s.points.length; i++) {
        const p = s.points[i];
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }
    if (s.type === 'text') {
      const lines = String(s.text || '').split('\n');
      const fs = s.fontSize || 18;
      let maxLen = 1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > maxLen) maxLen = lines[i].length;
      }
      const w = Math.max(24, maxLen * fs * 0.62);
      const h = Math.max(fs * 1.2, lines.length * fs * 1.25);
      return { x: s.x, y: s.y, w: w, h: h };
    }
    return { x: 0, y: 0, w: 0, h: 0 };
  }

  function hitTestShape(s, x, y, tol) {
    const t = Math.max(6, (tol || 8) + (s.strokeWidth || 2) * 0.5);
    if (s.type === 'rect') {
      const b = getShapeBounds(s);
      if (s.fill && s.fill !== 'transparent') {
        return x >= b.x - t && x <= b.x + b.w + t && y >= b.y - t && y <= b.y + b.h + t;
      }
      const inOuter = x >= b.x - t && x <= b.x + b.w + t && y >= b.y - t && y <= b.y + b.h + t;
      const inInner = x > b.x + t && x < b.x + b.w - t && y > b.y + t && y < b.y + b.h - t;
      return inOuter && !inInner;
    }
    if (s.type === 'ellipse') {
      const b = getShapeBounds(s);
      const rx = Math.max(1, b.w / 2);
      const ry = Math.max(1, b.h / 2);
      const cx = b.x + rx;
      const cy = b.y + ry;
      const nx = (x - cx) / rx;
      const ny = (y - cy) / ry;
      const d = Math.hypot(nx, ny);
      if (s.fill && s.fill !== 'transparent') {
        return d <= 1 + t / Math.min(rx, ry);
      }
      const band = t / Math.min(rx, ry);
      return d >= 1 - band && d <= 1 + band;
    }
    if (s.type === 'line') {
      return distToSegment(x, y, s.x1, s.y1, s.x2, s.y2) <= t;
    }
    if (s.type === 'arrow') {
      const pts = computeBlockArrowPoints(s.x1, s.y1, s.x2, s.y2, s.strokeWidth);
      if (pointInPolygon(x, y, pts)) return true;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        if (distToSegment(x, y, a[0], a[1], b[0], b[1]) <= t) return true;
      }
      return false;
    }
    if (s.type === 'pen') {
      const pts = s.points || [];
      for (let i = 0; i < pts.length - 1; i++) {
        if (distToSegment(x, y, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <= t) return true;
      }
      return pts.length === 1 && Math.hypot(x - pts[0][0], y - pts[0][1]) <= t;
    }
    if (s.type === 'text') {
      const b = getShapeBounds(s);
      return x >= b.x - 4 && x <= b.x + b.w + 4 && y >= b.y - 4 && y <= b.y + b.h + 4;
    }
    return false;
  }

  function moveShape(s, dx, dy) {
    const copy = cloneShape(s);
    if (copy.type === 'rect' || copy.type === 'ellipse' || copy.type === 'text') {
      copy.x += dx;
      copy.y += dy;
    } else if (copy.type === 'line' || copy.type === 'arrow') {
      copy.x1 += dx;
      copy.y1 += dy;
      copy.x2 += dx;
      copy.y2 += dy;
    } else if (copy.type === 'pen') {
      const pts = copy.points || [];
      for (let i = 0; i < pts.length; i++) {
        pts[i][0] += dx;
        pts[i][1] += dy;
      }
    }
    return copy;
  }

  function applyResizeInPlace(target, handle, x, y, snap) {
    if (target.type === 'rect' || target.type === 'ellipse') {
      const b = getShapeBounds(target);
      let x1 = b.x, y1 = b.y, x2 = b.x + b.w, y2 = b.y + b.h;
      let ax = x1, ay = y1, mx = x, my = y;
      if (handle === 'nw') { ax = x2; ay = y2; }
      else if (handle === 'ne') { ax = x1; ay = y2; }
      else if (handle === 'sw') { ax = x2; ay = y1; }
      else if (handle === 'se') { ax = x1; ay = y1; }
      if (snap) {
        const dx = mx - ax;
        const dy = my - ay;
        const side = Math.max(Math.abs(dx), Math.abs(dy));
        mx = ax + (dx >= 0 ? side : -side);
        my = ay + (dy >= 0 ? side : -side);
      }
      x1 = Math.min(ax, mx); y1 = Math.min(ay, my);
      x2 = Math.max(ax, mx); y2 = Math.max(ay, my);
      target.x = x1;
      target.y = y1;
      target.w = x2 - x1;
      target.h = y2 - y1;
    } else if (target.type === 'line' || target.type === 'arrow') {
      if (handle === 'start') {
        const pt = snap ? constrainLinePoint(target.x2, target.y2, x, y, true) : { x: x, y: y };
        target.x1 = pt.x; target.y1 = pt.y;
      } else if (handle === 'end') {
        const pt = snap ? constrainLinePoint(target.x1, target.y1, x, y, true) : { x: x, y: y };
        target.x2 = pt.x; target.y2 = pt.y;
      }
    }
    return target;
  }

  function resizeShape(s, handle, x, y, opts) {
    return applyResizeInPlace(cloneShape(s), handle, x, y, !!(opts && opts.snap));
  }

  function isResizableShape(s) {
    return !!s && (s.type === 'rect' || s.type === 'ellipse' || s.type === 'line' || s.type === 'arrow');
  }

  function nudgeResizeShape(s, dw, dh, bounds) {
    if (!isResizableShape(s)) return null;
    const maxW = Math.max(MIN_SHAPE_SIZE, Number(bounds && bounds.w) || 800);
    const maxH = Math.max(MIN_SHAPE_SIZE, Number(bounds && bounds.h) || 600);
    if (s.type === 'rect' || s.type === 'ellipse') {
      const b = getShapeBounds(s);
      const minX2 = Math.min(maxW, b.x + MIN_SHAPE_SIZE);
      const minY2 = Math.min(maxH, b.y + MIN_SHAPE_SIZE);
      const nx = Math.max(minX2, Math.min(maxW, b.x + b.w + dw));
      const ny = Math.max(minY2, Math.min(maxH, b.y + b.h + dh));
      return resizeShape(s, 'se', nx, ny);
    }
    if (s.type === 'line' || s.type === 'arrow') {
      let nx = Math.max(0, Math.min(maxW, s.x2 + dw));
      let ny = Math.max(0, Math.min(maxH, s.y2 + dh));
      const len = Math.hypot(nx - s.x1, ny - s.y1);
      if (len < MIN_SHAPE_SIZE) {
        const curDx = s.x2 - s.x1;
        const curDy = s.y2 - s.y1;
        const curLen = Math.hypot(curDx, curDy);
        if (curLen >= MIN_SHAPE_SIZE) {
          nx = Math.max(0, Math.min(maxW, s.x1 + (curDx / curLen) * MIN_SHAPE_SIZE));
          ny = Math.max(0, Math.min(maxH, s.y1 + (curDy / curLen) * MIN_SHAPE_SIZE));
        } else {
          nx = Math.min(maxW, s.x1 + MIN_SHAPE_SIZE);
          ny = s.y1;
        }
      }
      return resizeShape(s, 'end', nx, ny);
    }
    return null;
  }

  function createCenteredShape(tool, bounds, style) {
    const maxW = Math.max(MIN_SHAPE_SIZE, Number(bounds && bounds.w) || 800);
    const maxH = Math.max(MIN_SHAPE_SIZE, Number(bounds && bounds.h) || 600);
    const dw = Math.max(MIN_SHAPE_SIZE, Math.min(160, Math.round(maxW * 0.3), Math.max(MIN_SHAPE_SIZE, maxW - 16)));
    const dh = Math.max(MIN_SHAPE_SIZE, Math.min(100, Math.round(maxH * 0.25), Math.max(MIN_SHAPE_SIZE, maxH - 16)));
    const cx = Math.round(maxW / 2);
    const cy = Math.round(maxH / 2);
    const stroke = (style && style.stroke) || '#ef4444';
    const fill = (style && style.fill) || 'transparent';
    const strokeWidth = (style && style.strokeWidth) || 4;
    if (tool === 'rect' || tool === 'ellipse') {
      return normalizeShape({
        type: tool,
        x: Math.max(0, Math.min(maxW - dw, Math.round(cx - dw / 2))),
        y: Math.max(0, Math.min(maxH - dh, Math.round(cy - dh / 2))),
        w: dw,
        h: dh,
        stroke: stroke,
        fill: fill,
        strokeWidth: strokeWidth
      });
    }
    if (tool === 'line' || tool === 'arrow') {
      const x1 = Math.max(0, Math.round(cx - dw / 2));
      const x2 = Math.min(maxW, Math.max(x1 + MIN_SHAPE_SIZE, Math.round(cx + dw / 2)));
      return normalizeShape({
        type: tool,
        x1: x1,
        y1: cy,
        x2: x2,
        y2: cy,
        stroke: stroke,
        fill: fill,
        strokeWidth: strokeWidth
      });
    }
    return null;
  }

  function constrainLinePoint(x1, y1, x2, y2, snapAngle) {
    if (!snapAngle) return { x: x2, y: y2 };
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1e-3) return { x: x2, y: y2 };
    const step = Math.PI / 12; // 15 degrees
    const angle = Math.round(Math.atan2(dy, dx) / step) * step;
    return {
      x: x1 + Math.cos(angle) * len,
      y: y1 + Math.sin(angle) * len
    };
  }

  function computeBoxFromDrag(startX, startY, curX, curY, opts) {
    const square = !!(opts && opts.square);
    const fromCenter = !!(opts && opts.fromCenter);
    let dx = curX - startX;
    let dy = curY - startY;
    if (square) {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      dx = (dx >= 0 ? 1 : -1) * side;
      dy = (dy >= 0 ? 1 : -1) * side;
    }
    if (fromCenter) {
      const rx = Math.abs(dx);
      const ry = Math.abs(dy);
      return { x: startX - rx, y: startY - ry, w: rx * 2, h: ry * 2 };
    }
    return {
      x: Math.min(startX, startX + dx),
      y: Math.min(startY, startY + dy),
      w: Math.abs(dx),
      h: Math.abs(dy)
    };
  }

  function computeLineFromDrag(startX, startY, curX, curY, opts) {
    const snapAngle = !!(opts && opts.snapAngle);
    const fromCenter = !!(opts && opts.fromCenter);
    const end = constrainLinePoint(startX, startY, curX, curY, snapAngle);
    if (fromCenter) {
      return {
        x1: 2 * startX - end.x,
        y1: 2 * startY - end.y,
        x2: end.x,
        y2: end.y
      };
    }
    return { x1: startX, y1: startY, x2: end.x, y2: end.y };
  }

  function mergeLoadedShapes(loadedShapes, localShapes) {
    const loaded = Array.isArray(loadedShapes) ? loadedShapes : [];
    const local = Array.isArray(localShapes) ? localShapes : [];
    const localIds = new Set();
    for (let i = 0; i < local.length; i++) {
      if (local[i] && local[i].id) localIds.add(local[i].id);
    }
    const prefix = [];
    for (let i = 0; i < loaded.length; i++) {
      const s = loaded[i];
      if (s && (!s.id || !localIds.has(s.id))) {
        prefix.push(s);
      }
    }
    return prefix.concat(local);
  }

  function createHistory(initialShapes) {
    let stack = [Array.isArray(initialShapes) ? initialShapes.slice() : []];
    let idx = 0;
    return {
      current: function () { return stack[idx].slice(); },
      push: function (shapes) {
        stack = stack.slice(0, idx + 1);
        stack.push(Array.isArray(shapes) ? shapes.slice() : []);
        if (stack.length > 80) {
          stack.shift();
        } else {
          idx++;
        }
      },
      prependBase: function (baseShapes) {
        if (!Array.isArray(baseShapes) || baseShapes.length === 0) return;
        stack = stack.map(entry => mergeLoadedShapes(baseShapes, entry));
      },
      canUndo: function () { return idx > 0; },
      canRedo: function () { return idx < stack.length - 1; },
      undo: function () {
        if (idx > 0) idx--;
        return stack[idx].slice();
      },
      redo: function () {
        if (idx < stack.length - 1) idx++;
        return stack[idx].slice();
      }
    };
  }

  function renderShapesToCanvas(ctx, shapes, width, height) {
    if (!ctx || !Array.isArray(shapes)) return;
    ctx.save();
    for (let i = 0; i < shapes.length; i++) {
      const s = shapes[i];
      if (!s) continue;
      ctx.strokeStyle = s.stroke || '#ef4444';
      ctx.lineWidth = s.strokeWidth || 3;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      const hasFill = s.fill && s.fill !== 'transparent';
      if (hasFill) ctx.fillStyle = s.fill;

      if (s.type === 'rect') {
        const b = getShapeBounds(s);
        if (hasFill) ctx.fillRect(b.x, b.y, b.w, b.h);
        ctx.strokeRect(b.x, b.y, b.w, b.h);
      } else if (s.type === 'ellipse') {
        const b = getShapeBounds(s);
        ctx.beginPath();
        ctx.ellipse(b.x + b.w / 2, b.y + b.h / 2, Math.max(0.5, b.w / 2), Math.max(0.5, b.h / 2), 0, 0, Math.PI * 2);
        if (hasFill) ctx.fill();
        ctx.stroke();
      } else if (s.type === 'line') {
        ctx.beginPath();
        ctx.moveTo(s.x1, s.y1);
        ctx.lineTo(s.x2, s.y2);
        ctx.stroke();
      } else if (s.type === 'arrow') {
        const pts = computeBlockArrowPoints(s.x1, s.y1, s.x2, s.y2, s.strokeWidth);
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k][0], pts[k][1]);
        ctx.closePath();
        if (hasFill) ctx.fill();
        ctx.stroke();
      } else if (s.type === 'pen' && s.points && s.points.length > 0) {
        ctx.beginPath();
        ctx.moveTo(s.points[0][0], s.points[0][1]);
        for (let k = 1; k < s.points.length; k++) ctx.lineTo(s.points[k][0], s.points[k][1]);
        ctx.stroke();
      } else if (s.type === 'text' && s.text) {
        const fs = s.fontSize || 18;
        ctx.font = '600 ' + fs + 'px "Segoe UI", system-ui, sans-serif';
        ctx.textBaseline = 'top';
        const lines = String(s.text).split('\n');
        const lh = fs * 1.25;
        if (hasFill) {
          const b = getShapeBounds(s);
          ctx.fillStyle = s.fill;
          ctx.fillRect(b.x - 4, b.y - 2, b.w + 8, b.h + 4);
        }
        ctx.fillStyle = s.stroke || '#ef4444';
        for (let k = 0; k < lines.length; k++) {
          ctx.fillText(lines[k], s.x, s.y + k * lh);
        }
      }
    }
    ctx.restore();
  }

  function injectStyles() {
    if (typeof document === 'undefined' || document.getElementById('syki-img-draw-style')) return;
    const style = document.createElement('style');
    style.id = 'syki-img-draw-style';
    style.textContent = [
      '.img-draw-wrap{display:inline-block;max-width:100%;vertical-align:top;}',
      '.img-draw-wrap:focus:not(:focus-visible){outline:none;}',
      '.img-draw-stage{position:relative;display:inline-block;max-width:100%;line-height:0;}',
      '.img-draw-stage>img{display:block;max-width:100%;height:auto;}',
      '.img-draw-svg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:hidden;}',
      '.img-draw-wrap.is-editing .img-draw-svg{pointer-events:auto;cursor:crosshair;}',
      '.img-draw-wrap.is-editing.tool-select .img-draw-svg{cursor:default;}',
      '.img-draw-hover{position:absolute;top:8px;right:8px;display:flex;gap:4px;opacity:0;transition:opacity 0.14s ease;z-index:4;}',
      '.img-draw-wrap:hover .img-draw-hover,.img-draw-wrap:focus-within .img-draw-hover{opacity:1;}',
      '.img-draw-wrap.is-editing .img-draw-hover{display:none;}',
      '.img-draw-btn-wrap{position:relative;display:inline-flex;align-items:center;}',
      '.img-draw-local-tooltip{position:absolute;top:calc(100% + 6px);right:0;padding:4px 8px;border-radius:var(--radius-sm,4px);border:1px solid var(--border-color);background:var(--sheet);color:var(--text-main);font-family:"Segoe UI",system-ui,sans-serif;font-size:11px;line-height:1.3;white-space:nowrap;box-shadow:var(--shadow-tooltip,0 4px 16px rgba(0,0,0,0.35));visibility:hidden;pointer-events:none;opacity:0;transition:opacity 0.12s ease,visibility 0.12s ease;z-index:8;}',
      '.img-draw-local-tooltip::before{content:"";position:absolute;top:-6px;left:0;right:0;height:6px;}',
      '.img-draw-btn-wrap:not(.is-tooltip-dismissed):hover .img-draw-local-tooltip,.img-draw-btn-wrap:not(.is-tooltip-dismissed):focus-within .img-draw-local-tooltip{opacity:1;visibility:visible;pointer-events:auto;}',
      '.img-draw-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;min-width:var(--target-min,24px);min-height:var(--target-min,24px);padding:0;border:1px solid var(--border-button);border-radius:6px;background:var(--bg-btn);color:var(--text-main);cursor:pointer;box-shadow:var(--shadow-button);box-sizing:border-box;}',
      '.img-draw-btn:hover:not(:disabled){background:var(--bg-btn-hover);color:var(--text-active);}',
      '.img-draw-btn.active{background:var(--accent-color);border-color:var(--accent-color);color:var(--text-on-accent);}',
      '.img-draw-btn:disabled{opacity:0.4;cursor:not-allowed;}',
      '.img-draw-bar{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:4px 6px;margin-bottom:6px;border:1px solid var(--border-color);border-radius:8px;background:var(--sheet);box-shadow:var(--shadow-bar);z-index:10;}',
      '.img-draw-error{display:inline-flex;align-items:center;gap:6px;margin-left:auto;padding:2px 8px;border:1px solid var(--fail-line,var(--danger-banner-border,rgba(220,53,69,0.3)));border-radius:var(--radius-md,6px);background:var(--fail-bg,var(--danger-banner-bg,rgba(184,96,103,0.15)));color:var(--fail-text,var(--status-error,#f48771));font-family:"Segoe UI",system-ui,sans-serif;font-size:11px;line-height:1.3;max-width:100%;}',
      '.img-draw-error[hidden]{display:none;}',
      '.img-draw-error-text{font-weight:500;white-space:nowrap;}',
      '.img-draw-error-reason{opacity:0.85;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.img-draw-retry-btn{padding:2px 7px;border:1px solid var(--fail-line,var(--danger-banner-border,rgba(220,53,69,0.3)));border-radius:var(--radius-sm,4px);background:var(--rose-20,rgba(224,108,117,0.2));color:var(--fail-text,var(--status-error,#f48771));font-family:"Segoe UI",system-ui,sans-serif;font-size:11px;font-weight:500;line-height:1.2;cursor:pointer;}',
      '.img-draw-retry-btn:hover{background:var(--rose-25,rgba(224,108,117,0.25));}',
      '.img-draw-retry-btn:disabled{opacity:0.5;cursor:default;}',
      '.img-draw-sep{width:1px;height:18px;background:var(--border-color);margin:0 2px;}',
      '.img-draw-group{display:inline-flex;align-items:center;gap:4px;}',
      '.img-draw-swatch{position:relative;width:var(--target-min,24px);height:var(--target-min,24px);min-width:var(--target-min,24px);min-height:var(--target-min,24px);border-radius:50%;border:1.5px solid var(--border-button);padding:0;cursor:pointer;background:transparent;box-sizing:border-box;}',
      '.img-draw-swatch.active{box-shadow:0 0 0 2px var(--accent-color);}',
      '.img-draw-swatch.is-transparent{background:#ffffff;overflow:hidden;}',
      '.img-draw-swatch.is-transparent::after{content:"";position:absolute;inset:0;background:linear-gradient(135deg,transparent 44%,#ef4444 45%,#ef4444 55%,transparent 56%);}',
      '.img-draw-color-input{width:var(--target-min,24px);height:var(--target-min,24px);min-width:var(--target-min,24px);min-height:var(--target-min,24px);padding:0;border:1px solid var(--border-button);border-radius:4px;background:transparent;cursor:pointer;box-sizing:border-box;}',
      '.img-draw-wbtn{display:inline-flex;align-items:center;justify-content:center;width:var(--target-min,24px);height:var(--target-min,24px);min-width:var(--target-min,24px);min-height:var(--target-min,24px);padding:0;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--text-main);cursor:pointer;box-sizing:border-box;}',
      '.img-draw-wbtn:hover{background:var(--bg-btn-hover);color:var(--text-active);}',
      '.img-draw-wbtn.active{border-color:var(--accent-color);background:var(--bg-btn-hover);color:var(--text-active);}',
      '.img-draw-btn:focus-visible,.img-draw-swatch:focus-visible,.img-draw-swatch.active:focus-visible,.img-draw-wbtn:focus-visible,.img-draw-color-input:focus-visible,.img-draw-svg:focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px;}',
      '.img-draw-text-editor{position:absolute;z-index:6;min-width:90px;min-height:28px;padding:2px 4px;border:1.5px dashed var(--accent-color);border-radius:4px;background:rgb(var(--sheet-rgb) / 0.92);color:var(--text-main);font-family:"Segoe UI",system-ui,sans-serif;font-weight:600;line-height:1.25;resize:both;}',
      '.img-draw-text-editor:focus-visible{outline:2px solid var(--focus-ring);outline-offset:1px;}',
      '@media print{.img-draw-bar,.img-draw-hover,.img-draw-local-tooltip,.img-draw-text-editor,.img-draw-error,[data-selection-box],.img-draw-handle-hit,.img-draw-handle{display:none !important;}}'
    ].join('\n');
    document.head.appendChild(style);
  }

  function svgEl(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      const keys = Object.keys(attrs);
      for (let i = 0; i < keys.length; i++) {
        el.setAttribute(keys[i], String(attrs[keys[i]]));
      }
    }
    return el;
  }

  let localTooltipSeq = 0;
  const openLocalTooltipWraps = new Set();
  const localTooltipKeyDocs = new WeakSet();

  function isLocalTooltipWrapOpen(wrap) {
    if (!wrap || wrap.isConnected === false) return false;
    if (wrap.classList && wrap.classList.contains('is-tooltip-dismissed')) return false;
    if (openLocalTooltipWraps.has(wrap)) return true;
    if (typeof wrap.matches === 'function') {
      try {
        if (wrap.matches(':hover') || wrap.matches(':focus-within')) return true;
      } catch (e) { /* ignore */ }
    }
    if (typeof document !== 'undefined' && document && document.activeElement && typeof wrap.contains === 'function') {
      if (wrap.contains(document.activeElement)) return true;
    }
    return false;
  }

  function onLocalTooltipKeyDown(e) {
    if (!e || e.key !== 'Escape') return;
    let dismissed = false;
    openLocalTooltipWraps.forEach((wrap) => {
      if (!wrap || wrap.isConnected === false) {
        openLocalTooltipWraps.delete(wrap);
        return;
      }
      if (wrap.classList && !wrap.classList.contains('is-tooltip-dismissed')) {
        wrap.classList.add('is-tooltip-dismissed');
        dismissed = true;
      }
    });
    if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') {
      const wraps = document.querySelectorAll('.img-draw-btn-wrap:not(.is-tooltip-dismissed)');
      for (let i = 0; i < wraps.length; i++) {
        const wrap = wraps[i];
        if (isLocalTooltipWrapOpen(wrap)) {
          wrap.classList.add('is-tooltip-dismissed');
          dismissed = true;
        }
      }
    }
    if (dismissed) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
    }
  }

  function ensureLocalTooltipKeyHandler() {
    if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return;
    if (localTooltipKeyDocs.has(document)) return;
    localTooltipKeyDocs.add(document);
    document.addEventListener('keydown', onLocalTooltipKeyDown);
  }

  function isBrokenOrEmptyPreviewImage(img) {
    if (!img) return true;
    if (img.dataset && img.dataset.previewImageFailed === '1') return true;
    if (img.complete && img.naturalWidth === 0) return true;
    const attrSrc = typeof img.getAttribute === 'function' ? img.getAttribute('src') : null;
    if (attrSrc !== null && !String(attrSrc).trim()) return true;
    const propSrc = typeof img.src === 'string' ? img.src : '';
    const hasSrc = Boolean((attrSrc && String(attrSrc).trim()) || propSrc.trim());
    const localPath = (img.dataset && img.dataset.localImagePath) || '';
    if (!hasSrc && !localPath) return true;
    return false;
  }

  function enhancePreviewImages(root, helpers) {
    if (!root || typeof document === 'undefined') return;
    injectStyles();
    const t = (helpers && helpers.t) || (k => k);
    const imgs = root.querySelectorAll('img');
    imgs.forEach(img => {
      if (!img.parentNode || img.closest('.img-draw-wrap')) return;
      if (isBrokenOrEmptyPreviewImage(img)) return;
      const wrap = document.createElement('span');
      wrap.className = 'img-draw-wrap';
      wrap.setAttribute('tabindex', '-1');
      const stage = document.createElement('span');
      stage.className = 'img-draw-stage';
      img.parentNode.insertBefore(wrap, img);
      stage.appendChild(img);

      const svg = svgEl('svg', { class: 'img-draw-svg' });
      stage.appendChild(svg);

      const localPath = (img.dataset && img.dataset.localImagePath) || '';
      const originNoteDir = (img.dataset && img.dataset.noteDir) || (helpers && helpers.noteDir) || '';
      const canDraw = isPersistableLocalImagePath(localPath);

      const hoverBar = document.createElement('div');
      hoverBar.className = 'img-draw-hover';

      const btnDraw = document.createElement('button');
      btnDraw.type = 'button';
      btnDraw.className = 'img-draw-btn';
      btnDraw.innerHTML = iconSvg('draw', 15);
      if (canDraw) {
        btnDraw.title = t('imgDrawOpen');
        btnDraw.setAttribute('aria-label', t('imgDrawOpen'));
        hoverBar.appendChild(btnDraw);
      } else {
        ensureLocalTooltipKeyHandler();
        const localOnlyLabel = t('imgDrawLocalOnly');
        const tipId = 'img-draw-local-tooltip-' + (++localTooltipSeq);
        btnDraw.disabled = true;
        btnDraw.title = localOnlyLabel;
        btnDraw.setAttribute('aria-label', localOnlyLabel);
        btnDraw.setAttribute('aria-describedby', tipId);
        const drawWrap = document.createElement('span');
        drawWrap.className = 'img-draw-btn-wrap';
        drawWrap.appendChild(btnDraw);
        const tip = document.createElement('span');
        tip.id = tipId;
        tip.setAttribute('id', tipId);
        tip.className = 'img-draw-local-tooltip';
        tip.setAttribute('role', 'tooltip');
        tip.textContent = localOnlyLabel;
        drawWrap.appendChild(tip);
        drawWrap.addEventListener('mouseenter', () => {
          openLocalTooltipWraps.add(drawWrap);
        });
        drawWrap.addEventListener('mouseleave', () => {
          openLocalTooltipWraps.delete(drawWrap);
          drawWrap.classList.remove('is-tooltip-dismissed');
        });
        drawWrap.addEventListener('focusin', () => {
          openLocalTooltipWraps.add(drawWrap);
        });
        drawWrap.addEventListener('focusout', (e) => {
          const next = e && e.relatedTarget;
          if (next && typeof drawWrap.contains === 'function' && drawWrap.contains(next)) return;
          openLocalTooltipWraps.delete(drawWrap);
          drawWrap.classList.remove('is-tooltip-dismissed');
        });
        hoverBar.appendChild(drawWrap);
      }

      const btnCopy = document.createElement('button');
      btnCopy.type = 'button';
      btnCopy.className = 'img-draw-btn';
      btnCopy.title = t('imgDrawCopy');
      btnCopy.setAttribute('aria-label', t('imgDrawCopy'));
      btnCopy.innerHTML = iconSvg('copy', 15);

      hoverBar.appendChild(btnCopy);
      stage.appendChild(hoverBar);
      wrap.appendChild(stage);

      const hasLoader = canDraw && helpers && typeof helpers.loadImageDrawing === 'function';
      const state = {
        shapes: [],
        history: createHistory([]),
        editing: false,
        tool: 'rect',
        stroke: '#ef4444',
        fill: 'transparent',
        strokeWidth: 4,
        selectedId: null,
        toolbar: null,
        saveTimer: null,
        pendingSave: false,
        saveSeq: 0,
        saveError: null,
        loadStatus: hasLoader ? 'loading' : 'loaded',
        loadError: null,
        loadSeq: 0,
        dirty: false,
        editSeq: 0,
        errorEl: null,
        errorTextEl: null,
        errorReasonEl: null,
        retryBtn: null,
        commitTextEditor: null
      };

      function markDirty() {
        state.dirty = true;
        state.editSeq++;
      }

      function syncErrorUi() {
        if (!state.errorEl) return;
        const isLoadError = state.loadError !== null;
        const isSaveError = !isLoadError && state.saveError !== null;
        if (!isLoadError && !isSaveError) {
          state.errorEl.hidden = true;
          state.errorEl.removeAttribute('title');
          if (state.errorReasonEl) {
            state.errorReasonEl.textContent = '';
            state.errorReasonEl.hidden = true;
          }
          if (state.retryBtn) state.retryBtn.disabled = false;
          return;
        }
        const label = isLoadError ? t('imgDrawLoadFailed') : t('imgDrawSaveFailed');
        const reason = isLoadError ? state.loadError : state.saveError;
        state.errorEl.hidden = false;
        if (state.errorTextEl) state.errorTextEl.textContent = label;
        if (state.errorReasonEl) {
          state.errorReasonEl.textContent = reason;
          state.errorReasonEl.hidden = !reason;
        }
        state.errorEl.title = reason ? (label + ': ' + reason) : label;
        if (state.retryBtn) state.retryBtn.disabled = isLoadError && state.loadStatus === 'loading';
      }

      function setSaveError(reason) {
        state.saveError = reason || '';
        syncErrorUi();
        if (!state.editing && helpers && typeof helpers.showToast === 'function') {
          helpers.showToast(reason ? (t('imgDrawSaveFailed') + ': ' + reason) : t('imgDrawSaveFailed'), 4000, { important: true });
        }
      }

      function clearSaveError() {
        state.saveError = null;
        syncErrorUi();
      }

      function setLoadError(reason) {
        state.loadError = reason || '';
        syncErrorUi();
        if (!state.editing && helpers && typeof helpers.showToast === 'function') {
          helpers.showToast(reason ? (t('imgDrawLoadFailed') + ': ' + reason) : t('imgDrawLoadFailed'), 4000, { important: true });
        }
      }

      function clearLoadError() {
        state.loadError = null;
        syncErrorUi();
      }

      function focusEl(el) {
        if (!el || typeof el.focus !== 'function') return;
        try {
          el.focus({ preventScroll: true });
        } catch (_) {
          el.focus();
        }
      }

      function focusSvg() {
        focusEl(svg);
      }

      function selectShapeByIndex(idx) {
        if (idx < 0 || idx >= state.shapes.length) return;
        const s = state.shapes[idx];
        state.selectedId = s.id;
        state.stroke = s.stroke;
        state.fill = s.fill;
        state.strokeWidth = s.strokeWidth;
        renderSvg();
        updateToolbarState();
      }

      function nudgeResizeSelected(dw, dh) {
        if (!state.selectedId) return false;
        const idx = state.shapes.findIndex(s => s.id === state.selectedId);
        if (idx === -1) return false;
        const cur = state.shapes[idx];
        const next = nudgeResizeShape(cur, dw, dh, naturalDims());
        if (!next) return false;
        if (JSON.stringify(cur) === JSON.stringify(next)) return false;
        state.shapes[idx] = next;
        state.history.push(state.shapes);
        markDirty();
        renderSvg();
        updateToolbarState();
        scheduleSave(false);
        return true;
      }
      function naturalDims() {
        const w = img.naturalWidth || img.clientWidth || 800;
        const h = img.naturalHeight || img.clientHeight || 600;
        return { w: w, h: h };
      }

      function syncViewBox() {
        const d = naturalDims();
        const vb = '0 0 ' + d.w + ' ' + d.h;
        if (svg.getAttribute('viewBox') !== vb) {
          svg.setAttribute('viewBox', vb);
        }
      }

      function scheduleSave(immediate) {
        if (!canDraw || !helpers || typeof helpers.saveImageDrawing !== 'function') return null;
        if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }
        if (state.loadStatus === 'failed') {
          if (state.dirty) state.pendingSave = true;
          return null;
        }
        if (state.loadStatus === 'loading') {
          if (!immediate) {
            state.pendingSave = true;
            return null;
          }
          if (state.shapes.length === 0) {
            state.pendingSave = false;
            return null;
          }
        }
        const run = () => {
          state.pendingSave = false;
          const seq = ++state.saveSeq;
          const saveEditSeq = state.editSeq;
          const d = naturalDims();
          const json = serializeDrawing({ width: d.w, height: d.h, shapes: state.shapes });
          if (state.retryBtn && state.saveError !== null) state.retryBtn.disabled = true;
          let p;
          try {
            p = Promise.resolve(helpers.saveImageDrawing(localPath, json, originNoteDir));
          } catch (syncErr) {
            p = Promise.reject(syncErr);
          }
          return p.then((ok) => {
            if (seq !== state.saveSeq) return ok;
            if (ok === false) {
              setSaveError('');
              return false;
            }
            if (state.editSeq === saveEditSeq) {
              state.dirty = false;
            }
            clearSaveError();
            return ok;
          }).catch((err) => {
            if (seq !== state.saveSeq) return false;
            setSaveError(extractSaveErrorReason(err));
            return false;
          });
        };
        if (immediate) return run();
        state.pendingSave = true;
        state.saveTimer = setTimeout(() => {
          state.saveTimer = null;
          run();
        }, 350);
        return null;
      }

      function flush() {
        let flushedPromise = null;
        if (state.commitTextEditor) {
          flushedPromise = state.commitTextEditor({ immediate: true });
        }
        if (state.saveTimer || state.pendingSave) {
          flushedPromise = scheduleSave(true);
        }
        return flushedPromise;
      }

      wrap._imgDrawFlush = flush;
      wrap._imgDrawCopy = () => {
        if (!state.editing) return false;
        if (state.selectedId) return copySelectedShape();
        copyCompositePng();
        return true;
      };
      wrap._imgDrawCut = () => {
        if (!state.editing) return false;
        return cutSelectedShape();
      };
      wrap._imgDrawPaste = () => {
        if (!state.editing) return false;
        const ok = pasteShapeFromClipboard();
        if (ok) focusSvg();
        return ok;
      };
      function cleanupDetached() {
        detachEditListeners();
        cancelDragRaf();
        drag = null;
        cachedMetrics = null;
        if (state.editing) {
          state.editing = false;
          state.selectedId = null;
          if (activeEditSession && activeEditSession.exit === exitEditMode) {
            activeEditSession = null;
          }
          wrap.classList.remove('is-editing', 'tool-select');
          if (state.toolbar) { state.toolbar.remove(); state.toolbar = null; }
          state.errorEl = null;
          state.errorTextEl = null;
          state.errorReasonEl = null;
          state.retryBtn = null;
        }
        activeControllers.delete(controller);
      }

      const controller = { wrap: wrap, flush: flush, cleanup: cleanupDetached };
      activeControllers.add(controller);

      const svgRefs = {
        shapeEls: Object.create(null),
        shapeTypes: Object.create(null),
        selBox: null,
        handles: []
      };

      function setAttr(el, name, val) {
        const str = String(val);
        if (el.getAttribute(name) !== str) {
          el.setAttribute(name, str);
        }
      }

      function clearTransform(el) {
        if (el && el.getAttribute('transform') !== null && typeof el.removeAttribute === 'function') {
          el.removeAttribute('transform');
        }
      }

      function removeSvgNode(node) {
        if (node && node.parentNode === svg) {
          svg.removeChild(node);
        }
      }

      function renderSvg() {
        const sel = (state.editing && state.selectedId)
          ? (state.shapes.find(s => s.id === state.selectedId) || null)
          : null;
        const needHandles = !!(sel && (sel.type === 'rect' || sel.type === 'ellipse' || sel.type === 'line' || sel.type === 'arrow'));
        let hitR = 12;
        if (needHandles) {
          const m = cachedMetrics || measureLayoutMetrics();
          const d = naturalDims();
          const scaleX = m && m.width > 0 ? (d.w / m.width) : 1;
          const scaleY = m && m.height > 0 ? (d.h / m.height) : 1;
          hitR = Math.max(12, Math.ceil(12 * Math.max(scaleX, scaleY, 1)));
        }

        syncViewBox();

        const liveIds = Object.create(null);
        for (let i = 0; i < state.shapes.length; i++) {
          liveIds[state.shapes[i].id] = true;
        }
        const prevIds = Object.keys(svgRefs.shapeEls);
        for (let i = 0; i < prevIds.length; i++) {
          const id = prevIds[i];
          if (!liveIds[id]) {
            const oldNodes = svgRefs.shapeEls[id];
            if (oldNodes) {
              for (let k = 0; k < oldNodes.length; k++) removeSvgNode(oldNodes[k]);
            }
            delete svgRefs.shapeEls[id];
            delete svgRefs.shapeTypes[id];
          }
        }

        const desiredNodes = [];
        function finalizeSvgShape(el, s, fillVal) {
          setAttr(el, 'stroke', s.stroke);
          if (fillVal !== undefined) setAttr(el, 'fill', fillVal);
          setAttr(el, 'stroke-width', s.strokeWidth);
          clearTransform(el);
          svgRefs.shapeEls[s.id] = [el];
          svgRefs.shapeTypes[s.id] = s.type;
          desiredNodes.push(el);
        }
        for (let i = 0; i < state.shapes.length; i++) {
          const s = state.shapes[i];
          const fill = s.fill || 'transparent';
          const renderable = (s.type === 'pen')
            ? !!(s.points && s.points.length > 0)
            : (s.type === 'text' ? !!s.text : (s.type === 'rect' || s.type === 'ellipse' || s.type === 'line' || s.type === 'arrow'));
          if (!renderable) {
            const oldNodes = svgRefs.shapeEls[s.id];
            if (oldNodes) {
              for (let k = 0; k < oldNodes.length; k++) removeSvgNode(oldNodes[k]);
              delete svgRefs.shapeEls[s.id];
              delete svgRefs.shapeTypes[s.id];
            }
            continue;
          }
          if (svgRefs.shapeTypes[s.id] && svgRefs.shapeTypes[s.id] !== s.type) {
            const oldNodes = svgRefs.shapeEls[s.id];
            if (oldNodes) {
              for (let k = 0; k < oldNodes.length; k++) removeSvgNode(oldNodes[k]);
            }
            delete svgRefs.shapeEls[s.id];
            delete svgRefs.shapeTypes[s.id];
          }
          const existing = svgRefs.shapeEls[s.id] || null;
          if (s.type === 'rect') {
            const b = getShapeBounds(s);
            const el = (existing && existing[0]) || svgEl('rect', {
              'data-shape-id': s.id,
              'stroke-linejoin': 'round'
            });
            setAttr(el, 'x', b.x);
            setAttr(el, 'y', b.y);
            setAttr(el, 'width', b.w);
            setAttr(el, 'height', b.h);
            finalizeSvgShape(el, s, fill);
          } else if (s.type === 'ellipse') {
            const b = getShapeBounds(s);
            const el = (existing && existing[0]) || svgEl('ellipse', {
              'data-shape-id': s.id
            });
            setAttr(el, 'cx', b.x + b.w / 2);
            setAttr(el, 'cy', b.y + b.h / 2);
            setAttr(el, 'rx', Math.max(0.5, b.w / 2));
            setAttr(el, 'ry', Math.max(0.5, b.h / 2));
            finalizeSvgShape(el, s, fill);
          } else if (s.type === 'line') {
            const el = (existing && existing[0]) || svgEl('line', {
              'data-shape-id': s.id,
              'stroke-linecap': 'round'
            });
            setAttr(el, 'x1', s.x1);
            setAttr(el, 'y1', s.y1);
            setAttr(el, 'x2', s.x2);
            setAttr(el, 'y2', s.y2);
            finalizeSvgShape(el, s);
          } else if (s.type === 'arrow') {
            const pts = computeBlockArrowPoints(s.x1, s.y1, s.x2, s.y2, s.strokeWidth);
            const el = (existing && existing[0]) || svgEl('polygon', {
              'data-shape-id': s.id,
              'stroke-linejoin': 'round'
            });
            setAttr(el, 'points', pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' '));
            finalizeSvgShape(el, s, fill);
          } else if (s.type === 'pen') {
            const el = (existing && existing[0]) || svgEl('polyline', {
              'data-shape-id': s.id,
              fill: 'none',
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round'
            });
            setAttr(el, 'points', s.points.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' '));
            finalizeSvgShape(el, s);
          } else if (s.type === 'text') {
            const fs = s.fontSize || 18;
            const b = getShapeBounds(s);
            let bg = null;
            let txt = null;
            if (existing) {
              for (let k = 0; k < existing.length; k++) {
                const tag = existing[k].tagName ? existing[k].tagName.toLowerCase() : '';
                if (tag === 'rect') bg = existing[k];
                else if (tag === 'text') txt = existing[k];
              }
            }
            const nodes = [];
            if (fill !== 'transparent') {
              if (!bg) {
                bg = svgEl('rect', { 'data-shape-id': s.id, rx: 3 });
              }
              setAttr(bg, 'x', b.x - 4);
              setAttr(bg, 'y', b.y - 2);
              setAttr(bg, 'width', b.w + 8);
              setAttr(bg, 'height', b.h + 4);
              setAttr(bg, 'fill', fill);
              clearTransform(bg);
              nodes.push(bg);
              desiredNodes.push(bg);
            } else if (bg) {
              removeSvgNode(bg);
              bg = null;
            }
            if (!txt) {
              txt = svgEl('text', {
                'data-shape-id': s.id,
                'font-weight': '600',
                'font-family': '"Segoe UI", system-ui, sans-serif',
                'dominant-baseline': 'hanging'
              });
            }
            setAttr(txt, 'x', s.x);
            setAttr(txt, 'y', s.y);
            setAttr(txt, 'fill', s.stroke);
            setAttr(txt, 'font-size', fs);
            clearTransform(txt);
            const lines = String(s.text).split('\n');
            const tspanKids = txt.childNodes || txt.children || [];
            while (tspanKids.length > lines.length) {
              txt.removeChild(tspanKids[tspanKids.length - 1]);
            }
            for (let k = 0; k < lines.length; k++) {
              let tspan = tspanKids[k];
              if (!tspan) {
                tspan = svgEl('tspan', {});
                txt.appendChild(tspan);
              }
              setAttr(tspan, 'x', s.x);
              setAttr(tspan, 'dy', k === 0 ? 0 : fs * 1.25);
              if (tspan.textContent !== lines[k]) {
                tspan.textContent = lines[k];
              }
            }
            nodes.push(txt);
            desiredNodes.push(txt);
            svgRefs.shapeEls[s.id] = nodes;
            svgRefs.shapeTypes[s.id] = s.type;
          }
        }

        let hasSelectionChrome = false;
        if (state.editing && state.selectedId) {
          if (sel) {
            hasSelectionChrome = true;
            const b = getShapeBounds(sel);
            if (!svgRefs.selBox) {
              svgRefs.selBox = svgEl('rect', {
                'data-selection-box': '1',
                fill: 'none', stroke: 'var(--accent-color)', 'stroke-width': 1.5, 'stroke-dasharray': '4 3'
              });
            }
            setAttr(svgRefs.selBox, 'x', b.x - 4);
            setAttr(svgRefs.selBox, 'y', b.y - 4);
            setAttr(svgRefs.selBox, 'width', b.w + 8);
            setAttr(svgRefs.selBox, 'height', b.h + 8);
            clearTransform(svgRefs.selBox);
            desiredNodes.push(svgRefs.selBox);

            const handles = (sel.type === 'rect' || sel.type === 'ellipse')
              ? [['nw', b.x, b.y], ['ne', b.x + b.w, b.y], ['sw', b.x, b.y + b.h], ['se', b.x + b.w, b.y + b.h]]
              : (sel.type === 'line' || sel.type === 'arrow')
                ? [['start', sel.x1, sel.y1], ['end', sel.x2, sel.y2]]
                : [];
            while (svgRefs.handles.length > handles.length) {
              const removed = svgRefs.handles.pop();
              removeSvgNode(removed.hitEl);
              removeSvgNode(removed.el);
            }
            for (let h = 0; h < handles.length; h++) {
              const hh = handles[h];
              let entry = svgRefs.handles[h];
              if (!entry) {
                const hitEl = svgEl('circle', {
                  class: 'img-draw-handle-hit',
                  fill: 'transparent', stroke: 'none',
                  style: 'cursor:pointer'
                });
                const hEl = svgEl('circle', {
                  class: 'img-draw-handle',
                  r: 5,
                  fill: 'var(--sheet)', stroke: 'var(--accent-color)', 'stroke-width': 2,
                  'pointer-events': 'none'
                });
                entry = { name: hh[0], el: hEl, hitEl: hitEl };
                svgRefs.handles.push(entry);
              }
              entry.name = hh[0];
              setAttr(entry.hitEl, 'cx', hh[1]);
              setAttr(entry.hitEl, 'cy', hh[2]);
              setAttr(entry.hitEl, 'r', hitR);
              setAttr(entry.hitEl, 'data-handle', hh[0]);
              clearTransform(entry.hitEl);
              setAttr(entry.el, 'cx', hh[1]);
              setAttr(entry.el, 'cy', hh[2]);
              clearTransform(entry.el);
              desiredNodes.push(entry.hitEl);
              desiredNodes.push(entry.el);
            }
          }
        }
        if (!hasSelectionChrome) {
          if (svgRefs.selBox) {
            removeSvgNode(svgRefs.selBox);
            svgRefs.selBox = null;
          }
          if (svgRefs.handles.length > 0) {
            for (let h = 0; h < svgRefs.handles.length; h++) {
              removeSvgNode(svgRefs.handles[h].hitEl);
              removeSvgNode(svgRefs.handles[h].el);
            }
            svgRefs.handles = [];
          }
        }

        const kids = svg.childNodes || svg.children;
        for (let i = 0; i < desiredNodes.length; i++) {
          const node = desiredNodes[i];
          const cur = kids ? kids[i] : null;
          if (cur !== node) {
            if (cur) {
              svg.insertBefore(node, cur);
            } else {
              svg.appendChild(node);
            }
          }
        }
      }

      function patchActiveShapeNode(s, penPointsStr) {
        const els = svgRefs.shapeEls[s.id];
        if (!els || els.length === 0) return;
        const el = els[0];
        if (s.type === 'rect') {
          const b = getShapeBounds(s);
          el.setAttribute('x', String(b.x));
          el.setAttribute('y', String(b.y));
          el.setAttribute('width', String(b.w));
          el.setAttribute('height', String(b.h));
        } else if (s.type === 'ellipse') {
          const b = getShapeBounds(s);
          el.setAttribute('cx', String(b.x + b.w / 2));
          el.setAttribute('cy', String(b.y + b.h / 2));
          el.setAttribute('rx', String(Math.max(0.5, b.w / 2)));
          el.setAttribute('ry', String(Math.max(0.5, b.h / 2)));
        } else if (s.type === 'line') {
          el.setAttribute('x1', String(s.x1));
          el.setAttribute('y1', String(s.y1));
          el.setAttribute('x2', String(s.x2));
          el.setAttribute('y2', String(s.y2));
        } else if (s.type === 'arrow') {
          const pts = computeBlockArrowPoints(s.x1, s.y1, s.x2, s.y2, s.strokeWidth);
          el.setAttribute('points', pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' '));
        } else if (s.type === 'pen') {
          el.setAttribute('points', penPointsStr !== null && penPointsStr !== undefined
            ? penPointsStr
            : (s.points || []).map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' '));
        }
      }

      function patchSelectionOverlay(s, boundsOverride) {
        const b = boundsOverride || getShapeBounds(s);
        if (svgRefs.selBox) {
          svgRefs.selBox.setAttribute('x', String(b.x - 4));
          svgRefs.selBox.setAttribute('y', String(b.y - 4));
          svgRefs.selBox.setAttribute('width', String(b.w + 8));
          svgRefs.selBox.setAttribute('height', String(b.h + 8));
        }
        for (let i = 0; i < svgRefs.handles.length; i++) {
          const h = svgRefs.handles[i];
          let cx, cy;
          if (h.name === 'nw') { cx = b.x; cy = b.y; }
          else if (h.name === 'ne') { cx = b.x + b.w; cy = b.y; }
          else if (h.name === 'sw') { cx = b.x; cy = b.y + b.h; }
          else if (h.name === 'se') { cx = b.x + b.w; cy = b.y + b.h; }
          else if (h.name === 'start') { cx = s.x1; cy = s.y1; }
          else if (h.name === 'end') { cx = s.x2; cy = s.y2; }
          else continue;
          const scx = String(cx);
          const scy = String(cy);
          h.el.setAttribute('cx', scx);
          h.el.setAttribute('cy', scy);
          if (h.hitEl) {
            h.hitEl.setAttribute('cx', scx);
            h.hitEl.setAttribute('cy', scy);
          }
        }
      }

      function patchMoveTransform(shapeId, dx, dy) {
        const tf = 'translate(' + dx + ', ' + dy + ')';
        const els = svgRefs.shapeEls[shapeId];
        if (els) {
          for (let i = 0; i < els.length; i++) {
            els[i].setAttribute('transform', tf);
          }
        }
        if (svgRefs.selBox) {
          svgRefs.selBox.setAttribute('transform', tf);
        }
        for (let i = 0; i < svgRefs.handles.length; i++) {
          svgRefs.handles[i].el.setAttribute('transform', tf);
          if (svgRefs.handles[i].hitEl) {
            svgRefs.handles[i].hitEl.setAttribute('transform', tf);
          }
        }
      }

      async function copyCompositePng() {
        const d = naturalDims();
        if (!d.w || !d.h) {
          if (helpers && typeof helpers.showToast === 'function') helpers.showToast(t('imgDrawCopyFailed'), 4000, { important: true });
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = d.w;
        canvas.height = d.h;
        const ctx = canvas.getContext('2d');
        try {
          ctx.drawImage(img, 0, 0, d.w, d.h);
          renderShapesToCanvas(ctx, state.shapes, d.w, d.h);
          let ok = false;
          if (helpers && typeof helpers.copyCanvasToClipboard === 'function') {
            ok = !!(await helpers.copyCanvasToClipboard(canvas));
          }
          if (helpers && typeof helpers.showToast === 'function') {
            if (ok) {
              helpers.showToast(t('imgDrawCopied'));
            } else {
              helpers.showToast(t('imgDrawCopyFailed'), 4000, { important: true });
            }
          }
        } catch (err) {
          if (helpers && typeof helpers.showToast === 'function') {
            helpers.showToast(isCanvasSecurityError(err) ? t('imgDrawCopyCrossOrigin') : t('imgDrawCopyFailed'), 4000, { important: true });
          }
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }

      let cachedMetrics = null;

      function measureLayoutMetrics() {
        const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
        const d = naturalDims();
        const width = rect && rect.width > 0 ? rect.width : 0;
        const height = rect && rect.height > 0 ? rect.height : 0;
        cachedMetrics = {
          left: rect && Number.isFinite(rect.left) ? rect.left : 0,
          top: rect && Number.isFinite(rect.top) ? rect.top : 0,
          width: width,
          height: height,
          w: d.w,
          h: d.h,
          rx: width > 0 ? (d.w / width) : 1,
          ry: height > 0 ? (d.h / height) : 1
        };
        return cachedMetrics;
      }

      function invalidateLayoutMetrics() {
        cachedMetrics = null;
        if (!wrap.isConnected) {
          cleanupDetached();
        }
      }

      function toSvgPoint(evt) {
        const m = cachedMetrics || measureLayoutMetrics();
        return {
          x: Math.max(0, Math.min(m.w, (evt.clientX - m.left) * m.rx)),
          y: Math.max(0, Math.min(m.h, (evt.clientY - m.top) * m.ry))
        };
      }

      function openTextEditor(shapeOrPos) {
        if (state.commitTextEditor) state.commitTextEditor({ immediate: false });
        const isExisting = !!shapeOrPos.id;
        const d = naturalDims();
        const rect = svg.getBoundingClientRect();
        const sx = rect.width ? (rect.width / d.w) : 1;
        const sy = rect.height ? (rect.height / d.h) : 1;
        const ta = document.createElement('textarea');
        ta.className = 'img-draw-text-editor';
        ta.placeholder = t('imgDrawTextPlaceholder');
        ta.setAttribute('aria-label', t('imgDrawTextInput'));
        const fs = isExisting ? (shapeOrPos.fontSize || 18) : Math.max(14, state.strokeWidth * 4 + 8);
        ta.style.fontSize = Math.max(12, fs * sy) + 'px';
        ta.style.color = isExisting ? shapeOrPos.stroke : state.stroke;
        ta.style.left = Math.max(0, shapeOrPos.x * sx) + 'px';
        ta.style.top = Math.max(0, shapeOrPos.y * sy) + 'px';
        ta.value = isExisting ? shapeOrPos.text : '';
        stage.appendChild(ta);
        ta.focus();
        let committed = false;
        function commit(opts) {
          if (committed) return null;
          committed = true;
          if (state.commitTextEditor === commit) state.commitTextEditor = null;
          const val = ta.value.trim();
          ta.remove();
          let changed = false;
          if (isExisting) {
            if (!val) {
              state.shapes = state.shapes.filter(s => s.id !== shapeOrPos.id);
              state.selectedId = null;
            } else {
              const idx = state.shapes.findIndex(s => s.id === shapeOrPos.id);
              if (idx !== -1) {
                const updated = cloneShape(state.shapes[idx]);
                updated.text = val;
                state.shapes[idx] = updated;
              }
            }
            state.history.push(state.shapes);
            changed = true;
          } else if (val) {
            const ns = normalizeShape({
              type: 'text', x: shapeOrPos.x, y: shapeOrPos.y, text: val,
              stroke: state.stroke, fill: state.fill, strokeWidth: state.strokeWidth, fontSize: fs
            });
            state.shapes.push(ns);
            state.selectedId = ns.id;
            state.history.push(state.shapes);
            changed = true;
          }
          if (changed) markDirty();
          renderSvg();
          updateToolbarState();
          const savePromise = changed ? scheduleSave(!!(opts && opts.immediate)) : null;
          if (opts && opts.restoreFocus && state.editing) focusSvg();
          return savePromise;
        }
        state.commitTextEditor = commit;
        ta.addEventListener('blur', (e) => {
          const nextFocus = e && e.relatedTarget;
          const dropped = !nextFocus || (typeof document !== 'undefined' && nextFocus === document.body);
          commit({ restoreFocus: dropped });
        });
        ta.addEventListener('keydown', (e) => {
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape') {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            if (typeof e.stopPropagation === 'function') e.stopPropagation();
            committed = true;
            if (state.commitTextEditor === commit) state.commitTextEditor = null;
            ta.remove();
            if (state.editing) focusSvg();
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            if (typeof e.stopPropagation === 'function') e.stopPropagation();
            commit({ restoreFocus: true });
          }
        });
      }

      let updateToolbarState = () => {};

      function enterEditMode() {
        if (!canDraw || state.editing) return;
        if (activeEditSession && activeEditSession.exit !== exitEditMode) {
          activeEditSession.exit();
        }
        state.editing = true;
        activeEditSession = { wrap: wrap, exit: exitEditMode };
        wrap.classList.add('is-editing');
        wrap.classList.toggle('tool-select', state.tool === 'select');
        svg.setAttribute('tabindex', '0');
        svg.setAttribute('aria-label', t('imgDrawCanvas'));

        const bar = document.createElement('div');
        bar.className = 'img-draw-bar';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', t('imgDrawToolbar'));

        const toolDefs = [
          ['select', 'imgDrawSelect'],
          ['rect', 'imgDrawRect'],
          ['ellipse', 'imgDrawEllipse'],
          ['line', 'imgDrawLine'],
          ['arrow', 'imgDrawArrow'],
          ['pen', 'imgDrawPen'],
          ['text', 'imgDrawText']
        ];
        const toolGroup = document.createElement('div');
        toolGroup.className = 'img-draw-group';
        toolGroup.setAttribute('role', 'group');
        toolGroup.setAttribute('aria-label', t('imgDrawTools'));
        const toolBtns = {};
        toolDefs.forEach(([id, key]) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'img-draw-btn';
          b.title = t(key);
          b.setAttribute('aria-label', t(key));
          b.innerHTML = iconSvg(id, 15);
          b.addEventListener('click', () => {
            state.tool = id;
            wrap.classList.toggle('tool-select', id === 'select');
            updateToolbarState();
          });
          toolBtns[id] = b;
          toolGroup.appendChild(b);
        });
        bar.appendChild(toolGroup);

        const sep1 = document.createElement('span'); sep1.className = 'img-draw-sep'; sep1.setAttribute('aria-hidden', 'true'); bar.appendChild(sep1);

        // Stroke color group (icon + swatches + native color input)
        const strokeGroup = document.createElement('div');
        strokeGroup.className = 'img-draw-group';
        strokeGroup.setAttribute('role', 'group');
        strokeGroup.setAttribute('aria-label', t('imgDrawStroke'));
        const strokeIcon = document.createElement('span');
        strokeIcon.title = t('imgDrawStroke');
        strokeIcon.setAttribute('aria-hidden', 'true');
        strokeIcon.style.display = 'inline-flex';
        strokeIcon.style.color = 'var(--text-muted,#a1a1aa)';
        strokeIcon.innerHTML = iconSvg('stroke', 14);
        strokeGroup.appendChild(strokeIcon);
        const strokeSwatches = PALETTE.map(c => {
          const sw = document.createElement('button');
          sw.type = 'button';
          sw.className = 'img-draw-swatch';
          sw.style.background = c;
          const colorName = PALETTE_COLOR_KEYS[c] ? t(PALETTE_COLOR_KEYS[c]) : c;
          const swLabel = t('imgDrawStroke') + ': ' + colorName;
          sw.title = swLabel;
          sw.setAttribute('aria-label', swLabel);
          sw.addEventListener('click', () => applyStyle({ stroke: c }));
          strokeGroup.appendChild(sw);
          return [c, sw];
        });
        const strokeInput = document.createElement('input');
        strokeInput.type = 'color';
        strokeInput.className = 'img-draw-color-input';
        const strokeCustomLabel = t('imgDrawStrokeCustom');
        strokeInput.title = strokeCustomLabel;
        strokeInput.setAttribute('aria-label', strokeCustomLabel);
        strokeInput.value = state.stroke;
        strokeInput.addEventListener('input', () => applyStyle({ stroke: strokeInput.value }));
        strokeGroup.appendChild(strokeInput);
        bar.appendChild(strokeGroup);

        const sep2 = document.createElement('span'); sep2.className = 'img-draw-sep'; sep2.setAttribute('aria-hidden', 'true'); bar.appendChild(sep2);

        // Fill color group (icon + transparent swatch + swatches + native color input)
        const fillGroup = document.createElement('div');
        fillGroup.className = 'img-draw-group';
        fillGroup.setAttribute('role', 'group');
        fillGroup.setAttribute('aria-label', t('imgDrawFill'));
        const fillIcon = document.createElement('span');
        fillIcon.title = t('imgDrawFill');
        fillIcon.setAttribute('aria-hidden', 'true');
        fillIcon.style.display = 'inline-flex';
        fillIcon.style.color = 'var(--text-muted,#a1a1aa)';
        fillIcon.innerHTML = iconSvg('fill', 14);
        fillGroup.appendChild(fillIcon);
        const transpSw = document.createElement('button');
        transpSw.type = 'button';
        transpSw.className = 'img-draw-swatch is-transparent';
        const transpLabel = t('imgDrawFill') + ': ' + t('imgDrawTransparent');
        transpSw.title = transpLabel;
        transpSw.setAttribute('aria-label', transpLabel);
        transpSw.addEventListener('click', () => applyStyle({ fill: 'transparent' }));
        fillGroup.appendChild(transpSw);
        const fillSwatches = PALETTE.slice(0, 4).map(c => {
          const sw = document.createElement('button');
          sw.type = 'button';
          sw.className = 'img-draw-swatch';
          sw.style.background = c;
          const colorName = PALETTE_COLOR_KEYS[c] ? t(PALETTE_COLOR_KEYS[c]) : c;
          const swLabel = t('imgDrawFill') + ': ' + colorName;
          sw.title = swLabel;
          sw.setAttribute('aria-label', swLabel);
          sw.addEventListener('click', () => applyStyle({ fill: c }));
          fillGroup.appendChild(sw);
          return [c, sw];
        });
        const fillInput = document.createElement('input');
        fillInput.type = 'color';
        fillInput.className = 'img-draw-color-input';
        const fillCustomLabel = t('imgDrawFillCustom');
        fillInput.title = fillCustomLabel;
        fillInput.setAttribute('aria-label', fillCustomLabel);
        fillInput.addEventListener('input', () => applyStyle({ fill: fillInput.value }));
        fillGroup.appendChild(fillInput);
        bar.appendChild(fillGroup);

        const sep3 = document.createElement('span'); sep3.className = 'img-draw-sep'; sep3.setAttribute('aria-hidden', 'true'); bar.appendChild(sep3);

        // Stroke width visual dots
        const widthGroup = document.createElement('div');
        widthGroup.className = 'img-draw-group';
        widthGroup.setAttribute('role', 'group');
        widthGroup.setAttribute('aria-label', t('imgDrawWidth'));
        const widthBtns = WIDTHS.map(w => {
          const wb = document.createElement('button');
          wb.type = 'button';
          wb.className = 'img-draw-wbtn';
          const widthLabel = t('imgDrawWidth') + ' (' + w + 'px)';
          wb.title = widthLabel;
          wb.setAttribute('aria-label', widthLabel);
          const dotSize = Math.min(14, Math.max(4, w + 2));
          wb.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="' + (dotSize / 2) + '" fill="currentColor"></circle></svg>';
          wb.addEventListener('click', () => applyStyle({ strokeWidth: w }));
          widthGroup.appendChild(wb);
          return [w, wb];
        });
        bar.appendChild(widthGroup);

        const sep4 = document.createElement('span'); sep4.className = 'img-draw-sep'; sep4.setAttribute('aria-hidden', 'true'); bar.appendChild(sep4);

        const resizeGroup = document.createElement('div');
        resizeGroup.className = 'img-draw-group';
        const btnNarrow = mkResizeBtn('narrow', t('imgDrawNarrow'), (e) => nudgeResizeSelected(e && e.shiftKey ? -20 : -10, 0));
        const btnWiden = mkResizeBtn('widen', t('imgDrawWiden'), (e) => nudgeResizeSelected(e && e.shiftKey ? 20 : 10, 0));
        const btnShorter = mkResizeBtn('shorter', t('imgDrawShorter'), (e) => nudgeResizeSelected(0, e && e.shiftKey ? -20 : -10));
        const btnTaller = mkResizeBtn('taller', t('imgDrawTaller'), (e) => nudgeResizeSelected(0, e && e.shiftKey ? 20 : 10));
        const resizeBtns = [btnNarrow, btnWiden, btnShorter, btnTaller];
        resizeBtns.forEach(b => resizeGroup.appendChild(b));
        bar.appendChild(resizeGroup);

        const sep5 = document.createElement('span'); sep5.className = 'img-draw-sep'; sep5.setAttribute('aria-hidden', 'true'); bar.appendChild(sep5);

        const actGroup = document.createElement('div');
        actGroup.className = 'img-draw-group';
        actGroup.setAttribute('role', 'group');
        actGroup.setAttribute('aria-label', t('imgDrawActions'));
        const btnUndo = mkActionBtn('undo', 'imgDrawUndo', () => {
          if (!state.history.canUndo()) return;
          state.shapes = state.history.undo();
          state.selectedId = null;
          markDirty();
          renderSvg(); updateToolbarState(); scheduleSave(false);
          if (btnUndo.disabled || !shouldHandleEditKeyDown(wrap, document.activeElement)) focusSvg();
        });
        const btnRedo = mkActionBtn('redo', 'imgDrawRedo', () => {
          if (!state.history.canRedo()) return;
          state.shapes = state.history.redo();
          state.selectedId = null;
          markDirty();
          renderSvg(); updateToolbarState(); scheduleSave(false);
          if (btnRedo.disabled || !shouldHandleEditKeyDown(wrap, document.activeElement)) focusSvg();
        });
        const btnDel = mkActionBtn('del', 'imgDrawDelete', () => {
          if (!state.selectedId) return;
          state.shapes = state.shapes.filter(s => s.id !== state.selectedId);
          state.selectedId = null;
          state.history.push(state.shapes);
          markDirty();
          renderSvg(); updateToolbarState(); scheduleSave(false);
          if (btnDel.disabled || !shouldHandleEditKeyDown(wrap, document.activeElement)) focusSvg();
        });
        const btnCopyEdit = mkActionBtn('copy', 'imgDrawCopy', () => {
          if (state.selectedId) {
            copySelectedShape();
          } else {
            copyCompositePng();
          }
        });
        const btnPasteEdit = mkActionBtn('paste', 'imgDrawPaste', () => {
          if (pasteShapeFromClipboard()) focusSvg();
        });
        const btnDone = mkActionBtn('done', 'imgDrawDone', exitEditMode);
        actGroup.appendChild(btnUndo);
        actGroup.appendChild(btnRedo);
        actGroup.appendChild(btnDel);
        actGroup.appendChild(btnCopyEdit);
        actGroup.appendChild(btnPasteEdit);
        actGroup.appendChild(btnDone);
        bar.appendChild(actGroup);

        const errorEl = document.createElement('div');
        errorEl.className = 'img-draw-error';
        errorEl.setAttribute('role', 'alert');
        errorEl.hidden = true;
        const errorTextEl = document.createElement('span');
        errorTextEl.className = 'img-draw-error-text';
        errorTextEl.textContent = t('imgDrawSaveFailed');
        const errorReasonEl = document.createElement('span');
        errorReasonEl.className = 'img-draw-error-reason';
        errorReasonEl.hidden = true;
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'img-draw-retry-btn';
        retryBtn.textContent = t('imgDrawRetry');
        retryBtn.addEventListener('click', () => {
          if (state.loadStatus === 'failed' || state.loadError !== null) {
            loadDrawing();
          } else {
            scheduleSave(true);
          }
        });
        errorEl.appendChild(errorTextEl);
        errorEl.appendChild(errorReasonEl);
        errorEl.appendChild(retryBtn);
        bar.appendChild(errorEl);
        state.errorEl = errorEl;
        state.errorTextEl = errorTextEl;
        state.errorReasonEl = errorReasonEl;
        state.retryBtn = retryBtn;
        syncErrorUi();

        function mkResizeBtn(kind, label, onClick) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'img-draw-btn';
          b.setAttribute('data-resize', kind);
          b.title = label;
          b.setAttribute('aria-label', label);
          b.innerHTML = iconSvg(kind, 15);
          b.addEventListener('click', onClick);
          return b;
        }

        function mkActionBtn(icon, key, onClick) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'img-draw-btn';
          b.title = t(key);
          b.setAttribute('aria-label', t(key));
          b.innerHTML = iconSvg(icon, 15);
          b.addEventListener('click', onClick);
          return b;
        }

        function applyStyle(patch) {
          if (patch.stroke !== undefined) state.stroke = patch.stroke;
          if (patch.fill !== undefined) state.fill = patch.fill;
          if (patch.strokeWidth !== undefined) state.strokeWidth = patch.strokeWidth;
          if (state.selectedId) {
            const idx = state.shapes.findIndex(s => s.id === state.selectedId);
            if (idx !== -1) {
              const updated = cloneShape(state.shapes[idx]);
              Object.assign(updated, patch);
              state.shapes[idx] = updated;
              state.history.push(state.shapes);
              markDirty();
              renderSvg();
              scheduleSave(false);
            }
          }
          updateToolbarState();
        }

        function setPressed(btn, active) {
          const isActive = !!active;
          btn.classList.toggle('active', isActive);
          btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
        }

        updateToolbarState = () => {
          Object.keys(toolBtns).forEach(k => setPressed(toolBtns[k], state.tool === k));
          strokeSwatches.forEach(([c, sw]) => setPressed(sw, state.stroke.toLowerCase() === c.toLowerCase()));
          if (/^#[0-9a-f]{6}$/i.test(state.stroke)) strokeInput.value = state.stroke;
          setPressed(transpSw, state.fill === 'transparent');
          fillSwatches.forEach(([c, sw]) => setPressed(sw, state.fill.toLowerCase() === c.toLowerCase()));
          if (/^#[0-9a-f]{6}$/i.test(state.fill)) fillInput.value = state.fill;
          widthBtns.forEach(([w, wb]) => setPressed(wb, state.strokeWidth === w));
          const sel = state.selectedId ? state.shapes.find(s => s.id === state.selectedId) : null;
          const canResize = isResizableShape(sel);
          resizeBtns.forEach(b => { b.disabled = !canResize; });
          btnUndo.disabled = !state.history.canUndo();
          btnRedo.disabled = !state.history.canRedo();
          btnDel.disabled = !state.selectedId;
          btnPasteEdit.disabled = !shapeClipboard;
        };

        wrap.insertBefore(bar, stage);
        state.toolbar = bar;
        attachEditListeners();
        updateToolbarState();
        renderSvg();
        focusEl(toolBtns[state.tool] || svg);
      }

      function attachEditListeners() {
        document.addEventListener('keydown', onEditKeyDown, true);
        document.addEventListener('paste', onEditPaste, true);
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', invalidateLayoutMetrics);
          window.addEventListener('scroll', invalidateLayoutMetrics, true);
        }
      }

      function detachEditListeners() {
        document.removeEventListener('keydown', onEditKeyDown, true);
        document.removeEventListener('paste', onEditPaste, true);
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('resize', invalidateLayoutMetrics);
          window.removeEventListener('scroll', invalidateLayoutMetrics, true);
        }
      }

      function onEditKeyDown(e) {
        if (!state.editing) return;
        const isModKey = !!(e.ctrlKey || e.metaKey);
        if (e.isComposing || (!isModKey && e.keyCode === 229)) return;
        if (!wrap.isConnected) {
          exitEditMode();
          activeControllers.delete(controller);
          return;
        }
        const activeEl = document.activeElement;
        const targetEl = e.target;
        if (isTextEditorElement(activeEl) || isTextEditorElement(targetEl)) {
          return;
        }
        if (!shouldHandleEditKeyDown(wrap, activeEl) && !shouldHandleEditKeyDown(wrap, targetEl)) {
          return;
        }
        const onCanvas = activeEl === svg || targetEl === svg;
        if (e.key === 'Tab' && onCanvas && !e.ctrlKey && !e.metaKey && !e.altKey && state.shapes.length > 0) {
          const curIdx = state.selectedId ? state.shapes.findIndex(s => s.id === state.selectedId) : -1;
          if (!e.shiftKey) {
            if (curIdx < state.shapes.length - 1) {
              e.preventDefault();
              e.stopPropagation();
              selectShapeByIndex(curIdx === -1 ? 0 : curIdx + 1);
            }
          } else if (curIdx > 0) {
            e.preventDefault();
            e.stopPropagation();
            selectShapeByIndex(curIdx - 1);
          }
          return;
        }
        if ((e.key === '[' || e.key === ']') && !e.ctrlKey && !e.metaKey && !e.altKey && state.shapes.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          const curIdx = state.selectedId ? state.shapes.findIndex(s => s.id === state.selectedId) : -1;
          const nextIdx = e.key === ']'
            ? (curIdx === -1 ? 0 : (curIdx + 1) % state.shapes.length)
            : (curIdx === -1 ? state.shapes.length - 1 : (curIdx - 1 + state.shapes.length) % state.shapes.length);
          selectShapeByIndex(nextIdx);
          return;
        }
        if (onCanvas && (e.key === 'Enter' || e.key === ' ') && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const sel = state.selectedId ? state.shapes.find(s => s.id === state.selectedId) : null;
          if (e.key === 'Enter' && sel && sel.type === 'text' && (state.tool === 'select' || state.tool === 'text')) {
            e.preventDefault();
            e.stopPropagation();
            openTextEditor(sel);
            return;
          }
          if (state.tool === 'text') {
            e.preventDefault();
            e.stopPropagation();
            const d = naturalDims();
            openTextEditor({ x: Math.round(d.w / 2), y: Math.round(d.h / 2) });
            return;
          }
          if (state.tool === 'rect' || state.tool === 'ellipse' || state.tool === 'line' || state.tool === 'arrow') {
            e.preventDefault();
            e.stopPropagation();
            const created = createCenteredShape(state.tool, naturalDims(), {
              stroke: state.stroke,
              fill: state.fill,
              strokeWidth: state.strokeWidth
            });
            if (created) {
              state.shapes.push(created);
              state.selectedId = created.id;
              state.history.push(state.shapes);
              markDirty();
              renderSvg();
              updateToolbarState();
              scheduleSave(false);
            }
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (state.tool !== 'select') {
            state.tool = 'select';
            wrap.classList.add('tool-select');
            updateToolbarState();
            renderSvg();
          } else if (state.selectedId) {
            state.selectedId = null;
            renderSvg();
            updateToolbarState();
          } else {
            exitEditMode();
          }
          return;
        }
        if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedId) {
          e.preventDefault();
          e.stopPropagation();
          state.shapes = state.shapes.filter(s => s.id !== state.selectedId);
          state.selectedId = null;
          state.history.push(state.shapes);
          markDirty();
          renderSvg();
          updateToolbarState();
          scheduleSave(false);
          return;
        }
        const keyLower = typeof e.key === 'string' ? e.key.toLowerCase() : '';
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (keyLower === 'z' || e.code === 'KeyZ')) {
          e.preventDefault();
          e.stopPropagation();
          if (state.history.canUndo()) {
            state.shapes = state.history.undo();
            state.selectedId = null;
            markDirty();
            renderSvg();
            updateToolbarState();
            scheduleSave(false);
          }
          return;
        }
        if ((e.ctrlKey || e.metaKey) && ((keyLower === 'y' || e.code === 'KeyY') || (e.shiftKey && (keyLower === 'z' || e.code === 'KeyZ')))) {
          e.preventDefault();
          e.stopPropagation();
          if (state.history.canRedo()) {
            state.shapes = state.history.redo();
            state.selectedId = null;
            markDirty();
            renderSvg();
            updateToolbarState();
            scheduleSave(false);
          }
          return;
        }
        if ((e.ctrlKey || e.metaKey) && (keyLower === 'c' || e.code === 'KeyC')) {
          e.preventDefault();
          e.stopPropagation();
          if (state.selectedId) {
            copySelectedShape();
          } else {
            copyCompositePng();
          }
          return;
        }
        if ((e.ctrlKey || e.metaKey) && (keyLower === 'x' || e.code === 'KeyX') && state.selectedId) {
          e.preventDefault();
          e.stopPropagation();
          cutSelectedShape();
          return;
        }
        if ((e.ctrlKey || e.metaKey) && (keyLower === 'v' || e.code === 'KeyV') && shapeClipboard) {
          e.preventDefault();
          e.stopPropagation();
          pasteShapeFromClipboard();
          return;
        }
        if ((e.ctrlKey || e.metaKey) && (keyLower === 'd' || e.code === 'KeyD') && state.selectedId) {
          e.preventDefault();
          e.stopPropagation();
          const sel = state.shapes.find(s => s.id === state.selectedId);
          if (sel) {
            const dup = moveShape(sel, 16, 16);
            dup.id = nextId();
            state.shapes.push(dup);
            state.selectedId = dup.id;
            state.history.push(state.shapes);
            markDirty();
            renderSvg();
            updateToolbarState();
            scheduleSave(false);
          }
          return;
        }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          if (state.selectedId && e.altKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            e.stopPropagation();
            const step = e.shiftKey ? 10 : 1;
            const dw = e.key === 'ArrowLeft' ? -step : (e.key === 'ArrowRight' ? step : 0);
            const dh = e.key === 'ArrowUp' ? -step : (e.key === 'ArrowDown' ? step : 0);
            nudgeResizeSelected(dw, dh);
            return;
          }
          if (!state.selectedId && !e.altKey && !e.ctrlKey && !e.metaKey && (onCanvas || activeEl === wrap) && state.shapes.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            selectShapeByIndex((e.key === 'ArrowLeft' || e.key === 'ArrowUp') ? state.shapes.length - 1 : 0);
            return;
          }
          if (state.selectedId) {
            e.preventDefault();
            e.stopPropagation();
            const step = e.shiftKey ? 10 : 1;
            const dx = e.key === 'ArrowLeft' ? -step : (e.key === 'ArrowRight' ? step : 0);
            const dy = e.key === 'ArrowUp' ? -step : (e.key === 'ArrowDown' ? step : 0);
            const idx = state.shapes.findIndex(s => s.id === state.selectedId);
            if (idx !== -1) {
              state.shapes[idx] = moveShape(state.shapes[idx], dx, dy);
              state.history.push(state.shapes);
              markDirty();
              renderSvg();
              scheduleSave(false);
            }
          }
        }
      }

      function exitEditMode() {
        if (!state.editing) return;
        if (drag) finalizeDrag(null);
        const committed = state.commitTextEditor ? state.commitTextEditor({ immediate: true }) : null;
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const shouldRestoreFocus = wrap.isConnected && (
          wrap === activeEl ||
          (typeof wrap.contains === 'function' && wrap.contains(activeEl)) ||
          (state.toolbar && typeof state.toolbar.contains === 'function' && state.toolbar.contains(activeEl))
        );
        state.editing = false;
        state.selectedId = null;
        detachEditListeners();
        cachedMetrics = null;
        if (activeEditSession && activeEditSession.exit === exitEditMode) {
          activeEditSession = null;
        }
        wrap.classList.remove('is-editing', 'tool-select');
        if (typeof svg.removeAttribute === 'function') {
          svg.removeAttribute('tabindex');
          svg.removeAttribute('aria-label');
        }
        if (state.toolbar) { state.toolbar.remove(); state.toolbar = null; }
        state.errorEl = null;
        state.errorTextEl = null;
        state.errorReasonEl = null;
        state.retryBtn = null;
        renderSvg();
        if (!committed && (state.dirty || state.pendingSave || state.saveTimer)) {
          scheduleSave(true);
        }
        if (shouldRestoreFocus) focusEl(btnDraw);
      }

      function copySelectedShape() {
        if (!state.selectedId) return false;
        const sel = state.shapes.find(s => s.id === state.selectedId);
        if (!sel) return false;
        shapeClipboard = cloneShape(sel);
        pasteCount = 0;
        if (typeof updateToolbarState === 'function') updateToolbarState();
        if (helpers && typeof helpers.showToast === 'function') helpers.showToast(t('imgDrawShapeCopied'));
        return true;
      }

      function cutSelectedShape() {
        if (!state.selectedId) return false;
        if (!copySelectedShape()) return false;
        state.shapes = state.shapes.filter(s => s.id !== state.selectedId);
        state.selectedId = null;
        state.history.push(state.shapes);
        markDirty();
        renderSvg();
        updateToolbarState();
        scheduleSave(false);
        return true;
      }

      function pasteShapeFromClipboard() {
        if (!shapeClipboard) return false;
        pasteCount++;
        let pasted = moveShape(shapeClipboard, 16 * pasteCount, 16 * pasteCount);
        const dims = naturalDims();
        const b = getShapeBounds(pasted);
        if (dims && dims.w > 0 && dims.h > 0 && b) {
          let shiftX = 0;
          let shiftY = 0;
          if (b.x + b.w > dims.w) shiftX = Math.max(-b.x, dims.w - (b.x + b.w));
          if (b.y + b.h > dims.h) shiftY = Math.max(-b.y, dims.h - (b.y + b.h));
          if (b.x + shiftX < 0) shiftX = -b.x;
          if (b.y + shiftY < 0) shiftY = -b.y;
          if (shiftX !== 0 || shiftY !== 0) {
            pasted = moveShape(pasted, shiftX, shiftY);
          }
        }
        pasted.id = nextId();
        state.shapes.push(pasted);
        state.selectedId = pasted.id;
        state.history.push(state.shapes);
        markDirty();
        renderSvg();
        updateToolbarState();
        scheduleSave(false);
        return true;
      }

      function onEditPaste(e) {
        if (!state.editing || !shapeClipboard || !wrap.isConnected) return;
        const activeEl = document.activeElement;
        const targetEl = e && e.target;
        if (isTextEditorElement(activeEl) || isTextEditorElement(targetEl)) return;
        if (!shouldHandleEditKeyDown(wrap, activeEl) && !shouldHandleEditKeyDown(wrap, targetEl)) return;
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        pasteShapeFromClipboard();
      }
      let drag = null;
      let dragRafId = null;

      function scheduleRaf(cb) {
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          return window.requestAnimationFrame(cb);
        }
        if (typeof global.requestAnimationFrame === 'function') {
          return global.requestAnimationFrame(cb);
        }
        if (typeof requestAnimationFrame === 'function') {
          return requestAnimationFrame(cb);
        }
        return null;
      }

      function cancelDragRaf() {
        if (dragRafId === null) return;
        const id = dragRafId;
        dragRafId = null;
        if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(id);
        } else if (typeof global.cancelAnimationFrame === 'function') {
          global.cancelAnimationFrame(id);
        } else if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(id);
        }
      }

      function resolveDragShapeIndex(activeDrag) {
        if (!activeDrag) return -1;
        if (activeDrag.idx >= 0 && activeDrag.idx < state.shapes.length && state.shapes[activeDrag.idx].id === activeDrag.id) {
          return activeDrag.idx;
        }
        const idx = state.shapes.findIndex(s => s.id === activeDrag.id);
        activeDrag.idx = idx;
        return idx;
      }

      function flushPendingDragFrame() {
        if (!drag) return;
        if (!wrap.isConnected) {
          cleanupDetached();
          return;
        }
        const idx = resolveDragShapeIndex(drag);
        if (idx === -1) return;
        const s = state.shapes[idx];

        if (drag.mode === 'create' && s.type === 'pen') {
          if (!drag.penDirty) return;
          drag.penDirty = false;
          patchActiveShapeNode(s, drag.penPointsStr);
          patchSelectionOverlay(s, {
            x: drag.minX,
            y: drag.minY,
            w: drag.maxX - drag.minX,
            h: drag.maxY - drag.minY
          });
          return;
        }

        const mv = drag.pendingMove;
        if (!mv) return;
        drag.pendingMove = null;
        const pt = toSvgPoint(mv);

        if (drag.mode === 'create') {
          if (s.type === 'rect' || s.type === 'ellipse') {
            const box = computeBoxFromDrag(drag.startX, drag.startY, pt.x, pt.y, {
              square: mv.shiftKey,
              fromCenter: mv.ctrlKey || mv.altKey
            });
            s.x = box.x;
            s.y = box.y;
            s.w = box.w;
            s.h = box.h;
          } else if (s.type === 'line' || s.type === 'arrow') {
            const ln = computeLineFromDrag(drag.startX, drag.startY, pt.x, pt.y, {
              snapAngle: mv.shiftKey,
              fromCenter: mv.ctrlKey || mv.altKey
            });
            s.x1 = ln.x1;
            s.y1 = ln.y1;
            s.x2 = ln.x2;
            s.y2 = ln.y2;
          }
          patchActiveShapeNode(s, null);
          patchSelectionOverlay(s, null);
        } else if (drag.mode === 'move') {
          let dx = pt.x - drag.originX;
          let dy = pt.y - drag.originY;
          if (mv.shiftKey) {
            if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
            else dx = 0;
          }
          drag.dx = dx;
          drag.dy = dy;
          patchMoveTransform(s.id, dx, dy);
        } else if (drag.mode === 'resize') {
          applyResizeInPlace(s, drag.handle, pt.x, pt.y, mv.shiftKey);
          patchActiveShapeNode(s, null);
          patchSelectionOverlay(s, null);
        }
      }

      function onDragRaf() {
        dragRafId = null;
        flushPendingDragFrame();
      }

      function scheduleDragFrame() {
        if (dragRafId !== null) return;
        const id = scheduleRaf(onDragRaf);
        if (id === null) {
          flushPendingDragFrame();
        } else {
          dragRafId = id;
        }
      }

      function finalizeDrag(e) {
        if (!drag) return false;
        if (e && e.pointerId !== undefined) {
          try { svg.releasePointerCapture(e.pointerId); } catch (_) {}
        }
        cancelDragRaf();
        flushPendingDragFrame();
        const activeDrag = drag;
        drag = null;
        if (!activeDrag) return false;
        const idx = resolveDragShapeIndex(activeDrag);
        if (idx !== -1 && activeDrag.mode === 'create') {
          const s = state.shapes[idx];
          const b = getShapeBounds(s);
          if (b.w < 3 && b.h < 3 && (!s.points || s.points.length < 2)) {
            state.shapes.splice(idx, 1);
            state.selectedId = null;
            return false;
          } else {
            state.history.push(state.shapes);
            markDirty();
            return true;
          }
        } else if (idx !== -1 && activeDrag.mode === 'move') {
          if (activeDrag.dx !== 0 || activeDrag.dy !== 0 || activeDrag.duplicated) {
            state.shapes[idx] = moveShape(activeDrag.orig, activeDrag.dx, activeDrag.dy);
            state.history.push(state.shapes);
            markDirty();
            return true;
          }
          return false;
        } else if (idx !== -1 && activeDrag.mode === 'resize') {
          state.history.push(state.shapes);
          markDirty();
          return true;
        }
        return false;
      }

      svg.addEventListener('pointerdown', (e) => {
        if (!state.editing || e.button !== 0) return;
        e.preventDefault();
        focusSvg();
        measureLayoutMetrics();
        const pt = toSvgPoint(e);
        const handleAttr = e.target && e.target.getAttribute && e.target.getAttribute('data-handle');
        if (handleAttr && state.selectedId) {
          const selIdx = state.shapes.findIndex(s => s.id === state.selectedId);
          if (selIdx !== -1) {
            const sel = cloneShape(state.shapes[selIdx]);
            state.shapes[selIdx] = sel;
            drag = { mode: 'resize', id: sel.id, idx: selIdx, handle: handleAttr, pendingMove: null };
            svg.setPointerCapture(e.pointerId);
            return;
          }
        }
        if (state.tool === 'select') {
          let hit = null;
          let hitIdx = -1;
          for (let i = state.shapes.length - 1; i >= 0; i--) {
            if (hitTestShape(state.shapes[i], pt.x, pt.y, 8)) { hit = state.shapes[i]; hitIdx = i; break; }
          }
          let duplicated = false;
          if (hit && e.altKey) {
            const dup = cloneShape(hit);
            dup.id = nextId();
            state.shapes.push(dup);
            hit = dup;
            hitIdx = state.shapes.length - 1;
            duplicated = true;
          }
          state.selectedId = hit ? hit.id : null;
          if (hit) {
            state.stroke = hit.stroke;
            state.fill = hit.fill;
            state.strokeWidth = hit.strokeWidth;
            drag = {
              mode: 'move',
              id: hit.id,
              idx: hitIdx,
              originX: pt.x,
              originY: pt.y,
              orig: cloneShape(hit),
              dx: 0,
              dy: 0,
              duplicated: duplicated,
              pendingMove: null
            };
            svg.setPointerCapture(e.pointerId);
          }
          renderSvg();
          updateToolbarState();
          return;
        }
        if (state.tool === 'text') {
          openTextEditor({ x: pt.x, y: pt.y });
          return;
        }
        let draft = null;
        if (state.tool === 'rect' || state.tool === 'ellipse') {
          draft = normalizeShape({ type: state.tool, x: pt.x, y: pt.y, w: 0, h: 0, stroke: state.stroke, fill: state.fill, strokeWidth: state.strokeWidth });
        } else if (state.tool === 'line' || state.tool === 'arrow') {
          draft = normalizeShape({ type: state.tool, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y, stroke: state.stroke, fill: state.fill, strokeWidth: state.strokeWidth });
        } else if (state.tool === 'pen') {
          draft = normalizeShape({ type: 'pen', points: [[pt.x, pt.y]], stroke: state.stroke, fill: 'transparent', strokeWidth: state.strokeWidth });
        }
        if (draft) {
          state.shapes.push(draft);
          state.selectedId = draft.id;
          drag = {
            mode: 'create',
            id: draft.id,
            idx: state.shapes.length - 1,
            startX: pt.x,
            startY: pt.y,
            pendingMove: null,
            penPointsStr: draft.type === 'pen' ? (pt.x.toFixed(1) + ',' + pt.y.toFixed(1)) : null,
            penDirty: false,
            minX: pt.x,
            minY: pt.y,
            maxX: pt.x,
            maxY: pt.y
          };
          svg.setPointerCapture(e.pointerId);
          renderSvg();
        }
      });

      svg.addEventListener('pointermove', (e) => {
        if (!drag) return;
        if (!wrap.isConnected) {
          cleanupDetached();
          return;
        }
        if (drag.mode === 'create' && drag.penPointsStr !== null) {
          const idx = resolveDragShapeIndex(drag);
          if (idx === -1) return;
          const s = state.shapes[idx];
          const pt = toSvgPoint(e);
          const last = s.points[s.points.length - 1];
          if (!last || Math.hypot(pt.x - last[0], pt.y - last[1]) >= 2) {
            s.points.push([pt.x, pt.y]);
            drag.penPointsStr += ' ' + pt.x.toFixed(1) + ',' + pt.y.toFixed(1);
            if (pt.x < drag.minX) drag.minX = pt.x;
            if (pt.y < drag.minY) drag.minY = pt.y;
            if (pt.x > drag.maxX) drag.maxX = pt.x;
            if (pt.y > drag.maxY) drag.maxY = pt.y;
            drag.penDirty = true;
            scheduleDragFrame();
          }
          return;
        }
        drag.pendingMove = {
          clientX: e.clientX,
          clientY: e.clientY,
          shiftKey: !!e.shiftKey,
          ctrlKey: !!e.ctrlKey,
          altKey: !!e.altKey
        };
        scheduleDragFrame();
      });

      svg.addEventListener('pointerup', (e) => {
        if (!drag) return;
        const mutated = finalizeDrag(e);
        renderSvg();
        updateToolbarState();
        if (mutated) scheduleSave(false);
      });

      svg.addEventListener('pointercancel', (e) => {
        if (!drag) return;
        const mutated = finalizeDrag(e);
        renderSvg();
        updateToolbarState();
        if (mutated) scheduleSave(false);
      });

      svg.addEventListener('dblclick', (e) => {
        if (!state.editing) return;
        const pt = toSvgPoint(e);
        for (let i = state.shapes.length - 1; i >= 0; i--) {
          if (state.shapes[i].type === 'text' && hitTestShape(state.shapes[i], pt.x, pt.y, 8)) {
            openTextEditor(state.shapes[i]);
            return;
          }
        }
      });

      if (canDraw) {
        btnDraw.addEventListener('click', enterEditMode);
      }
      btnCopy.addEventListener('click', copyCompositePng);

      if (img.complete) syncViewBox();
      else img.addEventListener('load', syncViewBox, { once: true });

      function loadDrawing() {
        if (!canDraw || !helpers || typeof helpers.loadImageDrawing !== 'function') {
          state.loadStatus = 'loaded';
          clearLoadError();
          return Promise.resolve(true);
        }
        const seq = ++state.loadSeq;
        state.loadStatus = 'loading';
        if (state.retryBtn && state.loadError !== null) state.retryBtn.disabled = true;
        let p;
        try {
          p = Promise.resolve(helpers.loadImageDrawing(localPath, originNoteDir));
        } catch (syncErr) {
          p = Promise.reject(syncErr);
        }
        return p.then((jsonStr) => {
          if (seq !== state.loadSeq || wrap.isConnected === false) return false;
          state.loadStatus = 'loaded';
          clearLoadError();
          const parsed = jsonStr ? parseDrawing(jsonStr) : { shapes: [] };
          let mergedWithLocal = false;
          if (parsed.shapes.length > 0) {
            if (state.dirty || state.shapes.length > 0) {
              state.shapes = mergeLoadedShapes(parsed.shapes, state.shapes);
              state.history.prependBase(parsed.shapes);
              mergedWithLocal = true;
            } else {
              state.shapes = parsed.shapes;
              state.history = createHistory(parsed.shapes);
            }
            renderSvg();
            updateToolbarState();
          }
          if (!drag && (state.pendingSave || mergedWithLocal)) {
            scheduleSave(true);
          }
          return true;
        }).catch((err) => {
          if (seq !== state.loadSeq || wrap.isConnected === false) return false;
          state.loadStatus = 'failed';
          setLoadError(extractSaveErrorReason(err));
          return false;
        });
      }

      if (hasLoader) {
        loadDrawing();
      }
    });
  }

  function pruneDetachedControllers(flushedWraps, promises) {
    activeControllers.forEach((ctrl) => {
      if (!ctrl || !ctrl.wrap) {
        activeControllers.delete(ctrl);
        return;
      }
      if (ctrl.wrap.isConnected === false) {
        if (!flushedWraps || !flushedWraps.has(ctrl.wrap)) {
          const p = ctrl.flush();
          if (p && promises) promises.push(p);
        }
        if (typeof ctrl.cleanup === 'function') {
          ctrl.cleanup();
        }
        activeControllers.delete(ctrl);
      }
    });
  }

  function flushActiveDrawings(root) {
    const promises = [];
    const flushedWraps = new Set();
    if (root && typeof root.querySelectorAll === 'function') {
      if (root.classList && root.classList.contains('img-draw-wrap') && typeof root._imgDrawFlush === 'function') {
        flushedWraps.add(root);
        const p = root._imgDrawFlush();
        if (p) promises.push(p);
      }
      const wraps = root.querySelectorAll('.img-draw-wrap');
      for (let i = 0; i < wraps.length; i++) {
        const w = wraps[i];
        if (!flushedWraps.has(w) && typeof w._imgDrawFlush === 'function') {
          flushedWraps.add(w);
          const p = w._imgDrawFlush();
          if (p) promises.push(p);
        }
      }
      pruneDetachedControllers(flushedWraps, promises);
      return promises.length > 0 ? Promise.all(promises) : Promise.resolve([]);
    }
    activeControllers.forEach((ctrl) => {
      if (!ctrl || !ctrl.wrap) {
        activeControllers.delete(ctrl);
        return;
      }
      if (ctrl.wrap.isConnected !== false) {
        flushedWraps.add(ctrl.wrap);
        const p = ctrl.flush();
        if (p) promises.push(p);
      }
    });
    pruneDetachedControllers(flushedWraps, promises);
    return promises.length > 0 ? Promise.all(promises) : Promise.resolve([]);
  }

  function isNodeWithinRoot(node, root) {
    if (!node || !root) return false;
    if (node === root) return true;
    if (typeof root.contains === 'function') return root.contains(node);
    let cur = node.parentNode;
    while (cur) {
      if (cur === root) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  function exitActiveSession(root) {
    if (!activeEditSession || typeof activeEditSession.exit !== 'function') return false;
    if (root && !isNodeWithinRoot(activeEditSession.wrap, root)) return false;
    const exit = activeEditSession.exit;
    exit();
    return true;
  }

  const api = {
    isPersistableLocalImagePath: isPersistableLocalImagePath,
    computeBlockArrowPoints: computeBlockArrowPoints,
    constrainLinePoint: constrainLinePoint,
    computeBoxFromDrag: computeBoxFromDrag,
    computeLineFromDrag: computeLineFromDrag,
    normalizeShape: normalizeShape,
    serializeDrawing: serializeDrawing,
    parseDrawing: parseDrawing,
    getShapeBounds: getShapeBounds,
    hitTestShape: hitTestShape,
    moveShape: moveShape,
    resizeShape: resizeShape,
    nudgeResizeShape: nudgeResizeShape,
    createCenteredShape: createCenteredShape,
    createHistory: createHistory,
    renderShapesToCanvas: renderShapesToCanvas,
    shouldHandleEditKeyDown: shouldHandleEditKeyDown,
    enhancePreviewImages: enhancePreviewImages,
    exitActiveSession: exitActiveSession,
    flushActiveDrawings: flushActiveDrawings,
    _getActiveControllerCount: function () { return activeControllers.size; }
  };

  global.ImageDraw = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
