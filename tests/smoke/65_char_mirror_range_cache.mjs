// Caret mirror Range cache: exact parity with the <span> fallback across wrapped lines, empty lines,
// trailing newlines, and UTF-16 surrogate pairs; Find Next keeps .find-match-rect aligned; the mirror
// isolates layout with contain: layout style and clears its cached text after idle.
import { assert, focusEditor, waitFocus, waitShown } from './lib.mjs';

const NOTE = [
  'alpha target one',
  '',
  '',
  'wrapped ' + 'segment '.repeat(45) + 'target two',
  'emoji a\u{1F600}b \u{1F680} target three',
  'longword_' + 'x'.repeat(180) + ' target four',
  '',
].join('\n');

export default {
  title: 'char mirror: Range cache matches span offsets, keeps find mark aligned, isolates layout, and clears on idle',
  session: { notes: [{ title: 'mirror.md', content: NOTE, cursor: 0 }] },

  async run(s, t) {
    t.step('cached Range coordinates match the reference <span> mirror across edge cases');
    await focusEditor(s);
    const parity = await s.ev(`(function () {
      var ed = document.getElementById('editor');
      var style = window.getComputedStyle(ed);
      var ref = document.createElement('div');
      ref.style.position = 'absolute';
      ref.style.visibility = 'hidden';
      ref.style.pointerEvents = 'none';
      ref.style.top = '0';
      ref.style.left = '-9999px';
      ref.style.width = ed.clientWidth + 'px';
      ref.style.fontFamily = style.fontFamily;
      ref.style.fontSize = style.fontSize;
      ref.style.lineHeight = style.lineHeight;
      ref.style.padding = style.padding;
      ref.style.boxSizing = style.boxSizing;
      ref.style.whiteSpace = style.whiteSpace;
      ref.style.wordWrap = style.wordWrap;
      ref.style.tabSize = style.tabSize;
      var refSpan = document.createElement('span');
      refSpan.textContent = '|';
      document.body.appendChild(ref);

      function spanCoords(text, idx) {
        ref.textContent = text.substring(0, idx);
        ref.appendChild(refSpan);
        return { top: refSpan.offsetTop, left: refSpan.offsetLeft };
      }

      var text = ed.value;
      var checks = [
        0,
        text.indexOf('target one'),
        text.indexOf('\\n\\n\\n') + 1,
        text.indexOf('\\n\\n\\n') + 2,
        text.indexOf('target two'),
        text.indexOf('\\uD83D\\uDE00'),
        text.indexOf('\\uD83D\\uDE00') + 2,
        text.indexOf('\\uD83D\\uDE80'),
        text.indexOf('target three'),
        text.indexOf('longword_') + 100,
        text.indexOf('target four'),
        text.length - 1,
        text.length,
      ];

      var mismatches = [];
      for (var i = 0; i < checks.length; i++) {
        var idx = checks[i];
        var actual = window.getCharPixelCoords(idx, ed);
        var expected = spanCoords(text, idx);
        if (Math.abs(actual.top - expected.top) > 1 || Math.abs(actual.left - expected.left) > 1) {
          mismatches.push({ idx: idx, actual: actual, expected: expected });
        }
      }

      ref.remove();
      return { checked: checks.length, mismatches: mismatches };
    })()`);
    assert.equal(parity.checked, 13, 'checked all parity offsets');
    assert.deepEqual(parity.mismatches, [], 'Range coordinates match span reference within 1px');

    t.step('hidden mirror div sets CSS containment (contain: layout style)');
    const mirrorBefore = await s.ev(`(function () {
      var divs = Array.from(document.body.children).filter(function (el) {
        return el.tagName === 'DIV' && el.getAttribute('aria-hidden') === 'true' && el.style.left === '-9999px';
      });
      return divs[0] ? { contain: divs[0].style.contain, len: divs[0].textContent.length } : null;
    })()`);
    assert.ok(mirrorBefore, 'hidden char mirror div exists');
    assert.equal(mirrorBefore.contain, 'layout style', 'mirror isolates layout and style');
    assert.ok(mirrorBefore.len > 0, 'mirror holds cached note text immediately after measurement');

    t.step('Find Next keeps .find-match-rect aligned across matches');
    await s.ev('document.getElementById("editor").setSelectionRange(0, 0)');
    await s.key('f', { ctrl: true });
    await waitShown(s, 'find-replace-bar');
    await waitFocus(s, 'find-input');
    await s.type('target');
    await s.waitFor("/\\/4$/.test(document.getElementById('find-count').textContent.trim())");

    for (let step = 0; step < 4; step++) {
      await s.key('Enter');
      const alignment = await s.ev(`(function () {
        var ed = document.getElementById('editor');
        var rectEl = document.querySelector('.find-match-rect');
        if (!rectEl) return null;
        var c0 = window.getCharPixelCoords(ed.selectionStart, ed);
        var c1 = window.getCharPixelCoords(ed.selectionEnd, ed);
        return {
          rectTop: parseFloat(rectEl.style.top),
          rectLeft: parseFloat(rectEl.style.left),
          rectWidth: parseFloat(rectEl.style.width),
          c0: c0,
          c1: c1,
        };
      })()`);
      assert.ok(alignment, 'find-match-rect rendered for match ' + (step + 1));
      assert.ok(Math.abs(alignment.rectTop - alignment.c0.top) <= 1, 'match rect top aligned');
      assert.ok(Math.abs(alignment.rectLeft - alignment.c0.left) <= 1, 'match rect left aligned');
      assert.ok(Math.abs(alignment.rectWidth - (alignment.c1.left - alignment.c0.left)) <= 2, 'match rect width aligned');
    }

    t.step('mirror textContent clears automatically after the 3s idle timer and still works afterward');
    await s.waitFor(`(function () {
      var divs = Array.from(document.body.children).filter(function (el) {
        return el.tagName === 'DIV' && el.getAttribute('aria-hidden') === 'true' && el.style.left === '-9999px';
      });
      return divs[0] && divs[0].textContent.length === 0;
    })()`, 6000);

    const afterIdle = await s.ev(`(function () {
      var ed = document.getElementById('editor');
      var idx = ed.value.indexOf('target three');
      var c = window.getCharPixelCoords(idx, ed);
      return c;
    })()`);
    assert.ok(afterIdle.top > 0 && afterIdle.left > 0, 'getCharPixelCoords works cleanly after idle clear');
  },
};
