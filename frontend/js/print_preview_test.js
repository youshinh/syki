// Unit tests for print_preview.js: what happens to the preview before it is printed (the images are waited for, a diagram in the dark
// tone is drawn again in the light one) and how it is put back. A tiny fake DOM and a fake Mermaid; the real paper look is css/print.css,
// checked in a browser (tests/smoke/97_print_preview.mjs).
const assert = require('assert');

global.window = global;

// ---- a fake DOM: just enough tree for children, classes, dataset and innerHTML ------------------------------------------------
class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.parent = null;
    this.classes = new Set();
    this.dataset = {};
    this.listeners = {};
    this.html = '';
  }
  get firstChild() { return this.children[0] || null; }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n.isRoot === true; }
  get ownerDocument() { return fakeDocument; }
  get classList() { const c = this.classes; return { add: (x) => c.add(x), remove: (x) => c.delete(x), contains: (x) => c.has(x) }; }
  appendChild(child) {
    if (child.isFragment) { while (child.children.length) this.appendChild(child.children[0]); return child; }
    if (child.parent) child.parent.removeChild(child);
    child.parent = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parent = null; return child; }
  set innerHTML(h) { this.children.forEach((c) => { c.parent = null; }); this.children = []; const svg = new Node('svg'); svg.html = h; this.appendChild(svg); }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
}
const fakeDocument = {
  createElement: (tag) => new Node(tag),
  createDocumentFragment: () => { const f = new Node('#fragment'); f.isFragment = true; return f; }
};

function pane(...children) {
  const p = new Node('div');
  p.isRoot = true;
  children.forEach((c) => p.appendChild(c));
  p.querySelectorAll = (sel) => {
    const out = [];
    const walk = (n) => n.children.forEach((c) => {
      if (sel === 'img' && c.tag === 'img') out.push(c);
      if (sel === 'pre.mermaid-card.tone-dark' && c.tag === 'pre' && c.classes.has('mermaid-card') && c.classes.has('tone-dark')) out.push(c);
      if (sel === 'pre code.language-mermaid' && c.tag === 'code' && c.classes.has('language-mermaid') && c.parent && c.parent.tag === 'pre') out.push(c);
      walk(c);
    });
    walk(p);
    return out;
  };
  return p;
}

function card(tone, source) {
  const c = new Node('pre');
  c.classes.add('mermaid-card');
  c.classes.add('tone-' + tone);
  if (source) c.dataset.mermaidSrc = source;
  const svg = new Node('svg'); svg.html = 'dark drawing';
  const btn = new Node('button'); btn.addEventListener('click', () => {});
  c.appendChild(svg);
  c.appendChild(btn);
  return { card: c, svg, btn };
}

let mermaidCalls;
function installMermaid(render) {
  mermaidCalls = { initialize: [], render: [] };
  global.mermaid = {
    initialize: (cfg) => mermaidCalls.initialize.push(cfg),
    render: async (id, src) => { mermaidCalls.render.push([id, src]); return render(id, src); }
  };
  global.MermaidTone = require('./mermaid_tone.js');
}

const PP = require('./print_preview.js');

