// Regression tests for coalesced batch drop and startup disk verification toasts in frontend/js/app.js.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const i18nSrc = [
  fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'i18n.js'), 'utf8'),
  fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'i18n_en.js'), 'utf8'),
  fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'i18n_ja.js'), 'utf8'),
].join('\n');
const I18N = vm.runInNewContext(`${i18nSrc}\n;I18N;`, {});
const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'app.js'), 'utf8');

function makeTranslator(lang) {
  return (key, vars) => {
    let s = (I18N[lang] && I18N[lang][key]) || key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
    }
    return s;
  };
}

function extractBlock(src, headerRe) {
  const m = headerRe.exec(src);
  assert.ok(m, `Could not find block matching ${headerRe}`);
  const openIdx = src.indexOf('{', m.index);
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, i + 1);
    }
  }
  throw new Error(`Unclosed block for ${headerRe}`);
}

const openDroppedMediaBatchSrc = extractBlock(appSrc, /async\s+function\s+openDroppedMediaBatch\s*\(/);
const windowDropListenerSrc = (() => {
  const m = /window\.addEventListener\('drop',\s*async\s*\(e\)\s*=>\s*\{/.exec(appSrc);
  assert.ok(m, 'Could not find window drop listener');
  const openIdx = appSrc.indexOf('{', m.index);
  let depth = 0;
  for (let i = openIdx; i < appSrc.length; i++) {
    if (appSrc[i] === '{') depth++;
    else if (appSrc[i] === '}') {
      depth--;
      if (depth === 0) {
        const closeParen = appSrc.indexOf(');', i);
        return appSrc.slice(m.index, closeParen + 2);
      }
    }
  }
  throw new Error('Unclosed window drop listener');
})();
const runVerifyDiskSrc = extractBlock(appSrc, /async\s+function\s+runVerifyRestoredTabsAgainstDiskOnce\s*\(/);

const DROP_MEDIA_MAX_BYTES = 20 * 1024 * 1024;

function makeMediaHarness(lang, opts = {}) {
  const toasts = [];
  const createdTabs = [];
  const taskUpdates = [];
  let dropHandler = null;
  const ctx = {
    DROP_MEDIA_MAX_BYTES,
    DROP_MEDIA_PARALLEL: 3,
    DROP_CONFIRM_FILES: 99,
    droppedMediaPending: new Map(),
    t: makeTranslator(lang),
    showMessage: (msg, duration, options) => {
      toasts.push({ msg, duration, opts: options || null });
    },
    genReqId: (prefix) => prefix + '1',
    readDroppedMedia: opts.readDroppedMedia || (async () => ({ text: 'hello' })),
    createTab: (title, content, filePath, encoding) => {
      const tab = { title, content, path: filePath || '', encoding: encoding || 'UTF-8' };
      createdTabs.push(tab);
      return tab;
    },
    armAutoSave: () => {},
    renderTabs: () => {},
    getDropZones: () => null,
    dropLinkEditor: () => null,
    editorUnderPointer: () => null,
    customConfirm: async () => true,
    droppedMediaKind: (file) => (/\.(png|jpg|mp3|wav)$/i.test(file.name) ? (/\.(mp3|wav)$/i.test(file.name) ? 'audio' : 'image') : ''),
    looksLikeTextFile: async (file) => /\.(txt|md)$/i.test(file.name),
    resolveDroppedFilePath: async () => '',
    console,
    window: {
      backend: opts.backend !== undefined ? opts.backend : { processDroppedMedia: () => {} },
      TaskManager: {
        addTask: () => {},
        updateTask: (id, patch) => { taskUpdates.push({ id, patch }); },
      },
      FileAnchor: null,
      addEventListener: (name, fn) => {
        if (name === 'drop') dropHandler = fn;
      },
    },
  };
  vm.runInNewContext(`${openDroppedMediaBatchSrc}\n${windowDropListenerSrc}`, ctx);
  return { ctx, toasts, createdTabs, taskUpdates, getDropHandler: () => dropHandler };
}

for (const lang of ['en', 'ja']) {
  const t = makeTranslator(lang);

  // 1. openDroppedMediaBatch: processDroppedMedia unavailable
  {
    const h1 = makeMediaHarness(lang, { backend: {} });
    await h1.ctx.openDroppedMediaBatch([{ file: { name: 'a.png', size: 10 }, kind: 'image' }]);
    assert.equal(h1.toasts.length, 1, `${lang}: single unavailable media emits 1 toast`);
    assert.equal(h1.toasts[0].msg, t('dropNotTextFile', { name: 'a.png' }));

    const h2 = makeMediaHarness(lang, { backend: {} });
    await h2.ctx.openDroppedMediaBatch([
      { file: { name: 'a.png', size: 10 }, kind: 'image' },
      { file: { name: 'b.png', size: 10 }, kind: 'image' },
    ]);
    assert.equal(h2.toasts.length, 1, `${lang}: multi unavailable media emits 1 summary toast`);
    assert.equal(h2.toasts[0].msg, t('dropNotTextFileMany', { count: 2 }));
    assert.equal(h2.toasts[0].opts && h2.toasts[0].opts.important, true);
  }

  // 2. openDroppedMediaBatch: oversized filtering
  {
    const big = DROP_MEDIA_MAX_BYTES + 1;
    // All oversized (1 item) -> single-item message
    const h1 = makeMediaHarness(lang);
    await h1.ctx.openDroppedMediaBatch([{ file: { name: 'big.png', size: big }, kind: 'image' }]);
    assert.equal(h1.toasts.length, 1);
    assert.equal(h1.toasts[0].msg, t('dropMediaTooLarge', { name: 'big.png' }));
    assert.equal(h1.toasts[0].opts && h1.toasts[0].opts.important, true);

    // All oversized (2 items) -> 1 summary message
    const h2 = makeMediaHarness(lang);
    await h2.ctx.openDroppedMediaBatch([
      { file: { name: 'big1.png', size: big }, kind: 'image' },
      { file: { name: 'big2.png', size: big }, kind: 'image' },
    ]);
    assert.equal(h2.toasts.length, 1);
    assert.equal(h2.toasts[0].msg, t('dropMediaTooLargeMany', { count: 2 }));
    assert.equal(h2.toasts[0].opts && h2.toasts[0].opts.important, true);

    // Oversized + readable -> 1 working+warning toast marked important, then 1 done toast
    const h3 = makeMediaHarness(lang);
    await h3.ctx.openDroppedMediaBatch([
      { file: { name: 'big1.png', size: big }, kind: 'image' },
      { file: { name: 'big2.png', size: big }, kind: 'image' },
      { file: { name: 'ok.png', size: 100 }, kind: 'image' },
    ]);
    assert.equal(h3.toasts.length, 2, `${lang}: oversized+readable emits 1 working+warning and 1 done toast`);
    assert.equal(h3.toasts[0].opts && h3.toasts[0].opts.important, true);
    assert.ok(h3.toasts[0].msg.includes(t('dropMediaWorkingImage', { name: 'ok.png' })));
    assert.ok(h3.toasts[0].msg.includes(t('dropMediaTooLargeMany', { count: 2 })));
    assert.equal(h3.toasts[1].msg, t('dropMediaDone', { name: 'ok.png' }));
  }

  // 3. openDroppedMediaBatch: worker failures (partial, all-single, all-many)
  {
    // Partial failure (2 ok, 1 failed) -> 1 working toast + 1 final { important: true } summary toast
    const hPartial = makeMediaHarness(lang, {
      readDroppedMedia: async (file) => (file.name === 'bad.png' ? { error: 'OCR error' } : { text: 'ok' }),
    });
    await hPartial.ctx.openDroppedMediaBatch([
      { file: { name: 'a.png', size: 10 }, kind: 'image' },
      { file: { name: 'bad.png', size: 10 }, kind: 'image' },
      { file: { name: 'b.png', size: 10 }, kind: 'image' },
    ]);
    assert.equal(hPartial.toasts.length, 2, `${lang}: partial failure must not emit per-file error + overwrite`);
    assert.equal(hPartial.toasts[0].msg, t('dropMediaWorkingMany', { n: 3 }));
    assert.equal(hPartial.toasts[1].msg, t('dropMediaDoneWithFailed', { done: 2, failed: 1 }));
    assert.equal(hPartial.toasts[1].opts && hPartial.toasts[1].opts.important, true);
    assert.equal(hPartial.createdTabs.length, 1);

    // All failed (1 item) -> preserves detailed single-item error
    const hFailOne = makeMediaHarness(lang, {
      readDroppedMedia: async () => ({ error: 'timeout' }),
    });
    await hFailOne.ctx.openDroppedMediaBatch([{ file: { name: 'only.png', size: 10 }, kind: 'image' }]);
    assert.equal(hFailOne.toasts.length, 2);
    assert.equal(hFailOne.toasts[1].msg, t('dropMediaFailed', { name: 'only.png', err: 'timeout' }));
    assert.equal(hFailOne.toasts[1].opts && hFailOne.toasts[1].opts.important, true);
    assert.equal(hFailOne.createdTabs.length, 0);

    // All failed (3 items) -> 1 summary error toast
    const hFailMany = makeMediaHarness(lang, {
      readDroppedMedia: async () => ({ error: 'timeout' }),
    });
    await hFailMany.ctx.openDroppedMediaBatch([
      { file: { name: '1.png', size: 10 }, kind: 'image' },
      { file: { name: '2.png', size: 10 }, kind: 'image' },
      { file: { name: '3.png', size: 10 }, kind: 'image' },
    ]);
    assert.equal(hFailMany.toasts.length, 2);
    assert.equal(hFailMany.toasts[1].msg, t('dropMediaFailedMany', { count: 3 }));
    assert.equal(hFailMany.toasts[1].opts && hFailMany.toasts[1].opts.important, true);
  }

  // 4. window drop handler: rejected non-text batching and mixed drop with media
  {
    const h1 = makeMediaHarness(lang);
    await h1.getDropHandler()({
      dataTransfer: { files: [{ name: 'archive.zip', size: 10 }] },
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(h1.toasts.length, 1);
    assert.equal(h1.toasts[0].msg, t('dropNotTextFile', { name: 'archive.zip' }));

    const hMany = makeMediaHarness(lang);
    await hMany.getDropHandler()({
      dataTransfer: {
        files: [
          { name: 'a.zip', size: 10 },
          { name: 'b.bin', size: 10 },
          { name: 'c.exe', size: 10 },
        ],
      },
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(hMany.toasts.length, 1, `${lang}: multiple rejected non-text files emit 1 toast`);
    assert.equal(hMany.toasts[0].msg, t('dropNotTextFileMany', { count: 3 }));
    assert.equal(hMany.toasts[0].opts && hMany.toasts[0].opts.important, true);

    // Mixed drop: rejected non-text + readable media -> working toast combines rejection warning (not overwritten)
    let resolveMedia;
    const mediaWait = new Promise((r) => { resolveMedia = r; });
    const hMixed = makeMediaHarness(lang, {
      readDroppedMedia: async () => {
        await mediaWait;
        return { text: 'ocr text' };
      },
    });
    await hMixed.getDropHandler()({
      dataTransfer: {
        files: [
          { name: 'archive.zip', size: 10 },
          { name: 'photo.png', size: 10 },
        ],
      },
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(hMixed.toasts.length, 1, `${lang}: mixed drop must combine rejection warning with working toast`);
    assert.equal(hMixed.toasts[0].opts && hMixed.toasts[0].opts.important, true);
    assert.ok(hMixed.toasts[0].msg.includes(t('dropMediaWorkingImage', { name: 'photo.png' })));
    assert.ok(hMixed.toasts[0].msg.includes(t('dropNotTextFile', { name: 'archive.zip' })));
    resolveMedia();
  }

  // 5. runVerifyRestoredTabsAgainstDiskOnce: combined refreshed + missing vs single conditions
  {
    const runDiskVerify = async (tabsSpec, entries) => {
      const toasts = [];
      let renderCount = 0;
      const tabs = tabsSpec.map((tb) => ({ ...tb }));
      const ctx = {
        tabs,
        t,
        showMessage: (msg, duration, opts) => { toasts.push({ msg, duration, opts: opts || null }); },
        getTab: (id) => tabs.find((x) => x.id === id),
        tabHasUnsavedText: () => false,
        flagDiskConflict: () => {},
        reconcileWithDisk: () => 'refreshed',
        renderTabs: () => { renderCount++; },
        window: {
          DiskSync: { planExternalChange: () => 'reload' },
          backend: {
            checkFilesDiskSig: async () => entries,
            readFileByPath: async (p) => ({ content: 'new:' + p }),
          },
        },
      };
      vm.runInNewContext(runVerifyDiskSrc, ctx);
      await ctx.runVerifyRestoredTabsAgainstDiskOnce();
      return { toasts, renderCount };
    };

    // Both refreshed and missing -> ONE combined { important: true } toast
    const both = await runDiskVerify(
      [
        { id: 1, title: 'a.md', path: '/a.md', diskSig: 'old' },
        { id: 2, title: 'b.md', path: '/b.md', diskSig: 'old' },
        { id: 3, title: 'c.md', path: '/c.md', diskSig: 'old' },
      ],
      [
        { ok: true, sig: 'new1' },
        { ok: false },
        { ok: false },
      ]
    );
    assert.equal(both.toasts.length, 1, `${lang}: refreshed+missing must emit 1 combined toast`);
    assert.equal(both.toasts[0].msg, t('diskChangedAndMissingWhileClosed', { refreshed: 1, missing: 2 }));
    assert.equal(both.toasts[0].opts && both.toasts[0].opts.important, true);
    assert.equal(both.renderCount, 1);

    // Only 1 refreshed -> single-item diskChangedWhileClosed
    const onlyRefreshed1 = await runDiskVerify(
      [{ id: 1, title: 'a.md', path: '/a.md', diskSig: 'old' }],
      [{ ok: true, sig: 'new1' }]
    );
    assert.equal(onlyRefreshed1.toasts.length, 1);
    assert.equal(onlyRefreshed1.toasts[0].msg, t('diskChangedWhileClosed', { title: 'a.md' }));

    // Only 2 refreshed -> diskChangedWhileClosedMany
    const onlyRefreshed2 = await runDiskVerify(
      [
        { id: 1, title: 'a.md', path: '/a.md', diskSig: 'old' },
        { id: 2, title: 'b.md', path: '/b.md', diskSig: 'old' },
      ],
      [{ ok: true, sig: 'new1' }, { ok: true, sig: 'new2' }]
    );
    assert.equal(onlyRefreshed2.toasts.length, 1);
    assert.equal(onlyRefreshed2.toasts[0].msg, t('diskChangedWhileClosedMany', { count: 2 }));

    // Only 1 missing -> single-item diskMissingWhileClosed with { important: true }
    const onlyMissing1 = await runDiskVerify(
      [{ id: 1, title: 'gone.md', path: '/gone.md', diskSig: 'old' }],
      [{ ok: false }]
    );
    assert.equal(onlyMissing1.toasts.length, 1);
    assert.equal(onlyMissing1.toasts[0].msg, t('diskMissingWhileClosed', { title: 'gone.md' }));
    assert.equal(onlyMissing1.toasts[0].opts && onlyMissing1.toasts[0].opts.important, true);
  }
}

console.log('PASS: batch drop and startup disk verification toasts coalesce cleanly in EN and JA');
