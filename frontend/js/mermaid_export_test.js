// Regression tests for Mermaid PNG transparent export, Save PNG toast, and localized error hint.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');

const PREVIEW_SRC = fs.readFileSync(path.join(__dirname, 'deferred_preview.js'), 'utf8');
const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8') + '\n' + PREVIEW_SRC;
const I18N_SRC = [
  fs.readFileSync(path.join(__dirname, 'i18n.js'), 'utf8'),
  fs.readFileSync(path.join(__dirname, 'i18n_en.js'), 'utf8'),
  fs.readFileSync(path.join(__dirname, 'i18n_ja.js'), 'utf8'),
].join('\n');

const RASTERIZE_SRC = extractFunctionSource(APP_SRC, 'async function rasterizeMermaidSvgToCanvas(');
const SAVE_PNG_SRC = extractFunctionSource(APP_SRC, 'async function saveMermaidDiagramAsPng(');

function createClassList(classes) {
  const set = new Set(classes || []);
  return {
    contains(name) { return set.has(name); },
  };
}

function createFakeSvg() {
  const attrs = { viewBox: '0 0 200 100', xmlns: 'http://www.w3.org/2000/svg' };
  const el = {
    getAttribute(name) { return attrs[name] ?? null; },
    setAttribute(name, val) { attrs[name] = String(val); },
    removeAttribute(name) { delete attrs[name]; },
    getBoundingClientRect() { return { width: 200, height: 100 }; },
    cloneNode() { return el; },
  };
  return el;
}

function createRasterizeHarness(opts = {}) {
  const fillCalls = [];
  const drawCalls = [];
  const cssVars = Object.assign({
    '--bg-mermaid-dark': '#1e2028',
    '--bg-mermaid-light': '#ffffff',
    '--bg-main': '#18181b',
    '--bg-html-page': '#fafafa',
    '--page': '#121212',
  }, opts.cssVars || {});

  const container = {
    classList: createClassList(opts.classes || []),
  };
  const bodyToken = { __isBody: true };
  const fakeSvg = createFakeSvg();

  const ctx2d = {
    fillStyle: '',
    imageSmoothingEnabled: false,
    imageSmoothingQuality: '',
    fillRect(x, y, w, h) {
      fillCalls.push({ fillStyle: this.fillStyle, x, y, w, h });
    },
    drawImage(img, x, y, w, h) {
      drawCalls.push({ src: img.src, x, y, w, h });
    },
  };

  class FakeImage {
    set src(val) {
      this._src = val;
      if (typeof this.onload === 'function') this.onload();
    }
    get src() { return this._src; }
  }

  class FakeXMLSerializer {
    serializeToString() { return '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"></svg>'; }
  }

  const sandbox = {
    window: {
      devicePixelRatio: 1,
      getComputedStyle(target) {
        if (target === bodyToken) {
          return {
            getPropertyValue(prop) { return cssVars[prop] || ''; },
          };
        }
        return {
          backgroundColor: opts.computedBg !== undefined ? opts.computedBg : 'rgba(0, 0, 0, 0)',
        };
      },
    },
    document: {
      body: bodyToken,
      createElement(tag) {
        assert.equal(tag, 'canvas');
        return {
          width: 0,
          height: 0,
          getContext(kind) {
            assert.equal(kind, '2d');
            return ctx2d;
          },
        };
      },
    },
    mermaidExportSvg: async () => fakeSvg,
    XMLSerializer: FakeXMLSerializer,
    TextEncoder,
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
    Image: FakeImage,
  };

  vm.runInNewContext(`${RASTERIZE_SRC}\nthis.__exports = { rasterizeMermaidSvgToCanvas };`, sandbox);
  return {
    container,
    fillCalls,
    drawCalls,
    rasterize: () => sandbox.__exports.rasterizeMermaidSvgToCanvas(container),
  };
}