async function testDarkDiagramsAreDrawnAgainInTheLightToneAndPutBack() {
  installMermaid(async (id, src) => ({ svg: '<svg>light ' + src + '</svg>' }));
  const dark = card('dark', 'graph LR; A-->B');
  const light = card('light', 'graph LR; C-->D'); // already light: left alone
  const bare = card('dark', ''); // no source kept (drawn by an older page): left alone
  const p = pane(dark.card, light.card, bare.card);
  let resets = 0;
  const restore = await PP.prepare(p, { resetMermaid: () => resets++ });

  assert.deepStrictEqual(mermaidCalls.render.map((c) => c[1]), ['graph LR; A-->B'], 'only the dark card with a source is drawn again');
  assert.strictEqual(mermaidCalls.initialize.length, 1);
  assert.strictEqual(mermaidCalls.initialize[0].theme, 'default', 'the light tone is Mermaid\'s default theme');
  assert.strictEqual(mermaidCalls.initialize[0].securityLevel, 'strict', 'the security level is the same as ever');
  assert.strictEqual(resets, 1, 'Mermaid goes back to the tone of the settings as soon as the drawing is done');
  assert.ok(dark.card.classes.has('tone-light') && !dark.card.classes.has('tone-dark'));
  assert.strictEqual(dark.card.children.length, 1);
  assert.ok(/light graph LR; A-->B/.test(dark.card.children[0].html), 'the card holds the light drawing');
  assert.ok(light.card.classes.has('tone-light') && light.card.children[0] === light.svg, 'a light card is not touched');
  assert.ok(bare.card.classes.has('tone-dark') && bare.card.children[0] === bare.svg, 'a card with no source is not touched');

  restore();
  assert.ok(dark.card.classes.has('tone-dark') && !dark.card.classes.has('tone-light'));
  assert.deepStrictEqual(dark.card.children, [dark.svg, dark.btn], 'the very same children come back, so the tone button still has its listener');
  assert.strictEqual(dark.btn.listeners.click.length, 1);
  restore(); // twice is harmless
  assert.deepStrictEqual(dark.card.children, [dark.svg, dark.btn]);
}

async function testAFailingDiagramPrintsAsItIsAndTheRestIsDone() {
  installMermaid(async (id, src) => { if (src === 'bad') throw new Error('syntax'); return { svg: '<svg>ok ' + src + '</svg>' }; });
  const bad = card('dark', 'bad');
  const good = card('dark', 'good');
  let resets = 0;
  const restore = await PP.prepare(pane(bad.card, good.card), { resetMermaid: () => resets++ });
  assert.ok(bad.card.classes.has('tone-dark') && bad.card.children[0] === bad.svg, 'the diagram that could not be drawn again stays as it was');
  assert.ok(good.card.classes.has('tone-light'));
  assert.strictEqual(resets, 1);
  restore();
  assert.ok(good.card.classes.has('tone-dark') && good.card.children[0] === good.svg);
}

async function testNothingToDoWithoutDarkDiagramsOrWithoutMermaid() {
  installMermaid(async () => ({ svg: '' }));
  const lightOnly = pane(card('neutral', 'x').card);
  const restore = await PP.prepare(lightOnly, { resetMermaid() { throw new Error('nothing was drawn, nothing to reset'); } });
  assert.deepStrictEqual(mermaidCalls.initialize, []);
  restore();
  delete global.mermaid; // Mermaid never loaded (no diagram was ever drawn)
  const r2 = await PP.prepare(pane(card('dark', 'y').card), {});
  r2();
}

async function testAPreviewDrawnAgainMeanwhileIsNotTouchedByRestore() {
  installMermaid(async () => ({ svg: '<svg>light</svg>' }));
  const c = card('dark', 'z');
  const p = pane(c.card);
  const restore = await PP.prepare(p, {});
  p.removeChild(c.card); // the preview was rendered again while the dialog was open: this card is gone
  restore(); // must not throw or resurrect it
  assert.strictEqual(p.children.length, 0);
  assert.ok(c.card.classes.has('tone-light'), 'a detached card is left as it is');
}

async function testImagesAreWaitedForButNotForever() {
  installMermaid(async () => ({ svg: '' }));
  const loaded = new Node('img'); loaded.complete = true;
  const late = new Node('img'); late.complete = false;
  const never = new Node('img'); never.complete = false;
  // a picture that finishes loading: the preparation waits for it
  const p1 = pane(loaded, late);
  let done = false;
  const prep = PP.prepare(p1, {}).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(done, false, 'still waiting for the late image');
  late.listeners.load.forEach((fn) => fn());
  await prep;
  assert.strictEqual(done, true);
  // one that fails counts as done too (the page shows a broken image, the print goes on)
  const failing = new Node('img'); failing.complete = false;
  const p2 = pane(failing);
  const prep2 = PP.prepare(p2, {});
  failing.listeners.error.forEach((fn) => fn());
  await prep2;
  // one that never answers: after the time-out the print goes on
  const t0 = Date.now();
  await PP.prepare(pane(never), { imageWaitMs: 60 });
  assert.ok(Date.now() - t0 >= 50 && Date.now() - t0 < 2000, 'waited about imageWaitMs and no longer');
}

