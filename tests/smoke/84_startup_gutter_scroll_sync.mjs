// Startup gutter scroll sync: when a long note is restored from syki_session_v1,
// focusEditorAtEnd(true) scrolls #editor to the bottom before deferred gutter rendering runs.
// Once updateLineNumbers renders the gutter, #line-numbers must match #editor.scrollTop without
// requiring a manual scroll event. The same applies to #secondary-line-numbers in split mode.
import { assert, waitShown } from './lib.mjs';

const LONG_NOTE = Array.from({ length: 200 }, (_, i) => `Line ${i + 1}: startup gutter scroll sync check`).join('\n');

export default {
  title: 'startup: line-number gutter scrollTop stays aligned with editor after deferred rendering',
  session: { notes: [{ title: 'long.md', content: LONG_NOTE, cursor: 0 }] },

  async run(s, t) {
    t.step('after deferred startup gutter rendering, primary gutter scrollTop matches editor scrollTop');
    await s.waitFor("document.getElementById('line-numbers').lastElementChild && /\\b200\\b/.test(document.getElementById('line-numbers').lastElementChild.textContent)");
    await s.waitFor("document.getElementById('editor').scrollTop > 0");
    const primary = await s.ev(`(function () {
      var e = document.getElementById('editor');
      var g = document.getElementById('line-numbers');
      var ve = e.__sykiVirtualEditor;
      var vpEl = g.querySelector('.syki-gutter-viewport');
      if (ve && vpEl) {
        var vp = ve.getViewportState();
        var expectedY = (vp.containerY || 0) - (e.scrollTop || 0);
        return { virtual: true, editor: e.scrollTop, transform: vpEl.style.transform, expectedY: expectedY, has200: /\\b200\\b/.test(vpEl.textContent) };
      }
      return { virtual: false, editor: e.scrollTop, gutter: g.scrollTop };
    })()`);
    assert.ok(primary.editor > 0, 'expected primary editor to be scrolled down on startup, got ' + primary.editor);
    if (primary.virtual) {
      assert.ok(primary.has200, 'expected virtualized primary gutter to render line 200');
      const m = /translate3d\([^,]+,\s*([-\d.]+)px/.exec(primary.transform || '');
      assert.ok(m, 'expected translate3d transform on primary virtual gutter, got ' + primary.transform);
      assert.ok(Math.abs(parseFloat(m[1]) - primary.expectedY) <= 1, 'primary virtual gutter transform out of sync: ' + primary.transform + ' vs ' + primary.expectedY);
    } else {
      assert.equal(primary.gutter, primary.editor, 'primary gutter scrollTop (' + primary.gutter + ') != editor scrollTop (' + primary.editor + ')');
    }

    t.step('in split editor mode, secondary gutter stays synced after re-rendering');
    await s.key('\\', { ctrl: true });
    await waitShown(s, 'secondary-pane');
    await s.waitFor("document.getElementById('editor-secondary').value === document.getElementById('editor').value");
    await s.ev(`(function () {
      var e = document.getElementById('editor-secondary');
      e.scrollTop = e.scrollHeight;
      e.dispatchEvent(new Event('scroll'));
    })()`);
    await s.waitFor("document.getElementById('editor-secondary').scrollTop > 0");
    await s.waitFor("document.getElementById('secondary-line-numbers').lastElementChild && /\\b200\\b/.test(document.getElementById('secondary-line-numbers').lastElementChild.textContent)");
    // Trigger a re-render via input while scrolled to bottom.
    await s.ev(`(function () {
      var e = document.getElementById('editor-secondary');
      var g = document.getElementById('secondary-line-numbers');
      g.scrollTop = 0;
      e.value = e.value + '\\nLine 201: secondary gutter sync';
      e.scrollTop = e.scrollHeight;
      e.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await s.waitFor("document.getElementById('secondary-line-numbers').lastElementChild && /\\b201\\b/.test(document.getElementById('secondary-line-numbers').lastElementChild.textContent)");
    const secondary = await s.ev(`(function () {
      var e = document.getElementById('editor-secondary');
      var g = document.getElementById('secondary-line-numbers');
      var ve = e.__sykiVirtualEditor;
      var vpEl = g.querySelector('.syki-gutter-viewport');
      if (ve && vpEl) {
        var vp = ve.getViewportState();
        var expectedY = (vp.containerY || 0) - (e.scrollTop || 0);
        return { virtual: true, editor: e.scrollTop, transform: vpEl.style.transform, expectedY: expectedY, has201: /\\b201\\b/.test(vpEl.textContent) };
      }
      return { virtual: false, editor: e.scrollTop, gutter: g.scrollTop };
    })()`);
    assert.ok(secondary.editor > 0, 'expected secondary editor to remain scrolled down, got ' + secondary.editor);
    if (secondary.virtual) {
      assert.ok(secondary.has201, 'expected virtualized secondary gutter to render line 201');
      const m = /translate3d\([^,]+,\s*([-\d.]+)px/.exec(secondary.transform || '');
      assert.ok(m, 'expected translate3d transform on secondary virtual gutter, got ' + secondary.transform);
      assert.ok(Math.abs(parseFloat(m[1]) - secondary.expectedY) <= 1, 'secondary virtual gutter transform out of sync: ' + secondary.transform + ' vs ' + secondary.expectedY);
    } else {
      assert.equal(secondary.gutter, secondary.editor, 'secondary gutter scrollTop (' + secondary.gutter + ') != editorSecondary scrollTop (' + secondary.editor + ')');
    }
  },
};
