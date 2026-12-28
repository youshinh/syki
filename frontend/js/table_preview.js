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

  // Per-tab/path column widths kept only for the current session.
  const sessionWidthStore = new Map();
  // Active table state keyed by target pane element for print-time expansion/restore.
  const paneStateStore = new WeakMap();

  function detectDelimiter(filePath) {
    const p = String(filePath || '').trim().toLowerCase();
    if (p.endsWith('.tsv')) return '\t';
    if (p.endsWith('.csv')) return ',';
    return null;
  }

  function isTableDocument(filePath) {
    return detectDelimiter(filePath) !== null;
  }

  function getPlatform() {
    return (global && global.SykiPlatform)
      || (typeof require === 'function' && typeof module !== 'undefined' && module.exports ? require('./platform.js') : null);
  }

  // Convert 0-based column index to Excel-style column label: 0 -> A, 25 -> Z, 26 -> AA.
  function columnLabel(index) {
    const plat = getPlatform();
    return plat && typeof plat.toBase26Label === 'function' ? plat.toBase26Label(index) : '';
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
    const plat = getPlatform();
    if (plat && typeof plat.escapeHtml === 'function') return plat.escapeHtml(s);
    return s == null ? '' : String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function translateText(key, fallback, params) {
    const i18n = global && global.SykiI18n;
    if (i18n && typeof i18n.translate === 'function') {
      return i18n.translate(key, { fallback, params });
    }
    let out = String(fallback != null ? fallback : key);
    if (params && typeof params === 'object') {
      const keys = Object.keys(params);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (params[k] === undefined) continue;
        out = out.split('{' + k + '}').join(String(params[k]));
      }
    }
    return out;
  }

  function getResizerTitle() {
    return translateText('tablePreviewResizerTitle', 'Drag to resize / Double-click to fit');
  }

  function getLoadMoreRowsLabel() {
    return translateText('tablePreviewLoadMoreRows', 'Load next {count} rows', { count: DEFAULT_CHUNK_ROWS });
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

  function syncHeaderCols(theadRow, colCount) {
    if (!theadRow) return;
    const existing = theadRow.children.length - 1;
    const resizerTitle = escapeHtml(getResizerTitle());
    for (let c = existing; c < colCount; c++) {
      const th = document.createElement('th');
      const parityClass = c % 2 === 0 ? 'tp-col-even' : 'tp-col-odd';
      th.className = `tp-col-hdr ${parityClass}`;
      th.setAttribute('scope', 'col');
      th.dataset.col = String(c);
      th.innerHTML = `<span class="tp-col-label">${columnLabel(c)}</span><span class="tp-resizer" data-col="${c}" data-i18n-title="tablePreviewResizerTitle" title="${resizerTitle}"></span>`;
      theadRow.appendChild(th);
    }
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

        expandTableColumns(state, next);

        state.tbodyEl.insertAdjacentHTML('beforeend', buildRowsHtml(next.rows, state.colCount, prevCount + 1));
        if (!state.truncated) {
          const moreBar = wrap.querySelector('.tp-more-bar');
          if (moreBar) moreBar.remove();
        }
      });
    }

    if (!scrollEl) return;

    // Event delegation: single pointerdown listener for all column resizers
    scrollEl.addEventListener('pointerdown', (e) => {
      const resizer = e.target.closest('.tp-resizer');
      if (!resizer) return;
      e.preventDefault();
      e.stopPropagation();

      const colIdx = Number(resizer.dataset.col);
      if (!Number.isFinite(colIdx) || colIdx < 0) return;
      const colEl = state.colgroupEl && state.colgroupEl.children[colIdx + 1];
      if (!colEl) return;

      const startX = e.clientX;
      const startWidth = state.widths[colIdx] || colEl.getBoundingClientRect().width || 100;
      resizer.classList.add('tp-resizing');
      targetPane.classList.add('tp-is-resizing');

      const onMove = (moveEv) => {
        const dx = moveEv.clientX - startX;
        const nextW = Math.max(MIN_COL_WIDTH, Math.round(startWidth + dx));
        state.widths[colIdx] = nextW;
        colEl.style.width = nextW + 'px';
      };

      const onEnd = () => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onEnd);
        document.removeEventListener('pointercancel', onEnd);
        resizer.classList.remove('tp-resizing');
        targetPane.classList.remove('tp-is-resizing');
        sessionWidthStore.set(state.storeKey, state.widths.slice());
      };

      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onEnd);
      document.addEventListener('pointercancel', onEnd);
    });

    // Double-click resizer to auto-fit column width based on rendered cells
    scrollEl.addEventListener('dblclick', (e) => {
      const resizer = e.target.closest('.tp-resizer');
      if (!resizer) return;
      e.preventDefault();
      const colIdx = Number(resizer.dataset.col);
      if (!Number.isFinite(colIdx) || colIdx < 0) return;
      const colEl = state.colgroupEl && state.colgroupEl.children[colIdx + 1];
      if (!colEl || !state.tbodyEl) return;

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
      state.widths[colIdx] = fitW;
      colEl.style.width = fitW + 'px';
      sessionWidthStore.set(state.storeKey, state.widths.slice());
    });
  }

  function renderTablePreview(rawContent, targetPane, tabObj) {
    if (!targetPane || typeof document === 'undefined') return;
    const filePath = (tabObj && (tabObj.path || tabObj.title)) || '';
    const delimiter = detectDelimiter(filePath) || ',';
    const text = rawContent || '';
    const parsed = parseDelimited(text, delimiter, { maxRows: DEFAULT_CHUNK_ROWS, maxCols: MAX_COLS });
    const storeKey = getStoreKey(tabObj);
    const widths = resolveWidths(storeKey, parsed.rows, parsed.colCount);

    targetPane.classList.remove('html-mode');
    targetPane.classList.add('table-mode');

    const colTags = [`<col class="tp-col-rownum" style="width:${ROWNUM_COL_WIDTH}px;">`];
    const headTags = ['<th class="tp-corner" scope="col"></th>'];
    const resizerTitle = escapeHtml(getResizerTitle());
    for (let c = 0; c < parsed.colCount; c++) {
      const parityClass = c % 2 === 0 ? 'tp-col-even' : 'tp-col-odd';
      colTags.push(`<col style="width:${widths[c]}px;">`);
      headTags.push(
        `<th class="tp-col-hdr ${parityClass}" scope="col" data-col="${c}">` +
        `<span class="tp-col-label">${columnLabel(c)}</span>` +
        `<span class="tp-resizer" data-col="${c}" data-i18n-title="tablePreviewResizerTitle" title="${resizerTitle}"></span>` +
        `</th>`
      );
    }

    const bodyHtml = buildRowsHtml(parsed.rows, parsed.colCount, 1);
    const moreHtml = parsed.truncated
      ? `<div class="tp-more-bar"><button type="button" class="tp-more-btn">${escapeHtml(getLoadMoreRowsLabel())}</button></div>`
      : '';

    targetPane.innerHTML =
      `<div class="tp-wrap">` +
        `<div class="tp-scroll">` +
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
      wrap,
      scrollEl: wrap.querySelector('.tp-scroll'),
      colgroupEl: wrap.querySelector('colgroup'),
      theadRow: wrap.querySelector('thead tr'),
      tbodyEl: wrap.querySelector('tbody')
    };

    paneStateStore.set(targetPane, state);
    attachInteractionHandlers(wrap, state, targetPane);
  }

  function expandTableColumns(state, next) {
    if (next.colCount <= state.colCount) return;
    const oldCount = state.colCount;
    state.colCount = next.colCount;
    const extraWidths = computeInitialWidths(next.rows, next.colCount);
    for (let c = oldCount; c < next.colCount; c++) {
      state.widths[c] = extraWidths[c];
    }
    syncColGroup(state.colgroupEl, state.widths);
    syncHeaderCols(state.theadRow, state.colCount);
    const existingRows = state.tbodyEl && (state.tbodyEl.rows || state.tbodyEl.children);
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

  function expandAllRowsForPrint(targetPane) {
    if (!targetPane) return () => {};
    const state = paneStateStore.get(targetPane);
    if (!state || !state.truncated || !state.tbodyEl || !state.wrap) return () => {};
    if (state.wrap.isConnected === false) return () => {};
    if (typeof targetPane.contains === 'function' && !targetPane.contains(state.wrap)) return () => {};

    const prevLoadedRows = state.loadedRows;
    const prevNextOffset = state.nextOffset;
    const prevTruncated = state.truncated;
    const prevColCount = state.colCount;
    const prevWidths = state.widths.slice();
    const prevScrollTop = state.scrollEl ? state.scrollEl.scrollTop : 0;
    const prevScrollLeft = state.scrollEl ? state.scrollEl.scrollLeft : 0;
    const prevPaneScrollTop = targetPane.scrollTop || 0;
    const prevMoreBar = state.wrap.querySelector('.tp-more-bar');

    const next = parseDelimited(state.rawText, state.delimiter, {
      startOffset: state.nextOffset,
      maxRows: Number.MAX_SAFE_INTEGER,
      maxCols: MAX_COLS
    });

    expandTableColumns(state, next);

    if (next.rows.length > 0) {
      state.tbodyEl.insertAdjacentHTML('beforeend', buildRowsHtml(next.rows, state.colCount, prevLoadedRows + 1));
    }
    state.loadedRows = prevLoadedRows + next.rows.length;
    state.nextOffset = next.nextOffset;
    state.truncated = next.truncated;

    if (prevMoreBar && prevMoreBar.parentNode) {
      prevMoreBar.parentNode.removeChild(prevMoreBar);
    }

    let restored = false;
    return function restore() {
      if (restored) return;
      restored = true;
      if (paneStateStore.get(targetPane) !== state) return;
      if (state.wrap.isConnected === false) return;
      if (typeof targetPane.contains === 'function' && !targetPane.contains(state.wrap)) return;

      while (state.tbodyEl.children.length > prevLoadedRows) {
        state.tbodyEl.removeChild(state.tbodyEl.lastElementChild);
      }

      if (state.colCount > prevColCount) {
        const remainingRows = state.tbodyEl.rows || state.tbodyEl.children;
        if (remainingRows) {
          for (let r = 0; r < remainingRows.length; r++) {
            const tr = remainingRows[r];
            while (tr.children.length > prevColCount + 1) {
              tr.removeChild(tr.lastElementChild);
            }
          }
        }
        if (state.theadRow) {
          while (state.theadRow.children.length > prevColCount + 1) {
            state.theadRow.removeChild(state.theadRow.lastElementChild);
          }
        }
        if (state.colgroupEl) {
          while (state.colgroupEl.children.length > prevColCount + 1) {
            state.colgroupEl.removeChild(state.colgroupEl.lastElementChild);
          }
        }
      }

      state.colCount = prevColCount;
      state.widths = prevWidths.slice();
      state.loadedRows = prevLoadedRows;
      state.nextOffset = prevNextOffset;
      state.truncated = prevTruncated;
      syncColGroup(state.colgroupEl, state.widths);

      if (prevTruncated && prevMoreBar && state.scrollEl && !prevMoreBar.parentNode) {
        state.scrollEl.appendChild(prevMoreBar);
      }
      if (state.scrollEl) {
        state.scrollEl.scrollTop = prevScrollTop;
        state.scrollEl.scrollLeft = prevScrollLeft;
      }
      targetPane.scrollTop = prevPaneScrollTop;
    };
  }

  function refreshLanguage(root) {
    const scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    const resizerTitle = getResizerTitle();
    const resizers = scope.querySelectorAll('.tp-resizer[data-i18n-title]');
    for (let i = 0; i < resizers.length; i++) {
      resizers[i].title = resizerTitle;
    }
    const loadMoreLabel = getLoadMoreRowsLabel();
    const moreBtns = scope.querySelectorAll('.tp-more-btn');
    for (let i = 0; i < moreBtns.length; i++) {
      moreBtns[i].textContent = loadMoreLabel;
    }
  }

  const api = {
    detectDelimiter,
    isTableDocument,
    columnLabel,
    parseDelimited,
    computeInitialWidths,
    buildRowsHtml,
    renderTablePreview,
    expandAllRowsForPrint,
    refreshLanguage
  };

  global.TablePreview = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
