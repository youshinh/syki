// Unit tests for:
// 1. Initial-DOM boot CSS hiding contract (frontend.boot_css_initial_hiding).
// 2. Concurrent ensureDeferredBootCss() promise deduplication, loaded-flag timing,
//    stylesheet insertion order, and error-retry behavior in frontend/js/app.js.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  checkBootCssInitialHidingContract,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

function extractBraceBlock(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start !== -1, `Could not locate "${signature}" in app.js`);
  const braceStart = source.indexOf('{', start);
  assert.ok(braceStart !== -1, `Could not locate opening brace for "${signature}"`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unclosed brace block for "${signature}"`);
}

// 1. Repository passes frontend.boot_css_initial_hiding and keeps all 4 deferred CSS files in DEFERRED_BOOT_CSS.
{
  const res = checkBootCssInitialHidingContract(REPO_ROOT);
  assert.equal(res.ok, true, `checkBootCssInitialHidingContract failed: ${res.detail}`);
  assert.equal(res.status, 'pass');

  const all = runStaticChecks(REPO_ROOT);
  assert.ok(
    'frontend.boot_css_initial_hiding' in all.checks,
    'runStaticChecks must include frontend.boot_css_initial_hiding',
  );
  assert.equal(all.checks['frontend.boot_css_initial_hiding'].ok, true);

  const buildRs = fs.readFileSync(path.join(REPO_ROOT, 'crates', 'syki-win', 'build.rs'), 'utf8');
  const deferredMatch = buildRs.match(/const\s+DEFERRED_BOOT_CSS\s*:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
  assert.ok(deferredMatch, 'crates/syki-win/build.rs must define DEFERRED_BOOT_CSS');
  for (const rel of ['css/preview.css', 'css/panels.css', 'css/modals.css', 'css/agent.css']) {
    assert.ok(
      deferredMatch[1].includes(`"${rel}"`),
      `DEFERRED_BOOT_CSS must keep ${rel} deferred`,
    );
  }
}

// 2. Synthetic negative test: initial-DOM elements relying on hiding rules only in DEFERRED_BOOT_CSS must fail.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-boot-css-hiding-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'frontend', 'css'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'crates', 'syki-win'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'crates', 'syki-win', 'build.rs'),
      'const DEFERRED_BOOT_CSS: &[&str] = &["css/modals.css", "css/preview.css"];\n',
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'frontend', 'index.html'),
      [
        '<!DOCTYPE html><html><head>',
        '<link rel="stylesheet" href="css/style.css">',
        '<link rel="stylesheet" href="css/modals.css">',
        '<link rel="stylesheet" href="css/preview.css">',
        '</head><body>',
        '<a id="skip-to-editor" class="skip-link">Skip</a>',
        '<h1 id="workspace-heading" class="visually-hidden">Heading</h1>',
        '<button id="btn-preview-print" class="preview-print-btn">Print</button>',
        '</body></html>',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(tmpRoot, 'frontend', 'css', 'style.css'), '.hidden { display: none !important; }\n');
    fs.writeFileSync(
      path.join(tmpRoot, 'frontend', 'css', 'modals.css'),
      [
        '.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }',
        '.skip-link { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'frontend', 'css', 'preview.css'),
      '.preview-print-btn { display: none; }\n',
    );

    const failRes = checkBootCssInitialHidingContract(tmpRoot);
    assert.equal(failRes.ok, false, 'deferred-only initial-DOM hiding rules must fail');
    assert.equal(failRes.status, 'fail');
    assert.match(failRes.detail, /\.skip-link/);
    assert.match(failRes.detail, /\.visually-hidden/);
    assert.match(failRes.detail, /\.preview-print-btn/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 3. Runtime tests for loadStylesheet() + ensureDeferredBootCss() extracted from frontend/js/app.js.
const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'app.js'), 'utf8');
const loadStylesheetSrc = extractBraceBlock(appSrc, 'function loadStylesheet(href, before)');
const ensureDeferredCssSrc = extractBraceBlock(appSrc, 'function ensureDeferredBootCss()');

function makeDeferredCssHarness({ cssUrl = '/__boot_deferred.css', headIds = ['syki-boot-css', 'syki-chrome-css', 'syki-user-css'] } = {}) {
  const headChildren = [];
  const head = {
    children: headChildren,
    insertBefore(node, ref) {
      const idx = headChildren.indexOf(ref);
      assert.ok(idx !== -1, 'reference node must be a child of document.head');
      node.parentNode = head;
      headChildren.splice(idx, 0, node);
      return node;
    },
    appendChild(node) {
      node.parentNode = head;
      headChildren.push(node);
      return node;
    },
    removeChild(node) {
      const idx = headChildren.indexOf(node);
      if (idx !== -1) headChildren.splice(idx, 1);
      node.parentNode = null;
      return node;
    },
  };
  for (const id of headIds) {
    head.appendChild({ tagName: 'STYLE', id });
  }

  const createdLinks = [];
  const document = {
    head,
    createElement(tag) {
      assert.equal(tag, 'link');
      const link = { tagName: 'LINK', rel: '', href: '', onload: null, onerror: null, parentNode: null };
      createdLinks.push(link);
      return link;
    },
    getElementById(id) {
      return headChildren.find((el) => el.id === id) || null;
    },
  };

  const window = {
    __bootDeferredCSS: cssUrl,
    __bootDeferredCSSLoaded: false,
  };

  const ctx = { window, document, Promise, Error };
  vm.runInNewContext(
    `${loadStylesheetSrc}\nlet deferredBootCssPromise = null;\n${ensureDeferredCssSrc}`,
    ctx,
  );
  return { ctx, window, headChildren, createdLinks };
}

// 3a. Concurrent callers share one unresolved promise, keep __bootDeferredCSSLoaded false until onload,
//     and insert /__boot_deferred.css before #syki-chrome-css (which is before #syki-user-css).
{
  const h = makeDeferredCssHarness();
  const p1 = h.ctx.ensureDeferredBootCss();
  const p2 = h.ctx.ensureDeferredBootCss();

  assert.strictEqual(p1, p2, 'concurrent ensureDeferredBootCss() calls must return the same in-flight promise');
  assert.equal(h.createdLinks.length, 1, 'concurrent callers must create only one <link> element');
  assert.equal(h.window.__bootDeferredCSSLoaded, false, '__bootDeferredCSSLoaded must stay false while stylesheet is pending');

  // Verify insertion order: syki-boot-css -> link -> syki-chrome-css -> syki-user-css
  const link = h.createdLinks[0];
  assert.equal(link.rel, 'stylesheet');
  assert.equal(link.href, '/__boot_deferred.css');
  assert.equal(h.headChildren.indexOf(link), 1, 'deferred stylesheet must be inserted immediately before #syki-chrome-css');
  assert.equal(h.headChildren[2].id, 'syki-chrome-css');
  assert.equal(h.headChildren[3].id, 'syki-user-css');

  let p1Settled = false;
  let p2Settled = false;
  p1.then(() => { p1Settled = true; });
  p2.then(() => { p2Settled = true; });
  await Promise.resolve();
  assert.equal(p1Settled, false, 'first caller must remain pending until link onload fires');
  assert.equal(p2Settled, false, 'second caller must remain pending until link onload fires');

  // Fire onload
  link.onload();
  await Promise.all([p1, p2]);
  assert.equal(p1Settled, true);
  assert.equal(p2Settled, true);
  assert.equal(h.window.__bootDeferredCSSLoaded, true, '__bootDeferredCSSLoaded must become true after onload resolves');

  // Subsequent calls resolve immediately without adding another <link>
  await h.ctx.ensureDeferredBootCss();
  assert.equal(h.createdLinks.length, 1);
}

// 3b. When #syki-chrome-css is absent, /__boot_deferred.css inserts before #syki-user-css.
{
  const h = makeDeferredCssHarness({ headIds: ['syki-boot-css', 'syki-user-css'] });
  const p = h.ctx.ensureDeferredBootCss();
  const link = h.createdLinks[0];
  assert.equal(h.headChildren.indexOf(link), 1, 'deferred stylesheet must be inserted before #syki-user-css');
  assert.equal(h.headChildren[2].id, 'syki-user-css');
  link.onload();
  await p;
  assert.equal(h.window.__bootDeferredCSSLoaded, true);
}

// 3c. On load error, promise rejects, __bootDeferredCSSLoaded stays false, failed <link> is removed,
//     deferredBootCssPromise is cleared, and a subsequent call retries and succeeds.
{
  const h = makeDeferredCssHarness();
  const p1 = h.ctx.ensureDeferredBootCss();
  const p2 = h.ctx.ensureDeferredBootCss();
  assert.strictEqual(p1, p2);
  assert.equal(h.createdLinks.length, 1);

  const failedLink = h.createdLinks[0];
  failedLink.onerror(new Error('network error'));

  await assert.rejects(p1, /network error/);
  await assert.rejects(p2, /network error/);
  assert.equal(h.window.__bootDeferredCSSLoaded, false, '__bootDeferredCSSLoaded must remain false on error');
  assert.equal(h.headChildren.includes(failedLink), false, 'failed <link> must be removed from document.head');

  // Retry succeeds
  const pRetry = h.ctx.ensureDeferredBootCss();
  assert.notStrictEqual(pRetry, p1, 'retry after error must create a fresh promise');
  assert.equal(h.createdLinks.length, 2, 'retry must create a new <link> element');
  const retryLink = h.createdLinks[1];
  retryLink.onload();
  await pRetry;
  assert.equal(h.window.__bootDeferredCSSLoaded, true);
  assert.equal(h.headChildren.includes(retryLink), true);
}

// 3d. Empty __bootDeferredCSS resolves immediately with no <link> created.
{
  const h = makeDeferredCssHarness({ cssUrl: '' });
  await h.ctx.ensureDeferredBootCss();
  assert.equal(h.createdLinks.length, 0);
  assert.equal(h.window.__bootDeferredCSSLoaded, false);
}

console.log('boot_css_hiding_and_loader_test.mjs: all assertions passed');
