// Agent launcher viewport reflow & focus visibility (WCAG 2.2 SC 1.4.10 & SC 2.4.11):
// verifies #secondary-agent-pane .agent-launcher scrolls vertically with top-safe alignment,
// zero horizontal overflow, responsive preset grid columns, and unobscured keyboard focus
// across 320x256, 640x480, and 1280x800 viewports.
import { assert, waitHidden, waitShown } from './lib.mjs';

async function openAgentLauncher(s) {
  await s.key('t', { ctrl: true, alt: true });
  await waitShown(s, 'secondary-agent-pane');
  await s.waitFor(`(function () {
    var card = document.querySelector('#secondary-agent-pane .agent-launcher .agent-launcher-card');
    if (!card) return false;
    var presets = card.querySelectorAll('.agent-preset-btn');
    var actions = card.querySelectorAll('.agent-launcher-actions .agent-launcher-btn');
    return presets.length > 0 && actions.length >= 2;
  })()`);
}

async function setViewport(s, width, height) {
  await s.page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await s.waitFor(`window.innerWidth === ${width} && window.innerHeight === ${height}`);
  await s.ev(`new Promise(function (resolve) {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { setTimeout(resolve, 60); });
    });
  })`);
}

function measureLauncher(s) {
  return s.ev(`(function () {
    var launcher = document.querySelector('#secondary-agent-pane .agent-launcher');
    var card = launcher.querySelector('.agent-launcher-card');
    var grid = card.querySelector('.agent-preset-grid');
    var lR = launcher.getBoundingClientRect();
    var cR = card.getBoundingClientRect();
    var cs = getComputedStyle(launcher);
    var cols = getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length;
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      overflowY: cs.overflowY,
      overflowX: cs.overflowX,
      launcherTop: lR.top,
      launcherBottom: lR.bottom,
      launcherLeft: lR.left,
      launcherRight: lR.right,
      launcherClientHeight: launcher.clientHeight,
      launcherScrollHeight: launcher.scrollHeight,
      launcherClientWidth: launcher.clientWidth,
      launcherScrollWidth: launcher.scrollWidth,
      launcherScrollTop: launcher.scrollTop,
      cardTop: cR.top,
      cardBottom: cR.bottom,
      cardClientWidth: card.clientWidth,
      cardScrollWidth: card.scrollWidth,
      gridColumns: cols,
      presetCount: card.querySelectorAll('.agent-preset-btn').length,
      dirCount: card.querySelectorAll('.agent-dir-option').length,
      actionCount: card.querySelectorAll('.agent-launcher-actions .agent-launcher-btn').length,
    };
  })()`);
}

function focusAndCheckVisible(s, selector, index) {
  return s.ev(`(async function () {
    var launcher = document.querySelector('#secondary-agent-pane .agent-launcher');
    var list = launcher.querySelectorAll(${JSON.stringify(selector)});
    var el = list[${Number(index)}];
    if (!el) return { missing: true };
    el.focus();
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    await new Promise(function (resolve) {
      requestAnimationFrame(function () { requestAnimationFrame(resolve); });
    });
    var lR = launcher.getBoundingClientRect();
    var eR = el.getBoundingClientRect();
    var cx = eR.left + eR.width / 2;
    var cy = eR.top + eR.height / 2;
    var hit = document.elementFromPoint(cx, cy);
    var hitSelf = !!hit && (hit === el || el.contains(hit));
    return {
      missing: false,
      isFocused: document.activeElement === el,
      text: (el.textContent || '').trim(),
      scrollTop: launcher.scrollTop,
      elTop: eR.top,
      elBottom: eR.bottom,
      elLeft: eR.left,
      elRight: eR.right,
      elWidth: eR.width,
      elHeight: eR.height,
      launcherTop: lR.top,
      launcherBottom: lR.bottom,
      launcherLeft: lR.left,
      launcherRight: lR.right,
      insideLauncher: eR.top >= lR.top - 1 && eR.bottom <= lR.bottom + 1 && eR.left >= lR.left - 1 && eR.right <= lR.right + 1,
      insideViewport: eR.top >= 0 && eR.bottom <= window.innerHeight + 1 && eR.left >= 0 && eR.right <= window.innerWidth + 1,
      hitSelf: hitSelf,
      hitDesc: hit ? (hit.tagName + (hit.id ? '#' + hit.id : '') + (typeof hit.className === 'string' && hit.className.trim() ? '.' + hit.className.trim().split(/\\s+/).join('.') : '')) : 'null',
    };
  })()`);
}

async function assertFocusedTargetsUnobscured(s, label) {
  const m = await measureLauncher(s);
  const targets = [
    ['.agent-preset-btn', 0, 'first preset button'],
    ['.agent-preset-btn', m.presetCount - 1, 'last preset button'],
    ['.agent-launcher-actions .agent-launcher-btn', 0, 'first action button (Browse...)'],
    ['.agent-launcher-actions .agent-launcher-btn', m.actionCount - 1, 'last action button (Launch)'],
  ];
  if (m.dirCount > 0) {
    targets.splice(2, 0, ['.agent-dir-option', 0, 'first directory item']);
  }
  for (const [sel, idx, name] of targets) {
    const res = await focusAndCheckVisible(s, sel, idx);
    assert.equal(res.missing, false, `[${label}] ${name} exists`);
    assert.equal(res.isFocused, true, `[${label}] ${name} received keyboard focus`);
    assert.ok(res.elWidth > 0 && res.elHeight > 0, `[${label}] ${name} has non-zero box (${res.elWidth}x${res.elHeight})`);
    assert.ok(
      res.insideLauncher,
      `[${label}] ${name} stays within .agent-launcher bounds (el=${Math.round(res.elTop)}..${Math.round(res.elBottom)}, launcher=${Math.round(res.launcherTop)}..${Math.round(res.launcherBottom)})`,
    );
    assert.ok(
      res.insideViewport,
      `[${label}] ${name} stays within viewport bounds (el=${Math.round(res.elTop)}..${Math.round(res.elBottom)}, vh=${m.vh})`,
    );
    assert.equal(
      res.hitSelf,
      true,
      `[${label}] ${name} is unobscured at center (elementFromPoint=${res.hitDesc})`,
    );
  }
}

