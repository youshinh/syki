// Deferred HTML Preview, Markdown/Diagram Renderer (bundled into /__boot_deferred.js).
(function (global) {
  'use strict';
function initDeferredPreview(H){
  const S = H.state;
  const {
    applyMermaidTone, editorEl, escapeHtml, getActiveTab, getNoteDir, getTab, previewPane, showMessage, syncTabContent, t, HTML_LINK_ACTIVATION_MS, buildMermaidCardActions, clearMermaidFocusIfPending, clearPreviewFindHighlights, currentLook, ensureImageDrawLibrary, ensureMermaidLibraries, ensureRendererLibraries, ensureTablePreviewLibrary, invalidateSecondaryScrollAnchors, removeMermaidLeftovers, restoreMermaidFocusIfPending, stripPreviewOnlyMarkdown, syncSecondaryPrintButton, trackOwnInput, writeCanvasPngToClipboard, htmlPreviewImgCache, PREVIEW_RESPONSIVE_CHAR_LIMIT
    } = H;
  function decideHtmlPreviewLink(info) {
    if (!info || !info.fromFrame) return { ok: false, reason: 'source' };
    let u = null;
    try { u = new URL(String(info.url)); } catch (err) { /* not an address */ }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return { ok: false, reason: 'scheme' };
    if (!info.active) return { ok: false, reason: 'no-click' };
    if (!(info.sinceOwnInput >= HTML_LINK_ACTIVATION_MS)) return { ok: false, reason: 'ambiguous' };
    return { ok: true, url: u.href };
  }
  function openExternalFromHtmlPreview(e) {
    let fromFrame = false;
    document.querySelectorAll('.html-preview-frame').forEach((frame) => {
    if (frame.contentWindow && frame.contentWindow === e.source) fromFrame = true;
    });
    const activation = navigator.userActivation;
    const verdict = decideHtmlPreviewLink({
    fromFrame: fromFrame,
    url: e.data && e.data.url,
    active: !!(activation && activation.isActive),
    sinceOwnInput: performance.now() - S.lastOwnInputAt
    });
    if (!verdict.ok) {
    if (verdict.reason === 'ambiguous') showMessage(t('htmlLinkRetry'), 4000);
    return;
    }
    if (window.backend?.openExternal) {
    window.backend.openExternal(verdict.url);
    } else {
    window.open(verdict.url, '_blank', 'noopener,noreferrer');
    }
  }
  function unwrapFencedHtmlDocument(text) {
    if (!text) return null;
    const firstNonSpace = text.search(/\S/);
    if (firstNonSpace < 0 || text.charCodeAt(firstNonSpace) !== 96) return null;
    const m = /^\s*```[ \t]*(?:html|htm|xhtml)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*\s*$/i.exec(text);
    if (!m) return null;
    const inner = m[1].trim();
    return (/^<!DOCTYPE\s+html/i.test(inner) || /^<html[\s>]/i.test(inner)) ? m[1] : null;
  }
  function isTableDocument(targetPath) {
    return /\.(csv|tsv)$/i.test(String(targetPath || '').trim());
  }
  function isHtmlDocument(targetContent, targetPath) {
    const filename = targetPath || '';
    if (/\.(html|htm)$/i.test(filename)) return true;
    if (!targetContent) return false;
    const firstNonSpace = targetContent.search(/\S/);
    if (firstNonSpace < 0) return false;
    const ch = targetContent.charCodeAt(firstNonSpace);
    if (ch !== 60 && ch !== 96) return false;
    const head = targetContent.slice(firstNonSpace, firstNonSpace + 256);
    if (/^<!DOCTYPE\s+html/i.test(head) || /^<html[\s>]/i.test(head)) return true;
    if (ch === 96) return unwrapFencedHtmlDocument(targetContent) !== null;
    return false;
  }
  const HTML_PREVIEW_IMG_MAX = 12;
  const HTML_PREVIEW_IMG_BYTES = 8 * 1024 * 1024;
  const HTML_PREVIEW_IMG_TOTAL = 24 * 1024 * 1024;
  const HTML_PREVIEW_IMG_TAG = /(<img\b[^>]*?\ssrc\s*=\s*)(["'])([^"']+)\2/gi;
  function htmlPreviewImagePath(src, noteDir) {
    if (!src || !noteDir) return null;
    let p = String(src).split(/[?#]/)[0];
    try { p = decodeURIComponent(p); } catch (e) { /* a stray % stays as it is */ }
    p = p.trim();
    if (!p || p.indexOf('\0') !== -1) return null;
    if (/^[a-z][a-z0-9+.-]+:/i.test(p)) return null; // http:, https:, file:, data:, blob:, javascript: ... (a drive letter is one letter)
    if (/^[\\/]{2}/.test(p) || /^[\\/]\?\?[\\/]/.test(p)) return null; // \\host\share, //host/share, /\, \/, \??\, \\?\, \\.\
    if (p.split(/[\\/]/).includes('..')) return null; // never allow parent-directory traversal outside noteDir
    if (!/\.(png|jpe?g|gif|webp|bmp|svg|avif|tiff?|ico)$/i.test(p)) return null;
    if (/^[a-zA-Z]:/.test(p) || p.charAt(0) === '/' || p.charAt(0) === '\\') return null; // restrict HTML preview inlining to relative paths inside noteDir
    const rel = p.replace(/^(\.[\\/])+/, '');
    if (!rel || rel === '.' || rel.charAt(0) === '/' || rel.charAt(0) === '\\') return null;
    return String(noteDir).replace(/[\\/]+$/, '') + '/' + rel;
  }
  function hasHtmlPreviewImages(html) {
    HTML_PREVIEW_IMG_TAG.lastIndex = 0;
    let m;
    while ((m = HTML_PREVIEW_IMG_TAG.exec(html)) !== null) {
    if (htmlPreviewImagePath(m[3], 'x') !== null) return true;
    }
    return false;
  }
  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
    });
  }
  async function htmlPreviewImageData(fullPath, budget) {
    const url = '/api/image?path=' + encodeURIComponent(fullPath);
    const head = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if (!head.ok) return null;
    const size = Number(head.headers.get('content-length')) || 0;
    if (size > HTML_PREVIEW_IMG_BYTES || size > budget.left) return null;
    const key = fullPath + '|' + size + '|' + (head.headers.get('last-modified') || '');
    if (htmlPreviewImgCache.has(key)) {
    budget.left -= size;
    return htmlPreviewImgCache.get(key);
    }
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size > HTML_PREVIEW_IMG_BYTES || blob.size > budget.left) return null;
    const data = await blobToDataUrl(blob);
    budget.left -= blob.size;
    if (htmlPreviewImgCache.size >= 16) htmlPreviewImgCache.delete(htmlPreviewImgCache.keys().next().value);
    htmlPreviewImgCache.set(key, data);
    return data;
  }
  async function inlineHtmlPreviewImages(html, noteDir) {
    if (!noteDir) return html;
    const wanted = new Map(); // the src as written -> its data URI
    HTML_PREVIEW_IMG_TAG.lastIndex = 0;
    let m;
    while ((m = HTML_PREVIEW_IMG_TAG.exec(html)) !== null) {
    if (wanted.size >= HTML_PREVIEW_IMG_MAX) break;
    if (!wanted.has(m[3]) && htmlPreviewImagePath(m[3], noteDir) !== null) wanted.set(m[3], null);
    }
    if (!wanted.size) return html;
    const budget = { left: HTML_PREVIEW_IMG_TOTAL };
    for (const src of wanted.keys()) {
    const fullPath = htmlPreviewImagePath(src, noteDir);
    if (!fullPath) continue;
    try { wanted.set(src, await htmlPreviewImageData(fullPath, budget)); } catch (e) { /* the picture stays as written */ }
    }
    return html.replace(HTML_PREVIEW_IMG_TAG, (all, head, quote, src) => (wanted.get(src) ? head + quote + wanted.get(src) + quote : all));
  }
  function renderHtmlPreviewTo(rawHtml, targetPane, tabObj) {
    targetPane.classList.remove('table-mode');
    targetPane.classList.add('html-mode');
    if (targetPane === S.secondaryPreviewPane) syncSecondaryPrintButton();
    trackOwnInput(); // see openExternalFromHtmlPreview: a page that starts running now must not ride on the input that opened it
    let frame = targetPane.querySelector('.html-preview-frame');
    const helperScript = `
<script>
(function() {
  window.addEventListener('message', function(e) {
    if (e.data && e.data.type === 'scrollRatio') {
    var max = document.documentElement.scrollHeight - window.innerHeight;
    if (max > 0) window.scrollTo({ top: max * e.data.ratio, behavior: 'instant' });
    }
  });
  window.addEventListener('scroll', function() {
    var max = document.documentElement.scrollHeight - window.innerHeight;
    if (max > 0) {
    window.parent.postMessage({ type: 'previewScroll', ratio: window.scrollY / max }, '*');
    }
  });
  document.addEventListener('click', function(e) {
    var a = e.target.closest('a');
    if (a && a.href) {
    var href = a.getAttribute('href') || a.href;
    if (href.startsWith('http://') || href.startsWith('https://')) {
    e.preventDefault();
    window.parent.postMessage({ type: 'openExternal', url: href }, '*');
    }
    }
  });
})();
<\/script>
`;
    let fullDoc;
    if (rawHtml.toLowerCase().includes('</body>')) {
    const idx = rawHtml.toLowerCase().lastIndexOf('</body>');
    fullDoc = rawHtml.substring(0, idx) + helperScript + rawHtml.substring(idx);
    } else {
    fullDoc = rawHtml + helperScript;
    }
    const frameId = (targetPane === S.secondaryPreviewPane || targetPane.id === 'secondary-preview-pane')
    ? 'html-preview-frame-secondary'
    : 'html-preview-frame-primary';
    const noteTitle = (tabObj && typeof tabObj.title === 'string') ? tabObj.title.trim() : '';
    const frameTitle = (typeof window.A11y?.buildHtmlPreviewTitle === 'function')
    ? window.A11y.buildHtmlPreviewTitle(noteTitle, document)
    : (noteTitle ? t('htmlPreviewFrameTitleWithNote', { title: noteTitle }) : t('htmlPreviewFrameTitle'));
    if (!frame) {
    targetPane.innerHTML = '';
    frame = document.createElement('iframe');
    frame.id = frameId;
    frame.className = 'html-preview-frame';
    frame.setAttribute('sandbox', 'allow-scripts allow-modals allow-forms');
    frame.style.width = '100%';
    frame.style.height = '100%';
    frame.style.border = 'none';
    frame.style.display = 'block';
    frame.style.background = 'var(--bg-html-page)';
    targetPane.appendChild(frame);
    } else {
    frame.id = frameId;
    frame.classList.add('html-preview-frame');
    }
    frame.dataset.noteTitle = noteTitle;
    frame.title = frameTitle;
    const seq = (targetPane.__htmlPreviewSeq = (targetPane.__htmlPreviewSeq || 0) + 1);
    if (!hasHtmlPreviewImages(fullDoc)) {
    frame.srcdoc = fullDoc;
    return;
    }
    getNoteDir(tabObj).then((dir) => inlineHtmlPreviewImages(fullDoc, dir)).then((doc) => {
    if (targetPane.__htmlPreviewSeq === seq) frame.srcdoc = doc;
    }).catch(() => {
    if (targetPane.__htmlPreviewSeq === seq) frame.srcdoc = fullDoc;
    });
  }
  function formatPreviewSize(chars) {
    return Number(chars || 0).toLocaleString('en-US');
  }
  function slicePreviewForResponsiveness(text, maxChars) {
    const s = text || '';
    const limit = maxChars > 0 ? maxChars : PREVIEW_RESPONSIVE_CHAR_LIMIT;
    if (s.length <= limit) {
    return { text: s, truncated: false, shownChars: s.length, totalChars: s.length };
    }
    let cut = s.lastIndexOf('\n', limit);
    if (cut <= 0) cut = limit;
    let out = s.slice(0, cut);
    let openFence = '';
    let pos = 0;
    while (pos < out.length) {
    let end = out.indexOf('\n', pos);
    if (end === -1) end = out.length;
    let line = out.slice(pos, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (m) {
    const marker = m[1];
    if (!openFence) {
    if (!(marker[0] === '`' && m[2].indexOf('`') !== -1)) openFence = marker;
    } else if (marker[0] === openFence[0] && marker.length >= openFence.length && /^\s*$/.test(m[2])) {
    openFence = '';
    }
    }
    pos = end + 1;
    }
    if (openFence) {
    out += '\n' + openFence;
    }
    return { text: out, truncated: true, shownChars: cut, totalChars: s.length };
  }
  function resolvePreviewBaseDir(tabObj) {
    let baseDir = S.lastPipedCwd || '';
    if (!baseDir && tabObj && tabObj.path) {
    baseDir = tabObj.path.replace(/[\\\/][^\\\/]+$/, '');
    }
    return baseDir;
  }
  function flushActiveImageDrawings(root) {
    if (typeof window.ImageDraw?.flushActiveDrawings === 'function') {
    return window.ImageDraw.flushActiveDrawings(root);
    }
    return null;
  }
  function renderMarkdownContentTo(rawContent, targetPane, tabObj, opts) {
    if (!targetPane) return;
    flushActiveImageDrawings(targetPane);
    const text = rawContent || '';
    if (isHtmlDocument(text, (tabObj && (tabObj.path || tabObj.title)) || '')) {
    targetPane._mermaidRenderGen = (targetPane._mermaidRenderGen || 0) + 1;
    if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(targetPane);
    if (targetPane === previewPane) S.previewPaneTabId = null;
    const fencedPage = unwrapFencedHtmlDocument(text);
    renderHtmlPreviewTo(fencedPage !== null ? fencedPage : text, targetPane, tabObj);
    return;
    }
    targetPane.classList.remove('html-mode');
    targetPane.classList.remove('table-mode');
    if (targetPane === S.secondaryPreviewPane) syncSecondaryPrintButton();
    if (!S.mdInstance) {
    targetPane._mermaidRenderGen = (targetPane._mermaidRenderGen || 0) + 1;
    if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(targetPane);
    if (targetPane === previewPane) S.previewPaneTabId = null;
    targetPane.innerHTML = '<pre>' + escapeHtml(text) + '</pre>';
    if (typeof window.A11y?.enhancePreviewRoot === 'function') {
    window.A11y.enhancePreviewRoot(targetPane, document);
    }
    return;
    }
    if (targetPane === previewPane) {
    S.previewPaneTabId = tabObj ? tabObj.id : null;
    }
    let previewSlice = { text: text, truncated: false, shownChars: text.length, totalChars: text.length };
    if (!(opts && opts.full) && !(tabObj && tabObj._fullPreviewAllowed) && text.length > PREVIEW_RESPONSIVE_CHAR_LIMIT) {
    previewSlice = slicePreviewForResponsiveness(text, PREVIEW_RESPONSIVE_CHAR_LIMIT);
    }
    let rawText = stripPreviewOnlyMarkdown(previewSlice.text);
    const noteDir = (tabObj && tabObj.path) ? tabObj.path.replace(/[\\\/][^\\\/]+$/, '') : '';
    const baseDir = resolvePreviewBaseDir(tabObj);
    const batchState = {
    paneMermaidGen: targetPane._mermaidRenderGen || 0,
    mermaidCardOffset: 0
    };
    const enhanceRenderedBatch = (dirtyRoots, shouldDeduplicateHeadings, isFinalBatch) => {
    if ((targetPane._mermaidRenderGen || 0) !== batchState.paneMermaidGen) {
    return;
    }
    if (shouldDeduplicateHeadings && typeof window.PreviewMarkdown?.deduplicateHeadingIds === 'function') {
    window.PreviewMarkdown.deduplicateHeadingIds(targetPane);
    }
    if (!dirtyRoots || dirtyRoots.length === 0) {
    if (isFinalBatch && S.pendingMermaidFocusRestore && S.pendingMermaidFocusRestore.pane === targetPane && !S.pendingMermaidFocusRestore.bound) {
    S.pendingMermaidFocusRestore = null;
    }
    return;
    }
    const paneMermaidGen = batchState.paneMermaidGen;
    const mermaidJobs = [];
    const imageDrawRoots = [];
    for (let r = 0; r < dirtyRoots.length; r++) {
    const root = dirtyRoots[r];
    if (!root) continue;
    if (typeof window.A11y?.enhancePreviewRoot === 'function') {
    window.A11y.enhancePreviewRoot(root, document);
    }
    try {
    const imgs = root.querySelectorAll('img');
    let hasActiveImage = false;
    imgs.forEach(img => {
    const rawSrc = img.getAttribute('src');
    const altText = img.getAttribute('alt') || '';
    const detailText = window.PreviewImages.formatFallbackDetail(rawSrc, altText);
    if (!rawSrc || !String(rawSrc).trim()) {
    window.PreviewImages.replacePreviewImageWithFallback(img, t('previewImageLoadFailed'), detailText, 'load-failed');
    return;
    }
    const fullPath = window.PreviewImages.resolveLocalImagePath(rawSrc, noteDir);
    if (fullPath === '') {
    window.PreviewImages.replacePreviewImageWithFallback(img, t('previewImageBlocked'), detailText, 'blocked');
    return;
    }
    if (fullPath === null) {
    window.PreviewImages.bindPreviewImageLoadError(img, t('previewImageLoadFailed'), detailText);
    if (img.dataset.previewImageFailed !== '1') hasActiveImage = true;
    return;
    }
    if (window.PreviewImages.isUnsavedRelativeImagePath(rawSrc, noteDir)) {
    window.PreviewImages.replacePreviewImageWithFallback(img, t('previewImageUnsavedRelative'), detailText, 'unsaved-relative');
    return;
    }
    const triggerLoadError = window.PreviewImages.bindPreviewImageLoadError(
    img,
    t('previewImageLoadFailed'),
    detailText,
    { checkImmediate: false }
    );
    img.dataset.localImagePath = fullPath;
    if (noteDir) img.dataset.noteDir = noteDir;
    img.src = '/api/image?path=' + encodeURIComponent(fullPath);
    if (img.complete && img.naturalWidth === 0 && typeof triggerLoadError === 'function') {
    triggerLoadError();
    }
    if (img.dataset.previewImageFailed !== '1') hasActiveImage = true;
    });
    if (hasActiveImage) imageDrawRoots.push(root);
    } catch (e) {
    console.warn('Failed to resolve local preview images:', e);
    }
    const blocks = root.querySelectorAll('pre code.language-mermaid');
    if (blocks.length > 0) {
    const sectionGen = (root._mermaidSectionGen || 0) + 1;
    root._mermaidSectionGen = sectionGen;
    blocks.forEach(block => {
    mermaidJobs.push({ block: block, root: root, sectionGen: sectionGen, cardIndex: batchState.mermaidCardOffset++ });
    });
    }
    }
    if (imageDrawRoots.length > 0) {
    ensureImageDrawLibrary().then(() => {
    if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen) return;
    if (!window.ImageDraw || typeof window.ImageDraw.enhancePreviewImages !== 'function') return;
    const drawHelpers = {
    t: t,
    noteDir: noteDir,
    loadImageDrawing: (p, dir) => (typeof window.backend?.loadImageDrawing === 'function')
    ? window.backend.loadImageDrawing(p, dir || noteDir || '')
    : Promise.resolve(null),
    saveImageDrawing: (p, j, dir) => (typeof window.backend?.saveImageDrawing === 'function')
    ? window.backend.saveImageDrawing(p, j, dir || noteDir || '')
    : Promise.resolve(false),
    copyCanvasToClipboard: writeCanvasPngToClipboard,
    showToast: (msg, ms, opts) => showMessage(msg, ms || 2500, opts)
    };
    for (let i = 0; i < imageDrawRoots.length; i++) {
    if (imageDrawRoots[i].isConnected) {
    window.ImageDraw.enhancePreviewImages(imageDrawRoots[i], drawHelpers);
    }
    }
    });
    }
    let paneFocusRestoreSeq = 0;
    if (S.pendingMermaidFocusRestore && S.pendingMermaidFocusRestore.pane === targetPane) {
    const targetIdx = S.pendingMermaidFocusRestore.cardIndex;
    const matchedInBatch = !S.pendingMermaidFocusRestore.bound && mermaidJobs.some((job) => job.cardIndex === targetIdx);
    if (matchedInBatch) {
    S.pendingMermaidFocusRestore.bound = true;
    paneFocusRestoreSeq = S.pendingMermaidFocusRestore.seq;
    } else if (isFinalBatch && !S.pendingMermaidFocusRestore.bound) {
    S.pendingMermaidFocusRestore = null;
    }
    }
    if (mermaidJobs.length > 0) {
    ensureMermaidLibraries().then(() => {
    if (!window.mermaid || (targetPane._mermaidRenderGen || 0) !== paneMermaidGen) {
    clearMermaidFocusIfPending(targetPane, null, paneFocusRestoreSeq);
    return;
    }
    const tone = applyMermaidTone();
    mermaidJobs.forEach(async (job) => {
    const { block, root, sectionGen, cardIndex } = job;
    if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen || root._mermaidSectionGen !== sectionGen) {
    clearMermaidFocusIfPending(targetPane, cardIndex, paneFocusRestoreSeq);
    return;
    }
    const diagramCode = block.textContent;
    const container = block.parentElement;
    if (!container || !container.isConnected) {
    clearMermaidFocusIfPending(targetPane, cardIndex, paneFocusRestoreSeq);
    return;
    }
    container.dataset.mermaidSrc = diagramCode; // printing draws a dark-tone diagram again in the light tone (print_preview.js)
    const id = 'mermaid-svg-' + cardIndex + '-' + Date.now();
    try {
    let drawn = /^\s*(?:%%[^\n]*\n\s*)*mindmap\b/i.test(diagramCode) ? sanitizeMermaidSubgraphs(diagramCode) : diagramCode;
    if (typeof window.MermaidTone?.applyFlowDirection === 'function') {
    drawn = window.MermaidTone.applyFlowDirection(drawn, S.config.general && S.config.general.mermaidFlowDirection);
    }
    let svg;
    try {
    svg = (await window.mermaid.render(id, drawn)).svg;
    } catch (firstErr) {
    removeMermaidLeftovers(id);
    const sanitized = sanitizeMermaidSubgraphs(drawn);
    if (sanitized !== drawn) {
    drawn = sanitized;
    svg = (await window.mermaid.render(id + '-retry', drawn)).svg;
    } else {
    throw firstErr;
    }
    }
    if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen || root._mermaidSectionGen !== sectionGen || !container.isConnected) {
    removeMermaidLeftovers(id);
    removeMermaidLeftovers(id + '-retry');
    clearMermaidFocusIfPending(targetPane, cardIndex, paneFocusRestoreSeq);
    return;
    }
    container.dataset.mermaidSrc = drawn;
    container.innerHTML = svg;
    window.MermaidTone.decorate(container, tone, t('mermaidStyleBtnTitle'), null, currentLook(), buildMermaidCardActions(container, diagramCode, tabObj && tabObj.id));
    restoreMermaidFocusIfPending(targetPane, cardIndex, container, paneFocusRestoreSeq);
    } catch (err) {
    removeMermaidLeftovers(id);
    removeMermaidLeftovers(id + '-retry');
    clearMermaidFocusIfPending(targetPane, cardIndex, paneFocusRestoreSeq);
    if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen || root._mermaidSectionGen !== sectionGen || !container.isConnected) return;
    if (err && err.sykiUnsupportedDiagram) {
    container.innerHTML =
    '<div class="mermaid-error mermaid-unsupported" style="color:var(--text-muted);">' +
    '<div>' + escapeHtml(t('mermaidUnsupportedDiagram', { type: err.sykiUnsupportedDiagram })) + '</div>' +
    '<pre style="margin-top:6px;white-space:pre-wrap;"><code>' + escapeHtml(diagramCode) + '</code></pre>' +
    '</div>';
    } else {
    const hint = t('mermaidSyntaxHint');
    container.innerHTML =
    '<div class="mermaid-error" style="color:var(--coral);">' +
    escapeHtml(t('mermaidError')) + escapeHtml(err.message) +
    '<div style="margin-top:4px;font-size:12px;color:var(--text-muted);">' + escapeHtml(hint) + '</div>' +
    '<pre style="margin-top:6px;white-space:pre-wrap;"><code>' + escapeHtml(diagramCode) + '</code></pre>' +
    '</div>';
    }
    }
    });
    });
    }
    };
    let dirtyRoots;
    let isFullRender = false;
    let isRebuild = false;
    let shouldDeduplicateHeadings = false;
    let hasPendingChunks = false;
    if (typeof window.PreviewIncremental?.renderPane === 'function') {
    const result = window.PreviewIncremental.renderPane(targetPane, rawText, {
    mdInstance: S.mdInstance,
    baseDir: baseDir,
    noteDir: noteDir,
    sync: !!(opts && opts.sync),
    onBatch: (batchInfo) => {
    const batchDirty = batchInfo && batchInfo.dirtyElements ? batchInfo.dirtyElements : [];
    const batchHeadings = !!(batchInfo && batchInfo.headingsChanged);
    enhanceRenderedBatch(batchDirty, batchHeadings, !!(batchInfo && batchInfo.done));
    if (targetPane === S.secondaryPreviewPane) invalidateSecondaryScrollAnchors();
    }
    });
    dirtyRoots = result.dirtyElements;
    isFullRender = !!result.fullFallback;
    isRebuild = !!result.isRebuild;
    hasPendingChunks = !!result.pending;
    shouldDeduplicateHeadings = isFullRender
    ? dirtyRoots.length > 0
    : (typeof result.headingsChanged === 'boolean'
    ? result.headingsChanged
    : dirtyRoots.some((root) => root && typeof root.querySelector === 'function' && !!root.querySelector('h1, h2, h3, h4, h5, h6')));
    } else {
    const html = S.mdInstance.render(rawText);
    targetPane.innerHTML = html;
    linkifyVsCodePaths(targetPane, tabObj);
    dirtyRoots = [targetPane];
    isFullRender = true;
    isRebuild = true;
    shouldDeduplicateHeadings = true;
    }
    if (isFullRender || isRebuild) {
    targetPane._mermaidRenderGen = (targetPane._mermaidRenderGen || 0) + 1;
    }
    batchState.paneMermaidGen = targetPane._mermaidRenderGen || 0;
    enhanceRenderedBatch(dirtyRoots, shouldDeduplicateHeadings, !hasPendingChunks);
    if (targetPane === S.secondaryPreviewPane) invalidateSecondaryScrollAnchors();
    let existingNotice = null;
    for (let i = targetPane.children.length - 1; i >= 0; i--) {
    if (targetPane.children[i].classList && targetPane.children[i].classList.contains('preview-large-notice')) {
    existingNotice = targetPane.children[i];
    break;
    }
    }
    if (previewSlice.truncated) {
    const noticeText = t('previewLargeNotice', {
    shown: formatPreviewSize(previewSlice.shownChars),
    total: formatPreviewSize(previewSlice.totalChars)
    });
    if (existingNotice) {
    const msg = existingNotice.querySelector('span');
    if (msg) msg.textContent = noticeText;
    const fullBtn = existingNotice.querySelector('button');
    if (fullBtn) {
    fullBtn.onclick = () => {
    if (tabObj) tabObj._fullPreviewAllowed = true;
    renderMarkdownContentTo(text, targetPane, tabObj, { full: true });
    };
    }
    if (existingNotice !== targetPane.lastElementChild) {
    targetPane.appendChild(existingNotice);
    }
    } else {
    const notice = document.createElement('div');
    notice.className = 'preview-large-notice';
    const msg = document.createElement('span');
    msg.textContent = noticeText;
    const fullBtn = document.createElement('button');
    fullBtn.type = 'button';
    fullBtn.className = 'btn-secondary';
    fullBtn.textContent = t('previewRenderFullBtn');
    fullBtn.onclick = () => {
    if (tabObj) tabObj._fullPreviewAllowed = true;
    renderMarkdownContentTo(text, targetPane, tabObj, { full: true });
    };
    notice.appendChild(msg);
    notice.appendChild(fullBtn);
    targetPane.appendChild(notice);
    }
    } else if (existingNotice && existingNotice.parentNode === targetPane) {
    targetPane.removeChild(existingNotice);
    }
  }
  function linkifyVsCodePaths(container, tabObj) {
    if (!container || !window.PreviewMarkdown) return;
    window.PreviewMarkdown.linkifyVsCodePaths(container, resolvePreviewBaseDir(tabObj));
  }
  function sanitizeMermaidSubgraphs(src) {
    if (typeof window.MermaidTone?.sanitizeSource === 'function') {
    return window.MermaidTone.sanitizeSource(src);
    }
    return String(src || '');
  }
  async function renderPreview() {
    clearPreviewFindHighlights();
    flushActiveImageDrawings(previewPane);
    const activeTab = getActiveTab();
    const tabPath = (activeTab && (activeTab.path || activeTab.title)) || '';
    const renderTask = (async () => {
    if (isTableDocument(tabPath)) {
    await ensureTablePreviewLibrary();
    if (window.TablePreview) {
    if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(previewPane);
    S.previewPaneTabId = null;
    window.TablePreview.renderTablePreview(editorEl.value, previewPane, activeTab);
    return;
    }
    }
    await ensureRendererLibraries();
    renderMarkdownContentTo(editorEl.value, previewPane, activeTab);
    })();
    S.lastPrimaryPreviewRenderPromise = renderTask;
    return renderTask;
  }
  async function renderSecondaryPreview() {
    if (!S.isSplitMode || S.secondaryViewMode !== 'preview') return;
    flushActiveImageDrawings(S.secondaryPreviewPane);
    const secTab = getTab(S.secondaryTabId) || getActiveTab();
    if (!secTab) return;
    if (typeof syncTabContent === 'function') syncTabContent(secTab);
    const tabPath = secTab.path || secTab.title || '';
    const renderTask = (async () => {
    if (isTableDocument(tabPath)) {
    await ensureTablePreviewLibrary();
    if (window.TablePreview) {
    if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(S.secondaryPreviewPane);
    window.TablePreview.renderTablePreview(secTab.content, S.secondaryPreviewPane, secTab);
    return;
    }
    }
    await ensureRendererLibraries();
    renderMarkdownContentTo(secTab.content, S.secondaryPreviewPane, secTab);
    })();
    S.lastSecondaryPreviewRenderPromise = renderTask;
    return renderTask;
  }
    return { openExternalFromHtmlPreview, unwrapFencedHtmlDocument, isTableDocument, flushActiveImageDrawings, renderMarkdownContentTo, sanitizeMermaidSubgraphs, renderPreview, renderSecondaryPreview };
  }
  if (global.__sykiDeferredHost && typeof global.__sykiDeferredHost.register === 'function') {
    global.__sykiDeferredHost.register('preview', initDeferredPreview);
  } else {
    (global.__sykiDeferredQueue = global.__sykiDeferredQueue || []).push(['preview', initDeferredPreview]);
  }
})(typeof window !== 'undefined' ? window : globalThis);
