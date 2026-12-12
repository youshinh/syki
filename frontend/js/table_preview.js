// On-demand CSV / TSV table preview with Excel-style (A,B,C... / 1,2,3...) headers,
// subtle alternating column tinting, and resizable column widths.
// Loaded lazily only when a .csv or .tsv preview is opened so startup speed and idle memory stay untouched.
(function (global) {
  'use strict';

  const DEFAULT_CHUNK_ROWS = 500;
  const MAX_COLS = 256;
  const MIN_COL_WIDTH = 36;
  const DEFAULT_MIN_INIT_WIDTH = 56;
  const DEFAULT_MAX_INIT_WIDTH = 260;
  const DEFAULT_MAX_FIT_WIDTH = 480;
  const ROWNUM_COL_WIDTH = 52;
  const KEYBOARD_RESIZE_STEP = 16;
  const KEYBOARD_RESIZE_SHIFT_STEP = 48;
  const POINTER_CLICK_THRESHOLD = 4;
  const CLICK_WIDTH_PRESETS = [80, 140, 220, 320, DEFAULT_MAX_FIT_WIDTH];

  // Per-tab/path column widths kept only for the current session.
  const sessionWidthStore = new Map();

  function tpPhrase(key, fallback, vars) {
    let text = fallback;
    try {
      const targetDoc = typeof document !== 'undefined' ? document : global.document;
      const lang = targetDoc && targetDoc.documentElement && targetDoc.documentElement.lang === 'ja' ? 'ja' : 'en';
      const dict = typeof I18N !== 'undefined' ? I18N : global.I18N;
      if (dict && dict[lang] && dict[lang][key]) text = dict[lang][key];
    } catch (_) { /* keep the English default */ }
    if (vars && typeof vars === 'object') {
      text = String(text).replace(/\{(\w+)\}/g, (m, k) => (
        Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m
      ));
    }
    return text;
  }

  function nextPresetWidth(currentWidth, reverse) {
    const cur = Number.isFinite(currentWidth) ? currentWidth : DEFAULT_MIN_INIT_WIDTH;
    if (reverse) {
      for (let i = CLICK_WIDTH_PRESETS.length - 1; i >= 0; i--) {
        if (CLICK_WIDTH_PRESETS[i] < cur) return CLICK_WIDTH_PRESETS[i];
      }
      return CLICK_WIDTH_PRESETS[CLICK_WIDTH_PRESETS.length - 1];
    }
    for (let i = 0; i < CLICK_WIDTH_PRESETS.length; i++) {
      if (CLICK_WIDTH_PRESETS[i] > cur) return CLICK_WIDTH_PRESETS[i];
    }
    return CLICK_WIDTH_PRESETS[0];
  }

  function detectDelimiter(filePath) {
    const p = String(filePath || '').trim().toLowerCase();
    if (p.endsWith('.tsv')) return '\t';
    if (p.endsWith('.csv')) return ',';
    return null;
  }

  function isTableDocument(filePath) {
    return detectDelimiter(filePath) !== null;
  }

  // Convert 0-based column index to Excel-style column label: 0 -> A, 25 -> Z, 26 -> AA.
  function columnLabel(index) {
    let n = Number(index);
    if (!Number.isFinite(n) || n < 0) return '';
    n = Math.floor(n);
    let label = '';
    while (n >= 0) {
      label = String.fromCharCode(65 + (n % 26)) + label;
      n = Math.floor(n / 26) - 1;
    }
    return label;
  }

  // RFC 4180 style streaming parser with row-limit short-circuiting for low memory & fast first paint.
  function parseDelimited(text, delimiter, opts) {
    const src = String(text || '');
    const delim = delimiter === '\t' ? '\t' : ',';
    const o = opts || {};
    const startOffset = Number.isFinite(o.startOffset) && o.startOffset > 0 ? o.startOffset : 0;
    const maxRows = Number.isFinite(o.maxRows) && o.maxRows > 0 ? o.maxRows : DEFAULT_CHUNK_ROWS;
    const maxCols = Number.isFinite(o.maxCols) && o.maxCols > 0 ? o.maxCols : MAX_COLS;

    let i = startOffset;
    const len = src.length;
    if (i === 0 && len > 0 && src.charCodeAt(0) === 0xFEFF) {
      i = 1; // Strip UTF-8 BOM
    }

    const rows = [];
    let maxColSeen = 1;

    while (i < len && rows.length < maxRows) {
      const row = [];
      while (true) {
        let cell = '';
        if (i < len && src[i] === '"') {
          i++; // skip opening quote
          let start = i;
          let closed = false;
          while (i < len) {
            if (src[i] === '"') {
              if (i + 1 < len && src[i + 1] === '"') {
                cell += src.slice(start, i) + '"';
                i += 2;
                start = i;
              } else {
                cell += src.slice(start, i);
                i++; // skip closing quote
                closed = true;
                break;
              }
            } else {
              i++;
            }
          }
          if (!closed) {
            cell += src.slice(start, i);
          }
          // Skip any characters after closing quote until delimiter or EOL
          while (i < len && src[i] !== delim && src[i] !== '\n' && src[i] !== '\r') {
            i++;
          }
        } else {
          const start = i;
          while (i < len && src[i] !== delim && src[i] !== '\n' && src[i] !== '\r') {
            i++;
          }
          cell = src.slice(start, i);
        }

        if (row.length < maxCols) {
          row.push(cell);
        }

        if (i < len && src[i] === delim) {
          i++; // next cell in same row
          continue;
        }
        if (i < len && src[i] === '\r') {
          i++;
          if (i < len && src[i] === '\n') i++;
        } else if (i < len && src[i] === '\n') {
          i++;
        }
        break;
      }

      if (row.length > maxColSeen) maxColSeen = row.length;
      rows.push(row);
    }

    // Handle trailing empty file gracefully
    if (startOffset === 0 && rows.length === 0) {
      rows.push(['']);
    }

    const truncated = i < len;
    return {
      rows,
      colCount: maxColSeen,
      truncated,
      nextOffset: i,
      totalChars: len
    };
  }

  function visualCharUnits(str) {
    let units = 0;
    const s = String(str || '');
    const limit = Math.min(s.length, 80);
    for (let i = 0; i < limit; i++) {
      const code = s.charCodeAt(i);
      // Full-width / CJK rough heuristic
      units += code > 0x2E7F ? 1.85 : 1;
    }
    return units;
  }

  function computeInitialWidths(rows, colCount, opts) {
    const o = opts || {};
    const minW = o.minWidth || DEFAULT_MIN_INIT_WIDTH;
    const maxW = o.maxWidth || DEFAULT_MAX_INIT_WIDTH;
    const sampleRows = Math.min(rows.length, 60);
    const widths = new Array(colCount);

    for (let c = 0; c < colCount; c++) {
      let maxUnits = visualCharUnits(columnLabel(c)) + 2;
      for (let r = 0; r < sampleRows; r++) {
        const val = rows[r] && rows[r][c] !== undefined ? rows[r][c] : '';
        // Only consider first line of multi-line cells for initial width
        const nl = val.indexOf('\n');
        const firstLine = nl >= 0 ? val.slice(0, nl) : val;
        const u = visualCharUnits(firstLine);
        if (u > maxUnits) maxUnits = u;
      }
      const px = Math.round(maxUnits * 8.5 + 24);
      widths[c] = Math.max(minW, Math.min(maxW, px));
    }
    return widths;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildRowsHtml(rows, colCount, startRowNumber) {
    const out = new Array(rows.length);
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const cells = new Array(colCount + 1);
      cells[0] = `<th class="tp-row-hdr" scope="row">${startRowNumber + r}</th>`;
      for (let c = 0; c < colCount; c++) {
        const val = row && c < row.length ? row[c] : '';
        const parityClass = c % 2 === 0 ? 'tp-col-even' : 'tp-col-odd';
        cells[c + 1] = `<td class="${parityClass}">${escapeHtml(val)}</td>`;
      }
      out[r] = `<tr>${cells.join('')}</tr>`;
    }
    return out.join('');
  }

  function getStoreKey(tabObj) {
    if (tabObj && tabObj.id) return String(tabObj.id);
    if (tabObj && tabObj.path) return String(tabObj.path);
    return '__default__';
  }

  function resolveWidths(storeKey, rows, colCount) {
    const initial = computeInitialWidths(rows, colCount);
    const saved = sessionWidthStore.get(storeKey);
    if (!saved || !Array.isArray(saved)) return initial;
    for (let c = 0; c < colCount; c++) {
      if (Number.isFinite(saved[c]) && saved[c] >= MIN_COL_WIDTH) {
        initial[c] = saved[c];
      }
    }
    return initial;
  }

  function syncColGroup(colgroupEl, widths) {
    if (!colgroupEl) return;
    const cols = colgroupEl.children;
    // cols[0] is row number column; data cols start at index 1
    while (cols.length - 1 < widths.length) {
      const col = document.createElement('col');
      colgroupEl.appendChild(col);
    }
    for (let c = 0; c < widths.length; c++) {
      cols[c + 1].style.width = widths[c] + 'px';
    }
  }

  function buildResizerHtml(colIdx, width) {
    const colLbl = columnLabel(colIdx);
    const curW = Math.max(MIN_COL_WIDTH, Math.round(Number.isFinite(width) ? width : DEFAULT_MIN_INIT_WIDTH));
    const maxW = Math.max(DEFAULT_MAX_FIT_WIDTH, curW);
    const ariaLabel = tpPhrase('tablePreviewResizeCol', 'Resize column {col}', { col: colLbl });
    const title = tpPhrase(
      'tablePreviewResizeHint',
      'Drag, click, or use arrow keys to resize / Double-click or press Enter to fit'
    );
    return (
      `<span class="tp-resizer" data-col="${colIdx}" role="separator" aria-orientation="vertical" tabindex="0"` +
      ` aria-label="${escapeHtml(ariaLabel)}" aria-valuemin="${MIN_COL_WIDTH}" aria-valuemax="${maxW}"` +
      ` aria-valuenow="${curW}" title="${escapeHtml(title)}"></span>`
    );
  }

  function syncHeaderCols(theadRow, colCount, widths) {
    if (!theadRow) return;
    const existing = theadRow.children.length - 1;
    for (let c = existing; c < colCount; c++) {
      const th = document.createElement('th');
      const parityClass = c % 2 === 0 ? 'tp-col-even' : 'tp-col-odd';
      th.className = `tp-col-hdr ${parityClass}`;
      th.setAttribute('scope', 'col');
      th.dataset.col = String(c);
      const colW = widths && Number.isFinite(widths[c]) ? widths[c] : DEFAULT_MIN_INIT_WIDTH;
      th.innerHTML = `<span class="tp-col-label">${columnLabel(c)}</span>${buildResizerHtml(c, colW)}`;
      theadRow.appendChild(th);
    }
  }

  function applyColumnWidth(state, colIdx, width, resizerEl, persist) {
    const colEl = state.colgroupEl && state.colgroupEl.children[colIdx + 1];
    if (!colEl) return null;
    const nextW = Math.max(MIN_COL_WIDTH, Math.round(width));
    state.widths[colIdx] = nextW;
    colEl.style.width = nextW + 'px';
    const resizer = resizerEl || (state.theadRow && state.theadRow.querySelector && state.theadRow.querySelector(`.tp-resizer[data-col="${colIdx}"]`));
    if (resizer && typeof resizer.setAttribute === 'function') {
      resizer.setAttribute('aria-valuenow', String(nextW));
      resizer.setAttribute('aria-valuemax', String(Math.max(DEFAULT_MAX_FIT_WIDTH, nextW)));
    }
    if (persist !== false) {
      sessionWidthStore.set(state.storeKey, state.widths.slice());
    }
    return nextW;
  }

  function autoFitColumn(state, colIdx, resizerEl) {
    const colEl = state.colgroupEl && state.colgroupEl.children[colIdx + 1];
    if (!colEl || !state.tbodyEl) return null;

    let maxUnits = visualCharUnits(columnLabel(colIdx)) + 2;
    const trs = state.tbodyEl.rows;
    const inspectLimit = Math.min(trs.length, 300);
    for (let r = 0; r < inspectLimit; r++) {
      const cell = trs[r].cells[colIdx + 1];
      if (!cell) continue;
      const u = visualCharUnits(cell.textContent || '');
      if (u > maxUnits) maxUnits = u;
    }
    const fitW = Math.max(MIN_COL_WIDTH, Math.min(DEFAULT_MAX_FIT_WIDTH, Math.round(maxUnits * 8.5 + 28)));
    return applyColumnWidth(state, colIdx, fitW, resizerEl, true);
  }

  function attachInteractionHandlers(wrap, state, targetPane) {
    const scrollEl = wrap.querySelector('.tp-scroll');
    const moreBtn = wrap.querySelector('.tp-more-btn');

    if (moreBtn) {
      moreBtn.addEventListener('click', () => {
        if (!state.truncated) return;
        const next = parseDelimited(state.rawText, state.delimiter, {
          startOffset: state.nextOffset,
          maxRows: DEFAULT_CHUNK_ROWS,
          maxCols: MAX_COLS
        });
        const prevCount = state.loadedRows;
        state.loadedRows += next.rows.length;
        state.nextOffset = next.nextOffset;
        state.truncated = next.truncated;

        if (next.colCount > state.colCount) {
          const oldCount = state.colCount;
          state.colCount = next.colCount;
          const extraWidths = computeInitialWidths(next.rows, next.colCount);
          for (let c = oldCount; c < next.colCount; c++) {
            state.widths[c] = extraWidths[c];
          }
          syncColGroup(state.colgroupEl, state.widths);
          syncHeaderCols(state.theadRow, state.colCount, state.widths);
          const existingRows = state.tbodyEl && state.tbodyEl.rows;
          if (existingRows) {
            for (let r = 0; r < existingRows.length; r++) {
              const tr = existingRows[r];
              for (let c = oldCount; c < state.colCount; c++) {
                const td = document.createElement('td');
                td.className = (c % 2 === 0) ? 'tp-col-even' : 'tp-col-odd';
                tr.appendChild(td);
              }
            }
          }
        }

        state.tbodyEl.insertAdjacentHTML('beforeend', buildRowsHtml(next.rows, state.colCount, prevCount + 1));
        if (!state.truncated) {
          const moreBar = wrap.querySelector('.tp-more-bar');
          if (moreBar) moreBar.remove();
        }
      });
    }

    if (!scrollEl) return;

    // Event delegation: pointer drag and single-pointer click resize for all column resizers
    scrollEl.addEventListener('pointerdown', (e) => {
      if (typeof e.button === 'number' && e.button !== 0) return;
      const resizer = e.target && e.target.closest ? e.target.closest('.tp-resizer') : null;
      if (!resizer) return;
      e.preventDefault();
      e.stopPropagation();

      const colIdx = Number(resizer.dataset.col);
      if (!Number.isFinite(colIdx) || colIdx < 0) return;
      const colEl = state.colgroupEl && state.colgroupEl.children[colIdx + 1];
      if (!colEl) return;

      const startX = Number.isFinite(e.clientX) ? e.clientX : 0;
      const startY = Number.isFinite(e.clientY) ? e.clientY : 0;
      const startWidth = state.widths[colIdx] || (colEl.getBoundingClientRect ? colEl.getBoundingClientRect().width : 0) || 100;
      let maxTravel = 0;
      let didDrag = false;

      resizer.classList.add('tp-resizing');
      targetPane.classList.add('tp-is-resizing');

      const onMove = (moveEv) => {
        const curX = Number.isFinite(moveEv.clientX) ? moveEv.clientX : startX;
        const curY = Number.isFinite(moveEv.clientY) ? moveEv.clientY : startY;
        const dx = curX - startX;
        const dy = curY - startY;
        const travel = Math.max(Math.abs(dx), Math.abs(dy));
        if (travel > maxTravel) maxTravel = travel;
        if (maxTravel < POINTER_CLICK_THRESHOLD) return;
        didDrag = true;
        applyColumnWidth(state, colIdx, startWidth + dx, resizer, false);
      };

      const onEnd = (endEv) => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onEnd);
        document.removeEventListener('pointercancel', onEnd);
        resizer.classList.remove('tp-resizing');
        targetPane.classList.remove('tp-is-resizing');

        if (endEv && endEv.type === 'pointercancel') {
          if (didDrag) {
            sessionWidthStore.set(state.storeKey, state.widths.slice());
          }
          return;
        }

        const endX = endEv && Number.isFinite(endEv.clientX) ? endEv.clientX : startX;
        const endY = endEv && Number.isFinite(endEv.clientY) ? endEv.clientY : startY;
        const finalTravel = Math.max(maxTravel, Math.abs(endX - startX), Math.abs(endY - startY));

        if (!didDrag && finalTravel < POINTER_CLICK_THRESHOLD) {
          const detail = (endEv && typeof endEv.detail === 'number')
            ? endEv.detail
            : (typeof e.detail === 'number' ? e.detail : 1);
          if (detail < 2) {
            const reverse = !!((endEv && endEv.shiftKey) || e.shiftKey);
            const nextW = nextPresetWidth(startWidth, reverse);
            applyColumnWidth(state, colIdx, nextW, resizer, true);
          }
          return;
        }

        sessionWidthStore.set(state.storeKey, state.widths.slice());
      };

      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onEnd);
      document.addEventListener('pointercancel', onEnd);
    });

    // Keyboard resize (ArrowLeft/ArrowRight, Shift for larger step, Enter/Space to auto-fit)
    scrollEl.addEventListener('keydown', (e) => {
      const resizer = e.target && e.target.closest ? e.target.closest('.tp-resizer') : null;
      if (!resizer) return;
      const colIdx = Number(resizer.dataset.col);
      if (!Number.isFinite(colIdx) || colIdx < 0) return;

      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        const colEl = state.colgroupEl && state.colgroupEl.children[colIdx + 1];
        if (!colEl) return;
        const currentW = state.widths[colIdx] || (colEl.getBoundingClientRect ? colEl.getBoundingClientRect().width : 0) || 100;
        const step = e.shiftKey ? KEYBOARD_RESIZE_SHIFT_STEP : KEYBOARD_RESIZE_STEP;
        const delta = e.key === 'ArrowRight' ? step : -step;
        applyColumnWidth(state, colIdx, currentW + delta, resizer, true);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        autoFitColumn(state, colIdx, resizer);
      }
    });

    // Double-click resizer to auto-fit column width based on rendered cells
    scrollEl.addEventListener('dblclick', (e) => {
      const resizer = e.target && e.target.closest ? e.target.closest('.tp-resizer') : null;
      if (!resizer) return;
      e.preventDefault();
      const colIdx = Number(resizer.dataset.col);
      if (!Number.isFinite(colIdx) || colIdx < 0) return;
      autoFitColumn(state, colIdx, resizer);
    });
  }

  function renderTablePreview(rawContent, targetPane, tabObj) {
    if (!targetPane || typeof document === 'undefined') return;
    const filePath = (tabObj && (tabObj.path || tabObj.title)) || '';
    const delimiter = detectDelimiter(filePath) || ',';
    const formatLabel = delimiter === '\t' ? 'TSV' : 'CSV';
    const text = rawContent || '';
    const parsed = parseDelimited(text, delimiter, { maxRows: DEFAULT_CHUNK_ROWS, maxCols: MAX_COLS });
    const storeKey = getStoreKey(tabObj);
    const widths = resolveWidths(storeKey, parsed.rows, parsed.colCount);

    targetPane.classList.remove('html-mode');
    targetPane.classList.add('table-mode');

    const regionLabel = tpPhrase('tablePreviewRegion', '{format} table preview', { format: formatLabel });
    const rowNumLabel = tpPhrase('tablePreviewRowNumber', 'Row number');

    const colTags = [`<col class="tp-col-rownum" style="width:${ROWNUM_COL_WIDTH}px;">`];
    const headTags = [`<th class="tp-corner" scope="col"><span class="visually-hidden">${escapeHtml(rowNumLabel)}</span></th>`];
    for (let c = 0; c < parsed.colCount; c++) {
      const parityClass = c % 2 === 0 ? 'tp-col-even' : 'tp-col-odd';
      colTags.push(`<col style="width:${widths[c]}px;">`);
      headTags.push(
        `<th class="tp-col-hdr ${parityClass}" scope="col" data-col="${c}">` +
        `<span class="tp-col-label">${columnLabel(c)}</span>` +
        buildResizerHtml(c, widths[c]) +
        `</th>`
      );
    }

    const bodyHtml = buildRowsHtml(parsed.rows, parsed.colCount, 1);
    const moreHtml = parsed.truncated
      ? `<div class="tp-more-bar"><button type="button" class="tp-more-btn">Load next ${DEFAULT_CHUNK_ROWS} rows</button></div>`
      : '';

    targetPane.innerHTML =
      `<div class="tp-wrap">` +
        `<div class="tp-scroll" tabindex="0" role="region" aria-label="${escapeHtml(regionLabel)}">` +
          `<table class="tp-table">` +
            `<colgroup>${colTags.join('')}</colgroup>` +
            `<thead><tr>${headTags.join('')}</tr></thead>` +
            `<tbody>${bodyHtml}</tbody>` +
          `</table>` +
          moreHtml +
        `</div>` +
      `</div>`;

    const wrap = targetPane.firstElementChild;
    const state = {
      storeKey,
      delimiter,
      rawText: text,
      allRows: parsed.rows,
      loadedRows: parsed.rows.length,
      colCount: parsed.colCount,
      nextOffset: parsed.nextOffset,
      truncated: parsed.truncated,
      widths,
      colgroupEl: wrap.querySelector('colgroup'),
      theadRow: wrap.querySelector('thead tr'),
      tbodyEl: wrap.querySelector('tbody')
    };

    attachInteractionHandlers(wrap, state, targetPane);
  }

  const api = {
    detectDelimiter,
    isTableDocument,
    columnLabel,
    parseDelimited,
    computeInitialWidths,
    buildRowsHtml,
    renderTablePreview,
    _sessionWidthStore: sessionWidthStore
  };

  global.TablePreview = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
