// Settings modal short-viewport reflow (WCAG 2.2 SC 1.4.10 at 320x256 CSS px):
// verifies #settings-modal .modal-card scrolls vertically with visible body height,
// zero horizontal overflow, sticky Save/Cancel/Discard footer, and scrollable Shortcuts tab.
import { assert, backendCalls, click, lastSavedConfig, liveConfig, waitFocus, waitHidden, waitShown } from './lib.mjs';

const SWITCH = 'cfg-autosave';
const checked = (s) => s.ev(`document.getElementById('${SWITCH}').checked`);

async function openSettings(s) {
  await s.key(',', { ctrl: true });
  await waitShown(s, 'settings-modal');
  await waitFocus(s, 'tab-btn-general');
  await s.waitFor(`document.getElementById('${SWITCH}').getBoundingClientRect().width > 0`);
}

function measureLayout(s) {
  return s.ev(`(function () {
    var card = document.querySelector('#settings-modal .modal-card');
    var body = document.querySelector('#settings-modal .modal-body');
    var footerDefault = document.getElementById('settings-footer-default');
    var discardBar = document.getElementById('settings-discard-bar');
    var footer = discardBar && !discardBar.classList.contains('hidden') ? discardBar : footerDefault;
    var cardR = card.getBoundingClientRect();
    var bodyR = body.getBoundingClientRect();
    var footerR = footer.getBoundingClientRect();
    var visibleBodyTop = Math.max(bodyR.top, cardR.top);
    var visibleBodyBottom = Math.min(bodyR.bottom, footerR.top, cardR.bottom);
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      cardTop: cardR.top,
      cardBottom: cardR.bottom,
      cardClientHeight: card.clientHeight,
      cardScrollHeight: card.scrollHeight,
      cardClientWidth: card.clientWidth,
      cardScrollWidth: card.scrollWidth,
      bodyVisibleHeight: Math.max(0, visibleBodyBottom - visibleBodyTop),
      footerId: footer.id,
      footerTop: footerR.top,
      footerBottom: footerR.bottom,
      footerHeight: footerR.height,
    };
  })()`);
}

