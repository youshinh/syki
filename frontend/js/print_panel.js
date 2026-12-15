// syki::sok: the print panel of the preview (the printer button at the top right of the preview). The page as it will be printed is
// shown on the left, as the PDF that WebView2's own engine makes of it (print_pdf.go, Page.printToPDF; css/print.css is its paper
// look), and the settings are on the right: paper, orientation, margins, scale, pages, and a header and footer that, when switched on,
// carry the file's name above and its place (and the page number) below. "Save as PDF" asks where, then writes the same PDF.
// "Print..." is the system's print dialog (window.print()) for a printer.
//
// The file is loaded the first time the button is pressed, so it costs nothing before that. Nothing of the PDF is kept after the panel
// is closed: the viewer is taken out of the page and the backend forgets the PDF.
(function (global) {
  'use strict';

  const STORE_KEY = 'syki_print_settings';
  const DYNAMIC_STYLE_ID = 'syki-print-dynamic';
  const DEBOUNCE_MS = 300;
  const DEFAULTS = Object.freeze({ paper: 'a4', landscape: false, margin: 'normal', scale: 100, pages: '', headerFooter: false });
  const PAPERS = ['a4', 'a3', 'b5', 'letter'];
  const SCALES = [50, 75, 90, 100, 110, 125, 150, 200];
  const PAPER_CSS = { a4: 'A4', a3: 'A3', b5: 'B5', letter: 'letter' };

  // ---- pure helpers (exported for Node tests) -----------------------------------------------

  // Normalizes full-width numerals, commas, spaces, and Japanese/Unicode dashes into ASCII equivalents.
  function normalizePagesInput(raw) {
    if (typeof raw !== 'string') return '';
    return raw
      .replace(/[０-９]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0); })
      .replace(/[、，]/g, ',')
      .replace(/\u3000/g, ' ')
      .replace(/[－ー〜～–—―−]/g, '-');
  }

  // Parses and validates a page range string (positive page numbers and ascending ranges like "1-3, 5").
  function parsePages(raw) {
    if (typeof raw !== 'string') return { valid: false, value: '' };
    const ascii = normalizePagesInput(raw).trim();
    if (!ascii) return { valid: true, value: '' };
    if (ascii.length > 100) return { valid: false, value: '' };
    const segments = ascii.split(',');
    const out = [];
    for (let i = 0; i < segments.length; i++) {
      const part = segments[i].trim();
      if (!part) return { valid: false, value: '' };
      let m = /^(\d+)$/.exec(part);
      if (m) {
        const n = Number(m[1]);
        if (!Number.isSafeInteger(n) || n < 1) return { valid: false, value: '' };
        out.push(String(n));
        continue;
      }
      m = /^(\d+)\s*-\s*(\d+)$/.exec(part);
      if (m) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
          return { valid: false, value: '' };
        }
        out.push(start + '-' + end);
        continue;
      }
      return { valid: false, value: '' };
    }
    const joined = out.join(', ');
    if (joined.length > 100) return { valid: false, value: '' };
    return { valid: true, value: joined };
  }

  // The settings as they were remembered, made safe: anything unknown falls back to the default.
  function normalize(raw) {
    const o = raw && typeof raw === 'object' ? raw : {};
    const scale = Number(o.scale);
    const parsedPages = typeof o.pages === 'string' ? parsePages(o.pages) : { valid: true, value: '' };
    return {
      paper: PAPERS.indexOf(o.paper) >= 0 ? o.paper : DEFAULTS.paper,
      landscape: o.landscape === true,
      margin: o.margin === 'narrow' ? 'narrow' : 'normal',
      scale: SCALES.indexOf(scale) >= 0 ? scale : DEFAULTS.scale,
      pages: parsedPages.valid ? parsedPages.value : '',
      headerFooter: o.headerFooter === true // off unless the person switched it on
    };
  }

  // Dynamic @page + preview scale CSS injected right before window.print() so system print honors modal settings.
  function buildDynamicPrintCss(settings) {
    const s = normalize(settings);
    const paper = PAPER_CSS[s.paper] || 'A4';
    const orient = s.landscape ? 'landscape' : 'portrait';
    const margin = s.margin === 'narrow' ? '10mm' : '20mm';
    const zoom = Number((s.scale / 100).toFixed(4));
    return '@media print {\n' +
      '  @page { size: ' + paper + ' ' + orient + '; margin: ' + margin + '; }\n' +
      '  :is(#preview-pane, #secondary-preview-pane) { zoom: ' + zoom + '; }\n' +
      '}';
  }

  // The folder of a path, with whichever separator the path uses ('' for a name with no folder).
  function dirname(path) {
    const p = String(path || '');
    const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    if (i < 0) return '';
    if (i === 0) return p.charAt(0);
    if (i === 2 && /^[A-Za-z]:/.test(p)) return p.slice(0, 3);
    return p.slice(0, i);
  }

  function basename(path) {
    const p = String(path || '');
    return p.slice(Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')) + 1);
  }

  // The viewer fitted to the width makes the sheet touch both sides of the pane, like a screen and not like paper. This asks for a zoom
  // that leaves a grey margin on both sides (and above) of the sheet: its width is the pane's, less the scroll bar and the margins.
  const PAPER_IN = { a4: [8.27, 11.69], a3: [11.69, 16.54], b5: [7.17, 10.12], letter: [8.5, 11] }; // as in print_pdf.go
  const VIEW_GUTTER = 20;
  const VIEW_SCROLLBAR = 16;
  function viewHash(paper, landscape, paneWidth) {
    const dims = PAPER_IN[paper] || PAPER_IN.a4;
    const room = Number(paneWidth) - VIEW_SCROLLBAR - 2 * VIEW_GUTTER;
    if (!(room > 0)) return '#view=FitH'; // no width to go by (not laid out yet)
    const pct = Math.floor((100 * room) / ((landscape ? dims[1] : dims[0]) * 96));
    return '#zoom=' + Math.max(25, Math.min(200, pct));
  }

  // What the backend is asked for: the settings, and the file's name and place for the header and footer.
  function requestOf(settings, note, unsavedText) {
    const s = normalize(settings);
    const n = note || {};
    const title = n.title || basename(n.path) || '';
    return {
      paper: s.paper, landscape: s.landscape, margin: s.margin, scale: s.scale, pages: s.pages, headerFooter: s.headerFooter,
      title: title,
      location: n.path ? dirname(n.path) || n.path : (unsavedText || '')
    };
  }

  // ---- the panel ------------------------------------------------------------------------------

  let current = null; // the open panel's state, or null

  function byId(id) { return global.document.getElementById(id); }

  function readStored() {
    try {
      const s = normalize(JSON.parse(global.localStorage.getItem(STORE_KEY)));
      s.pages = ''; // a range belongs to the note it was typed for: never carried to the next one
      return s;
    } catch (e) { return normalize(null); }
  }
  function writeStored(s) {
    try { global.localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch (e) { /* the settings of this time only */ }
  }

  function setPressed(group, value) {
    group.querySelectorAll('.print-seg-btn').forEach(function (b) {
      const on = b.getAttribute('data-value') === value;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  // Opens the panel. host: { t, backend, note() -> { title, path }, pane, prepare(), systemPrint(), withNativeDialog(fn), showMessage(text, ms),
  // onClose() }. Resolves when it is open; the panel closes itself (button, Esc, after saving).
  async function open(host) {
    if (current) return;
    const modal = byId('print-modal');
    if (!modal) throw new Error('the print panel is not in the page');
    const t = host.t;
    const stage = byId('print-stage');
    const status = byId('print-status');
    const state = { settings: readStored(), seq: 0, timer: 0, restore: null, embed: null, pages: 0, pagesValid: true, closed: false, onAfterPrint: null };
    current = state;

    const els = {
      paper: byId('print-paper'), scale: byId('print-scale'), pages: byId('print-pages'), pagesError: byId('print-pages-error'),
      header: byId('print-header-footer'), orient: byId('print-orientation'), margin: byId('print-margin'), summary: byId('print-summary'),
      error: byId('print-error'), errorHeading: byId('print-error-heading'), errorHint: byId('print-error-hint'),
      errorDetails: byId('print-error-details'), errorDetail: byId('print-error-detail'), retry: byId('print-retry'),
      save: byId('print-save'), system: byId('print-system'), cancel: byId('print-cancel'), close: byId('print-close')
    };

    const note = () => (typeof host.note === 'function' ? host.note() : {}) || {};
    const request = () => requestOf(state.settings, note(), t('printUnsaved'));
    const paperName = () => (state.settings.paper === 'letter' ? t('printLetter') : state.settings.paper.toUpperCase());

    function paint() {
      const s = state.settings;
      els.paper.value = s.paper;
      els.scale.value = String(s.scale);
      els.header.checked = s.headerFooter;
      setPressed(els.orient, s.landscape ? 'landscape' : 'portrait');
      setPressed(els.margin, s.margin);
      const parts = [paperName(), t(s.landscape ? 'printLandscape' : 'printPortrait')];
      if (state.pages > 0) parts.push(t('printPageCount', { n: state.pages }));
      els.summary.textContent = parts.join(' · ');
    }

    function showStatus(text, isError) {
      status.textContent = text || '';
      status.classList.toggle('print-status-error', !!isError);
      status.classList.toggle('hidden', !text);
    }

    function hideError() {
      if (els.error) els.error.classList.add('hidden');
      if (els.errorDetails) els.errorDetails.open = false;
    }

    function showError(detail) {
      showStatus('', false);
      if (!els.error) {
        showStatus(t('printFailed', { message: detail }), true);
        return;
      }
      if (els.errorHeading) els.errorHeading.textContent = t('printErrorHeading');
      if (els.errorHint) els.errorHint.textContent = t('printErrorHint');
      if (els.errorDetails && els.errorDetail) {
        els.errorDetails.open = false;
        if (detail) {
          els.errorDetail.textContent = t('printFailed', { message: detail });
          els.errorDetails.classList.remove('hidden');
        } else {
          els.errorDetail.textContent = '';
          els.errorDetails.classList.add('hidden');
        }
      }
      els.error.classList.remove('hidden');
    }

    function removeEmbed() {
      if (state.embed && state.embed.parentNode) state.embed.parentNode.removeChild(state.embed);
      state.embed = null;
    }

    function clearDynamicPrintStyle() {
      if (state.onAfterPrint && typeof global.removeEventListener === 'function') {
        global.removeEventListener('afterprint', state.onAfterPrint);
      }
      state.onAfterPrint = null;
      const existing = byId(DYNAMIC_STYLE_ID);
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    }

    function injectDynamicPrintStyle() {
      clearDynamicPrintStyle();
      const head = global.document && global.document.head;
      if (!head) return;
      const style = global.document.createElement('style');
      style.id = DYNAMIC_STYLE_ID;
      style.textContent = buildDynamicPrintCss(state.settings);
      head.appendChild(style);
      if (typeof global.addEventListener === 'function') {
        state.onAfterPrint = function () { clearDynamicPrintStyle(); };
        global.addEventListener('afterprint', state.onAfterPrint);
      }
    }

    function setPagesValidationUi(valid) {
      state.pagesValid = valid;
      if (els.pages && typeof els.pages.setAttribute === 'function') {
        els.pages.setAttribute('aria-invalid', valid ? 'false' : 'true');
      }
      if (els.pagesError) {
        els.pagesError.textContent = t('printPagesInvalid');
        els.pagesError.classList.toggle('hidden', valid);
      }
    }

    // Makes the PDF for the settings now and shows it. A newer request makes an older answer moot.
    async function refresh() {
      if (state.closed || !state.pagesValid) return;
      const seq = ++state.seq;
      const asked = request();
      els.save.disabled = true;
      hideError();
      showStatus(t('printMaking'), false);
      let res;
      try {
        res = await host.backend.printPreview(asked);
      } catch (err) {
        if (state.closed || seq !== state.seq) return;
        removeEmbed();
        state.pages = 0;
        paint();
        showError(oneLine(err));
        return;
      }
      if (state.closed || seq !== state.seq) return;
      state.pages = Number(res && res.pages) || 0;
      removeEmbed();
      const frame = global.document.createElement('iframe');
      frame.className = 'print-embed';
      frame.title = t('printPreviewLabel');
      frame.setAttribute('aria-label', t('printPreviewLabel'));
      frame.src = String(res.url) + viewHash(state.settings.paper, state.settings.landscape, stage.clientWidth);
      stage.appendChild(frame);
      state.embed = frame;
      hideError();
      showStatus('', false);
      els.save.disabled = !state.pagesValid;
      paint();
    }

    function changed() {
      const parsedPages = parsePages(els.pages.value);
      setPagesValidationUi(parsedPages.valid);
      state.settings = normalize({
        paper: els.paper.value, landscape: state.settings.landscape, margin: state.settings.margin, scale: Number(els.scale.value),
        pages: parsedPages.valid ? parsedPages.value : state.settings.pages, headerFooter: els.header.checked
      });
      writeStored(state.settings);
      paint();
      global.clearTimeout(state.timer);
      if (!parsedPages.valid) {
        els.save.disabled = true;
        return;
      }
      state.timer = global.setTimeout(refresh, DEBOUNCE_MS);
    }

    // The groups of two buttons (orientation, margins). Handlers are properties, set each time the panel opens and cleared when it
    // closes, so that opening it again never stacks them.
    function onSeg(group, key) {
      group.onclick = function (e) {
        const b = e.target.closest ? e.target.closest('.print-seg-btn') : null;
        if (!b) return;
        const v = b.getAttribute('data-value');
        if (key === 'orientation') state.settings.landscape = v === 'landscape';
        else state.settings.margin = v === 'narrow' ? 'narrow' : 'normal';
        writeStored(normalize(state.settings));
        paint();
        global.clearTimeout(state.timer);
        if (!state.pagesValid) {
          els.save.disabled = true;
          return;
        }
        state.timer = global.setTimeout(refresh, 0);
      };
    }

    function oneLine(err) {
      return String((err && err.message) || err || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    }

    function close() {
      if (state.closed) return;
      state.closed = true;
      global.clearTimeout(state.timer);
      state.seq++;
      clearDynamicPrintStyle();
      hideError();
      setPagesValidationUi(true);
      removeEmbed();
      try { host.backend.printPreviewClose(); } catch (e) { /* nothing is kept either way */ }
      if (state.restore) state.restore();
      modal.classList.add('hidden');
      global.document.removeEventListener('keydown', onKey, true);
      [els.orient, els.margin].forEach(function (g) { g.onclick = null; });
      els.paper.onchange = els.scale.onchange = els.header.onchange = els.pages.oninput = null;
      els.cancel.onclick = els.close.onclick = els.save.onclick = els.system.onclick = null;
      if (els.retry) els.retry.onclick = null;
      current = null;
      if (typeof host.onClose === 'function') host.onClose();
    }

    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    }

    async function save() {
      if (els.save.disabled || !state.pagesValid) return;
      const asked = request();
      els.save.disabled = true;
      try {
        const path = await host.withNativeDialog(function () { return host.backend.printPickPdfPath(asked.title || ''); });
        if (!path) return; // cancelled, or a dialog is already open
        showStatus(t('printSaving'), false);
        const res = await host.backend.printSavePdf(asked, path);
        host.showMessage(t('printSaved', { path: (res && res.path) || path }), 6000);
        close();
      } catch (err) {
        showStatus(t('printSaveFailed', { message: oneLine(err) }), true);
      } finally {
        if (!state.closed) els.save.disabled = !state.embed || !state.pagesValid;
      }
    }

    // wiring
    els.orient.setAttribute('aria-label', t('printOrientation'));
    els.margin.setAttribute('aria-label', t('printMargin'));
    els.pages.value = state.settings.pages;
    setPagesValidationUi(true);
    hideError();
    paint();
    showStatus(t('printMaking'), false);
    onSeg(els.orient, 'orientation');
    onSeg(els.margin, 'margin');
    els.paper.onchange = els.scale.onchange = els.header.onchange = changed;
    els.pages.oninput = changed;
    els.cancel.onclick = close;
    els.close.onclick = close;
    els.save.onclick = save;
    if (els.retry) els.retry.onclick = function () { refresh(); };
    els.system.onclick = function () {
      if (els.system.disabled || typeof host.systemPrint !== 'function') return;
      injectDynamicPrintStyle();
      try {
        host.systemPrint(normalize(state.settings));
      } catch (err) {
        clearDynamicPrintStyle();
        throw err;
      }
    };
    global.document.addEventListener('keydown', onKey, true);

    els.save.disabled = true;
    els.system.disabled = true;
    modal.classList.remove('hidden');
    const initialTarget = (els.paper && !els.paper.disabled) ? els.paper : els.close;
    if (initialTarget && typeof initialTarget.focus === 'function') initialTarget.focus();
    try {
      state.restore = await host.prepare(); // the images are loaded and the diagrams are light, for as long as the panel is open
    } catch (e) { state.restore = null; }
    if (state.closed) { if (state.restore) state.restore(); return; }
    els.system.disabled = false;
    refresh();
  }

  const api = {
    open: open,
    normalize: normalize,
    normalizePagesInput: normalizePagesInput,
    parsePages: parsePages,
    buildDynamicPrintCss: buildDynamicPrintCss,
    dirname: dirname,
    basename: basename,
    requestOf: requestOf,
    viewHash: viewHash,
    DYNAMIC_STYLE_ID: DYNAMIC_STYLE_ID,
    DEFAULTS: DEFAULTS,
    PAPERS: PAPERS,
    SCALES: SCALES
  };
  global.PrintPanel = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
