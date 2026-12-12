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
  '日本語のテキストが折り返されることを確認するテスト文字列。'.repeat(4) + ' target cjk',
  '\u2E3B'.repeat(40) + ' wide line',
  'longword_' + 'x'.repeat(180) + ' target four',
  '',
].join('\n');

export default {
  title: 'char mirror: single-line cached-row mirror matches span offsets, keeps find/ghost-diff aligned, stays bounded on 120k-150k notes, and clears on idle',
  session: { notes: [{ title: 'mirror.md', content: NOTE, cursor: 0 }] },

  async run(s, t) {
    t.step('cached single-line Range coordinates match the reference <span> mirror across edge cases');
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
        text.indexOf('target cjk'),
        text.indexOf('wide line'),
        text.indexOf('longword_') + 100,
        text.indexOf('target four'),
        text.length - 1,
        text.length,
      ];

      var mismatches = [];
      var estimatedHits = [];
      for (var i = 0; i < checks.length; i++) {
        var idx = checks[i];
        var actual = window.getCharPixelCoords(idx, ed);
        if (actual.estimated) estimatedHits.push(idx);
        var expected = spanCoords(text, idx);
        if (Math.abs(actual.top - expected.top) > 1 || Math.abs(actual.left - expected.left) > 1) {
          mismatches.push({ idx: idx, actual: actual, expected: expected });
        }
      }

      ref.remove();
      return { checked: checks.length, mismatches: mismatches, estimatedHits: estimatedHits };
    })()`);
    assert.equal(parity.checked, 15, 'checked all parity offsets');
    assert.deepEqual(parity.estimatedHits, [], 'coordinates are exact (no estimated flag)');
    assert.deepEqual(parity.mismatches, [], 'Range coordinates match span reference within 1px');

    t.step('hidden mirror div sets CSS containment and only holds a single logical line');
    const mirrorBefore = await s.ev(`(function () {
      var ed = document.getElementById('editor');
      var idx = ed.value.indexOf('target cjk');
      window.getCharPixelCoords(idx, ed);
      var lineStart = ed.value.lastIndexOf('\\n', idx - 1) + 1;
      var lineEnd = ed.value.indexOf('\\n', idx);
      var lineLen = lineEnd - lineStart;
      var divs = Array.from(document.body.children).filter(function (el) {
        return el.tagName === 'DIV' && el.getAttribute('aria-hidden') === 'true' && el.style.left === '-9999px';
      });
      return divs[0] ? {
        contain: divs[0].style.contain,
        len: divs[0].textContent.length,
        lineLen: lineLen,
        noteLen: ed.value.length,
      } : null;
    })()`);
    assert.ok(mirrorBefore, 'hidden char mirror div exists');
    assert.equal(mirrorBefore.contain, 'layout style', 'mirror isolates layout and style');
    assert.ok(mirrorBefore.len > 0, 'mirror holds cached line text immediately after measurement');
    assert.equal(mirrorBefore.len, mirrorBefore.lineLen + 1, 'mirror holds only the single logical line plus sentinel');
    assert.ok(mirrorBefore.len < mirrorBefore.noteLen, 'mirror must not hold full document text');

    t.step('Find Next keeps .find-match-rect aligned across matches');
    await s.ev('document.getElementById("editor").setSelectionRange(0, 0)');
    await s.key('f', { ctrl: true });
    await waitShown(s, 'find-replace-bar');
    await waitFocus(s, 'find-input');
    await s.type('target');
    await s.waitFor("/\\/5$/.test(document.getElementById('find-count').textContent.trim())");

    for (let step = 0; step < 5; step++) {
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
      assert.ok(!alignment.c0.estimated && !alignment.c1.estimated, 'find match coords are exact');
      assert.ok(Math.abs(alignment.rectTop - alignment.c0.top) <= 1, 'match rect top aligned');
      assert.ok(Math.abs(alignment.rectLeft - alignment.c0.left) <= 1, 'match rect left aligned');
      assert.ok(Math.abs(alignment.rectWidth - (alignment.c1.left - alignment.c0.left)) <= 2, 'match rect width aligned');
    }
    await s.key('Escape');

    t.step('GhostDiff.flash places aligned highlight band on wrapped CJK line');
    await s.ev(`window.GhostDiff ? Promise.resolve() : new Promise(function (resolve, reject) {
      var sc = document.createElement('script');
      sc.src = 'js/ghost_diff.js?v=1.0.1';
      sc.onload = resolve;
      sc.onerror = reject;
      document.head.appendChild(sc);
    })`);
    const ghostCheck = await s.ev(`(function () {
      var ed = document.getElementById('editor');
      var start = ed.value.indexOf('target cjk');
      var end = start + 'target cjk'.length;
      if (!window.GhostDiff || typeof window.GhostDiff.flash !== 'function') return { skipped: true };
      var ok = window.GhostDiff.flash(ed, start, end, { durationMs: 2000 });
      var band = document.querySelector('.ghost-diff-band');
      var c0 = window.getCharPixelCoords(start, ed);
      var res = {
        ok: ok,
        hasBand: !!band,
        bandTop: band ? parseFloat(band.style.top) : null,
        expectedTop: c0.top - ed.scrollTop,
        estimated: !!c0.estimated,
      };
      window.GhostDiff.clear(ed);
      return res;
    })()`);
    assert.ok(!ghostCheck.skipped, 'GhostDiff is available');
    assert.equal(ghostCheck.ok, true, 'GhostDiff.flash returns true');
    assert.equal(ghostCheck.hasBand, true, 'GhostDiff renders .ghost-diff-band');
    assert.equal(ghostCheck.estimated, false, 'GhostDiff coords are exact');
    assert.ok(Math.abs(ghostCheck.bandTop - ghostCheck.expectedTop) <= 1, 'GhostDiff band top aligned within 1px');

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
    assert.ok(afterIdle.top > 0 && afterIdle.left > 0 && !afterIdle.estimated, 'getCharPixelCoords works cleanly after idle clear');

    t.step('120k-to-150k-character note keeps single-line mirror length and exact coordinates');
    const bigNoteCheck = await s.ev(`(function () {
      var ed = document.getElementById('editor');
      var cjkLine = '日本語のテキストが折り返されることを確認するテスト文字列。'.repeat(4) + ' marker';
      var lines = [];
      for (var i = 0; i < 1100; i++) lines.push(cjkLine);
      ed.value = lines.join('\\n');
      var noteLen = ed.value.length;

      var idxEarly = ed.value.indexOf('marker');
      var idxLate = ed.value.lastIndexOf('marker');
      var cEarly = window.getCharPixelCoords(idxEarly, ed);
      var cLate = window.getCharPixelCoords(idxLate, ed);

      var divs = Array.from(document.body.children).filter(function (el) {
        return el.tagName === 'DIV' && el.getAttribute('aria-hidden') === 'true' && el.style.left === '-9999px';
      });
      var mirrorLen = divs[0] ? divs[0].textContent.length : -1;

      var ghostOk = window.GhostDiff && window.GhostDiff.flash(ed, idxLate, idxLate + 6, { durationMs: 1000 });
      if (window.GhostDiff) window.GhostDiff.clear(ed);

      return {
        noteLen: noteLen,
        lineLen: cjkLine.length,
        mirrorLen: mirrorLen,
        cEarly: cEarly,
        cLate: cLate,
        scrollHeight: ed.scrollHeight,
        ghostOk: !!ghostOk,
      };
    })()`);
    assert.ok(bigNoteCheck.noteLen > 120000 && bigNoteCheck.noteLen <= 150000, 'big note is between 120k and 150k chars');
    assert.equal(bigNoteCheck.mirrorLen, bigNoteCheck.lineLen + 1, 'regression: mirror must never grow to full-document length');
    assert.ok(!bigNoteCheck.cEarly.estimated && !bigNoteCheck.cLate.estimated, '120k-150k note coordinates are exact');
    assert.equal(bigNoteCheck.cEarly.left, bigNoteCheck.cLate.left, 'identical wrapped lines share exact left offset');
    assert.ok(bigNoteCheck.cLate.top > 10000 && bigNoteCheck.cLate.top < bigNoteCheck.scrollHeight, 'late line top aligns inside textarea scrollHeight');
    assert.equal(bigNoteCheck.ghostOk, true, 'GhostDiff.flash succeeds on 120k-150k note');
  },
};