export default {
  title: 'settings reflow at 320x256: scrollable card, visible body, zero horizontal overflow, Save/Cancel/Discard, Shortcuts tab',
  session: {
    viewport: { w: 320, h: 256 },
    notes: [{ title: 'a.md', content: 'text\n' }],
  },

  async run(s, t) {
    t.step('open Settings at 320x256 and check vertical scroll & footer bounds');
    await openSettings(s);
    const initial = await measureLayout(s);
    assert.equal(initial.vw, 320, 'viewport width is 320 CSS px');
    assert.equal(initial.vh, 256, 'viewport height is 256 CSS px');
    assert.ok(initial.docScrollWidth <= 320, `no horizontal page overflow (got ${initial.docScrollWidth})`);
    assert.ok(initial.cardScrollWidth <= initial.cardClientWidth, `no horizontal card overflow (${initial.cardScrollWidth} <= ${initial.cardClientWidth})`);
    assert.ok(initial.cardTop >= 0 && initial.cardBottom <= 256, `modal card fits inside viewport (top=${initial.cardTop}, bottom=${initial.cardBottom})`);
    assert.ok(initial.cardScrollHeight > initial.cardClientHeight, `modal card scrolls vertically (${initial.cardScrollHeight} > ${initial.cardClientHeight})`);
    assert.ok(initial.bodyVisibleHeight > 0, `modal body has visible content height above footer (got ${initial.bodyVisibleHeight})`);
    assert.ok(initial.footerBottom <= 256 && initial.footerBottom <= initial.cardBottom + 1, `sticky footer is unclipped (bottom=${initial.footerBottom}, cardBottom=${initial.cardBottom})`);

    const savesBefore = (await backendCalls(s, 'saveConfig')).length;

    t.step('scroll to Autosave switch, toggle it, and check sticky dirty footer');
    await click(s, SWITCH);
    assert.equal(await checked(s), false, 'Autosave switch toggled off');
    await waitShown(s, 'settings-dirty-indicator');
    const dirty = await measureLayout(s);
    assert.ok(dirty.docScrollWidth <= 320, `no horizontal page overflow when dirty (got ${dirty.docScrollWidth})`);
    assert.ok(dirty.cardScrollWidth <= dirty.cardClientWidth, 'no horizontal card overflow when dirty');
    assert.ok(dirty.footerBottom <= 256, `dirty footer stays inside viewport (bottom=${dirty.footerBottom})`);
    assert.ok(dirty.bodyVisibleHeight > 40, `body remains visible above dirty footer (got ${dirty.bodyVisibleHeight})`);

    t.step('click Cancel, verify Discard bar wraps cleanly, and Discard changes');
    await click(s, 'btn-cancel-settings');
    await waitShown(s, 'settings-discard-bar');
    const discard = await measureLayout(s);
    assert.equal(discard.footerId, 'settings-discard-bar', 'discard confirmation bar is active');
    assert.ok(discard.docScrollWidth <= 320, `no horizontal page overflow on discard bar (got ${discard.docScrollWidth})`);
    assert.ok(discard.cardScrollWidth <= discard.cardClientWidth, 'no horizontal card overflow on discard bar');
    assert.ok(discard.footerBottom <= 256, `discard bar stays inside viewport (bottom=${discard.footerBottom})`);
    await click(s, 'btn-discard-settings');
    await waitHidden(s, 'settings-modal');
    assert.equal((await backendCalls(s, 'saveConfig')).length, savesBefore, 'Discard saved nothing');
    assert.equal((await liveConfig(s)).general.autoSave, true, 'Autosave remained enabled after Discard');

    t.step('reopen Settings, toggle Autosave, and click Save');
    await openSettings(s);
    assert.equal(await checked(s), true, 'reopened Settings shows original Autosave state');
    await click(s, SWITCH);
    assert.equal(await checked(s), false, 'Autosave toggled off before Save');
    await click(s, 'btn-save-settings');
    await waitHidden(s, 'settings-modal');
    const saved = await lastSavedConfig(s);
    assert.ok(saved, 'Save persisted config');
    assert.equal(saved.general.autoSave, false, 'saved config records Autosave off');

    t.step('reopen Settings, switch to Shortcuts tab, and verify table expands and scrolls');
    await openSettings(s);
    await click(s, 'tab-btn-shortcuts');
    await s.waitFor("document.getElementById('tab-btn-shortcuts').classList.contains('active')");
    const shortcuts = await s.ev(`(function () {
      var card = document.querySelector('#settings-modal .modal-card');
      var wrap = document.querySelector('#settings-modal .shortcuts-table-wrap');
      var r = wrap.getBoundingClientRect();
      return {
        docScrollWidth: document.documentElement.scrollWidth,
        cardClientWidth: card.clientWidth,
        cardScrollWidth: card.scrollWidth,
        cardClientHeight: card.clientHeight,
        cardScrollHeight: card.scrollHeight,
        wrapHeight: r.height,
      };
    })()`);
    assert.ok(shortcuts.wrapHeight > 0, `shortcuts table wrap did not collapse (height=${shortcuts.wrapHeight})`);
    assert.ok(shortcuts.cardScrollHeight > shortcuts.cardClientHeight, 'shortcuts tab scrolls inside modal card');
    assert.ok(shortcuts.docScrollWidth <= 320, `no horizontal page overflow on Shortcuts tab (got ${shortcuts.docScrollWidth})`);
    assert.ok(shortcuts.cardScrollWidth <= shortcuts.cardClientWidth, 'no horizontal card overflow on Shortcuts tab');

    t.step('close Settings with Escape');
    await s.key('Escape');
    await waitHidden(s, 'settings-modal');
  },
};