async function testPrintPreservesSelectedTextStyleOnLightSurface() {
  installMermaid(async (id, src) => ({ svg: '<svg>light ' + src + '</svg>' }));
  const darkBold = card('dark', 'flowchart LR; A-->B');
  const restoreBold = await PP.prepare(pane(darkBold.card), {
    styleOpts: { textStyle: 'bold', bgStyle: 'dark' }
  });
  assert.strictEqual(mermaidCalls.initialize.length, 1);
  assert.strictEqual(mermaidCalls.initialize[0].theme, 'default', 'print always uses light theme even when screen bgStyle was dark');
  assert.strictEqual(mermaidCalls.initialize[0].themeVariables.fontSize, '16px', 'bold text style fontSize is preserved');
  assert.strictEqual(mermaidCalls.initialize[0].themeVariables.textColor, '#111827', 'bold text style uses light-surface high contrast text');
  restoreBold();

  installMermaid(async (id, src) => ({ svg: '<svg>light ' + src + '</svg>' }));
  const darkMono = card('dark', 'flowchart TD; X-->Y');
  const restoreMono = await PP.prepare(pane(darkMono.card), {
    styleOpts: { textStyle: 'mono', bgStyle: 'dark' }
  });
  assert.strictEqual(mermaidCalls.initialize.length, 1);
  assert.strictEqual(mermaidCalls.initialize[0].theme, 'default');
  assert.ok(mermaidCalls.initialize[0].themeVariables.fontFamily.includes('monospace'), 'mono text style fontFamily is preserved on print');
  restoreMono();
}

async function testPrepareExitsAndFlushesImageDrawBeforeImagesAndMermaid() {
  const order = [];
  installMermaid(async (id, src) => {
    order.push('mermaid:' + src);
    return { svg: '<svg>light ' + src + '</svg>' };
  });

  const lateImg = new Node('img');
  lateImg.complete = false;
  const origAdd = lateImg.addEventListener.bind(lateImg);
  lateImg.addEventListener = (type, fn, opts) => {
    if (type === 'load') {
      order.push('img-wait');
      setTimeout(fn, 0);
    }
    return origAdd(type, fn, opts);
  };
  const dark = card('dark', 'graph TD; A-->B');
  const p = pane(lateImg, dark.card);

  let resolveFlush;
  const flushPromise = new Promise((r) => { resolveFlush = r; });
  const prevImageDraw = global.ImageDraw;
  global.ImageDraw = {
    exitActiveSession(targetPane) {
      assert.strictEqual(targetPane, p, 'exitActiveSession receives the target pane');
      order.push('exitActiveSession');
      return true;
    },
    flushActiveDrawings(targetPane) {
      assert.strictEqual(targetPane, p, 'flushActiveDrawings receives the target pane');
      order.push('flushStart');
      return flushPromise.then(() => { order.push('flushDone'); });
    }
  };

  try {
    const prepPromise = PP.prepare(p, {});
    await new Promise((r) => setTimeout(r, 15));
    assert.deepStrictEqual(order, ['exitActiveSession', 'flushStart'], 'must await flushActiveDrawings before waiting on images or Mermaid');
    resolveFlush();
    const restore = await prepPromise;
    assert.deepStrictEqual(order, ['exitActiveSession', 'flushStart', 'flushDone', 'img-wait', 'mermaid:graph TD; A-->B']);
    restore();
  } finally {
    if (prevImageDraw === undefined) delete global.ImageDraw;
    else global.ImageDraw = prevImageDraw;
  }
}

function pendingMermaid(source) {
  const pre = new Node('pre');
  const code = new Node('code');
  code.classes.add('language-mermaid');
  code.html = source;
  pre.appendChild(code);
  return { pre, code };
}