export default {
  title: 'agent launcher reflow at 320x256, 640x480, 1280x800: top-safe vertical scroll, zero horizontal overflow, unobscured focus',
  session: {
    viewport: { w: 320, h: 256 },
    notes: [{ title: 'a.md', content: 'text\n' }],
  },

  async run(s, t) {
    t.step('open agent launcher at 320x256 and check vertical scroll & top-safe alignment');
    await openAgentLauncher(s);
    const small = await measureLauncher(s);
    assert.equal(small.vw, 320, 'viewport width is 320 CSS px');
    assert.equal(small.vh, 256, 'viewport height is 256 CSS px');
    assert.equal(small.overflowY, 'auto', '.agent-launcher enables overflow-y: auto');
    assert.equal(small.overflowX, 'hidden', '.agent-launcher enables overflow-x: hidden');
    assert.ok(small.docScrollWidth <= 320, `no horizontal page overflow at 320x256 (got ${small.docScrollWidth})`);
    assert.ok(small.launcherScrollWidth <= small.launcherClientWidth, `no horizontal launcher overflow at 320x256 (${small.launcherScrollWidth} <= ${small.launcherClientWidth})`);
    assert.ok(small.cardScrollWidth <= small.cardClientWidth, `no horizontal card overflow at 320x256 (${small.cardScrollWidth} <= ${small.cardClientWidth})`);
    assert.ok(small.launcherScrollHeight > small.launcherClientHeight, `launcher scrolls vertically at 320x256 (${small.launcherScrollHeight} > ${small.launcherClientHeight})`);
    assert.ok(small.cardTop >= small.launcherTop - 1, `top-safe alignment at 320x256 (cardTop=${small.cardTop}, launcherTop=${small.launcherTop})`);
    assert.equal(small.gridColumns, 1, `preset grid reflows to 1 column at 320px (got ${small.gridColumns})`);

    t.step('verify focused preset and action buttons stay unobscured at 320x256');
    await assertFocusedTargetsUnobscured(s, '320x256');
    const afterFocusSmall = await measureLauncher(s);
    assert.ok(afterFocusSmall.launcherScrollTop > 0, `focusing bottom actions scrolled launcher down (scrollTop=${afterFocusSmall.launcherScrollTop})`);

    t.step('resize to 640x480 and check compact split reflow and focus visibility');
    await setViewport(s, 640, 480);
    await s.ev("document.querySelector('#secondary-agent-pane .agent-launcher').scrollTop = 0");
    const med = await measureLauncher(s);
    assert.equal(med.vw, 640, 'viewport width is 640 CSS px');
    assert.equal(med.vh, 480, 'viewport height is 480 CSS px');
    assert.ok(med.docScrollWidth <= 640, `no horizontal page overflow at 640x480 (got ${med.docScrollWidth})`);
    assert.ok(med.launcherScrollWidth <= med.launcherClientWidth, `no horizontal launcher overflow at 640x480 (${med.launcherScrollWidth} <= ${med.launcherClientWidth})`);
    assert.ok(med.cardScrollWidth <= med.cardClientWidth, `no horizontal card overflow at 640x480 (${med.cardScrollWidth} <= ${med.cardClientWidth})`);
    assert.equal(med.gridColumns, 2, `preset grid reflows to 2 columns in compact pane at 640x480 (got ${med.gridColumns})`);
    await assertFocusedTargetsUnobscured(s, '640x480');

    t.step('resize to 1280x800 and check desktop centering, 3-column grid, and no scrollbar');
    await setViewport(s, 1280, 800);
    await s.ev("document.querySelector('#secondary-agent-pane .agent-launcher').scrollTop = 0");
    const desktop = await measureLauncher(s);
    assert.equal(desktop.vw, 1280, 'viewport width is 1280 CSS px');
    assert.equal(desktop.vh, 800, 'viewport height is 800 CSS px');
    assert.ok(desktop.docScrollWidth <= 1280, `no horizontal page overflow at 1280x800 (got ${desktop.docScrollWidth})`);
    assert.ok(desktop.launcherScrollWidth <= desktop.launcherClientWidth, `no horizontal launcher overflow at 1280x800 (${desktop.launcherScrollWidth} <= ${desktop.launcherClientWidth})`);
    assert.equal(desktop.gridColumns, 3, `preset grid stays 3 columns on desktop 1280x800 (got ${desktop.gridColumns})`);
    assert.ok(
      desktop.launcherScrollHeight <= desktop.launcherClientHeight + 1,
      `desktop 1280x800 launcher fits without vertical scrollbar (${desktop.launcherScrollHeight} <= ${desktop.launcherClientHeight})`,
    );
    const topGap = desktop.cardTop - desktop.launcherTop;
    const bottomGap = desktop.launcherBottom - desktop.cardBottom;
    assert.ok(
      Math.abs(topGap - bottomGap) <= 4,
      `desktop 1280x800 launcher card stays vertically centered (topGap=${Math.round(topGap)}, bottomGap=${Math.round(bottomGap)})`,
    );
    await assertFocusedTargetsUnobscured(s, '1280x800');

    t.step('close agent pane with Ctrl+Alt+T');
    await s.key('t', { ctrl: true, alt: true });
    await waitHidden(s, 'secondary-agent-pane');
  },
};