async function runTests() {
  // 1. Transparent card skips opaque fallback and ctx.fillRect (light tone)
  {
    const h = createRasterizeHarness({
      classes: ['mermaid-card', 'tone-light', 'mermaid-bg-transparent'],
      computedBg: 'rgba(0, 0, 0, 0)',
    });
    const canvas = await h.rasterize();
    assert.ok(canvas.width >= 2400, 'canvas scales up to export width');
    assert.equal(h.fillCalls.length, 0, 'transparent card must not call ctx.fillRect');
    assert.equal(h.drawCalls.length, 1, 'SVG image must still be drawn onto canvas');
  }

  // 2. Transparent card skips opaque fallback and ctx.fillRect (dark tone)
  {
    const h = createRasterizeHarness({
      classes: ['mermaid-card', 'tone-dark', 'mermaid-bg-transparent'],
      computedBg: 'transparent',
    });
    await h.rasterize();
    assert.equal(h.fillCalls.length, 0, 'dark-tone transparent card must not call ctx.fillRect');
    assert.equal(h.drawCalls.length, 1);
  }

  // 3. Non-transparent card with unset/transparent computed bg keeps light theme fallback
  {
    const h = createRasterizeHarness({
      classes: ['mermaid-card', 'tone-light'],
      computedBg: 'rgba(0, 0, 0, 0)',
    });
    await h.rasterize();
    assert.equal(h.fillCalls.length, 1, 'non-transparent light card must fill background');
    assert.equal(h.fillCalls[0].fillStyle, '#ffffff');
  }

  // 4. Non-transparent card with unset/transparent computed bg keeps dark theme fallback
  {
    const h = createRasterizeHarness({
      classes: ['mermaid-card', 'tone-dark'],
      computedBg: 'transparent',
    });
    await h.rasterize();
    assert.equal(h.fillCalls.length, 1, 'non-transparent dark card must fill background');
    assert.equal(h.fillCalls[0].fillStyle, '#1e2028');
  }

  // 5. Non-transparent card with explicit computed bg preserves its rendered color
  {
    const h = createRasterizeHarness({
      classes: ['mermaid-card', 'mermaid-bg-gray'],
      computedBg: 'rgb(241, 245, 249)',
    });
    await h.rasterize();
    assert.equal(h.fillCalls.length, 1);
    assert.equal(h.fillCalls[0].fillStyle, 'rgb(241, 245, 249)');
  }

  // 6. saveMermaidDiagramAsPng shows localized mermaidImageDownloaded toast on success
  {
    const fullI18n = vm.runInNewContext(`${I18N_SRC}\n;I18N;`, {});
    for (const lang of ['en', 'ja']) {
      const messages = [];
      const downloads = [];
      const sandbox = {
        rasterizeMermaidSvgToCanvas: async () => ({ fake: true }),
        downloadCanvasAsPng: (canvas, filename) => downloads.push({ canvas, filename }),
        showMessage: (msg, ms, opts) => messages.push({ msg, ms, opts }),
        t: (key) => fullI18n[lang][key] || key,
        Date: { now: () => 1700000000000 },
        console: { warn: () => {} },
      };
      vm.runInNewContext(`${SAVE_PNG_SRC}\nthis.__exports = { saveMermaidDiagramAsPng };`, sandbox);
      await sandbox.__exports.saveMermaidDiagramAsPng({});
      assert.equal(downloads.length, 1, `${lang}: downloadCanvasAsPng called once`);
      assert.equal(downloads[0].filename, 'diagram_1700000000000.png');
      assert.equal(messages.length, 1, `${lang}: toast shown once`);
      assert.equal(messages[0].msg, fullI18n[lang].mermaidImageDownloaded);
      assert.equal(messages[0].ms, 3500);
    }
  }

  // 7. saveMermaidDiagramAsPng surfaces error toast without download toast when rasterization fails
  {
    const messages = [];
    let downloadCalled = false;
    const sandbox = {
      rasterizeMermaidSvgToCanvas: async () => { throw new Error('SVG missing'); },
      downloadCanvasAsPng: () => { downloadCalled = true; },
      showMessage: (msg, ms, opts) => messages.push({ msg, ms, opts }),
      t: (key, vars) => (key === 'mermaidExportError' ? `ERR:${vars.err}` : key),
      Date,
      console: { warn: () => {} },
    };
    vm.runInNewContext(`${SAVE_PNG_SRC}\nthis.__exports = { saveMermaidDiagramAsPng };`, sandbox);
    await sandbox.__exports.saveMermaidDiagramAsPng({});
    assert.equal(downloadCalled, false);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].msg, 'ERR:SVG missing');
    assert.equal(messages[0].ms, 4000);
    assert.deepEqual({ ...messages[0].opts }, { important: true });
  }

  // 8. Preview Mermaid syntax error card uses localized mermaidSyntaxHint in both EN and JA
  {
    const fullI18n = vm.runInNewContext(`${I18N_SRC}\n;I18N;`, {});
    assert.ok(
      APP_SRC.includes("const hint = t('mermaidSyntaxHint');"),
      'preview Mermaid error card must look up t(\'mermaidSyntaxHint\')'
    );
    assert.ok(
      !APP_SRC.includes("const hint = '例: subgraph id[\"名前\"] のように引用符で囲むと描画できます。';"),
      'preview Mermaid error card must not hardcode the Japanese syntax hint'
    );
    assert.equal(typeof fullI18n.en.mermaidSyntaxHint, 'string');
    assert.equal(typeof fullI18n.ja.mermaidSyntaxHint, 'string');
    assert.ok(fullI18n.en.mermaidSyntaxHint.length > 0);
    assert.ok(fullI18n.ja.mermaidSyntaxHint.length > 0);
    assert.ok(
      !/[\u3040-\u30ff\u4e00-\u9faf]/.test(fullI18n.en.mermaidSyntaxHint),
      'English mermaidSyntaxHint must not contain Japanese characters'
    );
  }

  console.log('mermaid_export_test.js: all tests passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