async function testPendingMermaidBlocksAreWaitedForAndLightened() {
  assert.strictEqual(typeof PP.diagramsReady, 'function', 'diagramsReady is exported on PrintPreview');
  installMermaid(async (id, src) => ({ svg: '<svg>light ' + src + '</svg>' }));

  const pending = pendingMermaid('graph TD; Start-->End');
  const p = pane(pending.pre);
  let resets = 0;
  let prepared = false;
  const prepPromise = PP.prepare(p, { resetMermaid: () => resets++, diagramWaitMs: 2000 }).then((restore) => {
    prepared = true;
    return restore;
  });

  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(prepared, false, 'prepare waits while pre code.language-mermaid is still pending');
  assert.strictEqual(mermaidCalls.render.length, 0, 'does not lighten before the diagram finishes rendering');

  // Simulate enhanceRenderedBatch finishing async Mermaid render into a dark card
  pending.pre.removeChild(pending.code);
  pending.pre.classes.add('mermaid-card');
  pending.pre.classes.add('tone-dark');
  pending.pre.dataset.mermaidSrc = 'graph TD; Start-->End';
  const darkSvg = new Node('svg');
  darkSvg.html = 'dark drawing';
  const btn = new Node('button');
  btn.addEventListener('click', () => {});
  pending.pre.appendChild(darkSvg);
  pending.pre.appendChild(btn);

  const restore = await prepPromise;
  assert.strictEqual(prepared, true);
  assert.deepStrictEqual(mermaidCalls.render.map((c) => c[1]), ['graph TD; Start-->End'], 'newly rendered dark card is lightened for print');
  assert.strictEqual(resets, 1);
  assert.ok(pending.pre.classes.has('tone-light') && !pending.pre.classes.has('tone-dark'));
  assert.ok(/light graph TD; Start-->End/.test(pending.pre.children[0].html));

  restore();
  assert.ok(pending.pre.classes.has('tone-dark') && !pending.pre.classes.has('tone-light'));
  assert.deepStrictEqual(pending.pre.children, [darkSvg, btn]);
}

async function testPendingMermaidErrorAndTimeoutDoNotHangPrepare() {
  installMermaid(async () => ({ svg: '<svg>light</svg>' }));

  // No pending blocks: resolves immediately
  const tImmediate = Date.now();
  await PP.diagramsReady(pane(), 2000);
  assert.ok(Date.now() - tImmediate < 100, 'resolves immediately when no pending Mermaid blocks exist');

  // Syntax/unsupported error replaces code.language-mermaid with .mermaid-error -> resolves before timeout
  const errored = pendingMermaid('invalid mermaid');
  const pErr = pane(errored.pre);
  const tErr = Date.now();
  setTimeout(() => {
    errored.pre.removeChild(errored.code);
    const errDiv = new Node('div');
    errDiv.classes.add('mermaid-error');
    errored.pre.appendChild(errDiv);
  }, 20);
  await PP.diagramsReady(pErr, 2000);
  assert.ok(Date.now() - tErr < 500, 'resolves promptly when a pending block is replaced by an error');

  // Stalled block: exits after diagramWaitMs instead of hanging
  const stalled = pendingMermaid('graph LR; A-->B');
  const tStall = Date.now();
  const restore = await PP.prepare(pane(stalled.pre), { diagramWaitMs: 60 });
  const elapsed = Date.now() - tStall;
  assert.ok(elapsed >= 50 && elapsed < 1000, `waited about diagramWaitMs and exited (elapsed=${elapsed}ms)`);
  assert.strictEqual(mermaidCalls.render.length, 0, 'unrendered block is not lightened');
  restore();
}

(async () => {
  await testDarkDiagramsAreDrawnAgainInTheLightToneAndPutBack();
  await testPrintPreservesSelectedTextStyleOnLightSurface();
  await testAFailingDiagramPrintsAsItIsAndTheRestIsDone();
  await testNothingToDoWithoutDarkDiagramsOrWithoutMermaid();
  await testAPreviewDrawnAgainMeanwhileIsNotTouchedByRestore();
  await testImagesAreWaitedForButNotForever();
  await testPrepareExitsAndFlushesImageDrawBeforeImagesAndMermaid();
  await testPendingMermaidBlocksAreWaitedForAndLightened();
  await testPendingMermaidErrorAndTimeoutDoNotHangPrepare();
  console.log('print_preview tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
