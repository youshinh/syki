const assert = require('node:assert/strict');
const {
  DEFAULT_STYLES,
  escapeHtmlTitle,
  buildHtmlDocument,
  copyRichTextToClipboard,
} = require('./html_export.js');

async function run() {
  // 1. escapeHtmlTitle escapes special HTML characters
  {
    assert.strictEqual(
      escapeHtmlTitle('<script>alert("x" & \'y\')</script>'),
      '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;'
    );
    assert.strictEqual(escapeHtmlTitle(null), '');
  }

  // 2. buildHtmlDocument wraps bodyHtml in UTF-8 HTML5 with escaped title and default styles
  {
    const doc = buildHtmlDocument('<h1>Hello</h1>\n<p>World</p>', 'Notes <A&B> "Test"');
    assert.ok(doc.startsWith('<!DOCTYPE html>\n<html lang="en">\n'));
    assert.ok(doc.includes('<meta charset="UTF-8">'));
    assert.ok(doc.includes('<meta name="viewport" content="width=device-width, initial-scale=1.0">'));
    assert.ok(doc.includes('<title>Notes &lt;A&amp;B&gt; &quot;Test&quot;</title>'));
    assert.ok(doc.includes('<style>'));
    assert.ok(doc.includes(DEFAULT_STYLES));
    assert.ok(doc.includes('<body>\n<h1>Hello</h1>\n<p>World</p>\n</body>\n</html>\n'));
  }

  // 3. buildHtmlDocument supports unstyled mode, custom lang, and fallback title
  {
    const doc = buildHtmlDocument('<p>Plain</p>', '', { styled: false, lang: 'ja' });
    assert.ok(doc.includes('<html lang="ja">'));
    assert.ok(doc.includes('<title>Untitled</title>'));
    assert.ok(!doc.includes('<style>'));
    assert.ok(doc.includes('<body>\n<p>Plain</p>\n</body>'));

    const badLang = buildHtmlDocument('<p>Safe</p>', 'Safe', { lang: 'en"><script>' });
    assert.ok(badLang.includes('<html lang="en">'));
  }

  // 4. copyRichTextToClipboard primary path writes both text/html and text/plain via ClipboardItem
  {
    const written = [];
    class FakeBlob {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = opts && opts.type;
      }
    }
    class FakeClipboardItem {
      constructor(data) {
        this.data = data;
      }
    }
    const ok = await copyRichTextToClipboard('<strong>Bold</strong>', '**Bold**', {
      navigator: {
        clipboard: {
          async write(items) {
            written.push(...items);
          },
        },
      },
      Blob: FakeBlob,
      ClipboardItem: FakeClipboardItem,
      document: null,
    });
    assert.strictEqual(ok, true);
    assert.strictEqual(written.length, 1);
    assert.strictEqual(written[0].data['text/html'].type, 'text/html');
    assert.deepStrictEqual(written[0].data['text/html'].parts, ['<strong>Bold</strong>']);
    assert.strictEqual(written[0].data['text/plain'].type, 'text/plain');
    assert.deepStrictEqual(written[0].data['text/plain'].parts, ['**Bold**']);
  }

  // 5. copyRichTextToClipboard falls back to off-screen contenteditable + execCommand('copy') and restores focus
  {
    let focusRestored = false;
    let execCalledWith = null;
    let appendedEl = null;
    let removedEl = null;
    let rangeNode = null;
    let rangesAdded = 0;
    let rangesCleared = 0;

    const prevFocus = {
      focus() {
        focusRestored = true;
      },
    };
    const fakeDoc = {
      activeElement: prevFocus,
      body: {
        appendChild(el) {
          el.parentNode = fakeDoc.body;
          appendedEl = el;
        },
        removeChild(el) {
          el.parentNode = null;
          removedEl = el;
        },
      },
      createElement(tag) {
        return {
          tagName: tag.toUpperCase(),
          style: {},
          attrs: {},
          setAttribute(k, v) { this.attrs[k] = v; },
          focus() {},
        };
      },
      createRange() {
        return {
          selectNodeContents(node) {
            rangeNode = node;
          },
        };
      },
      execCommand(cmd) {
        execCalledWith = cmd;
        return true;
      },
    };
    const fakeWin = {
      getSelection() {
        return {
          removeAllRanges() { rangesCleared++; },
          addRange() { rangesAdded++; },
        };
      },
    };

    // Simulate restricted WebView where clipboard.write rejects
    const ok = await copyRichTextToClipboard('<p><em>Rich</em></p>', '*Rich*', {
      navigator: {
        clipboard: {
          async write() {
            throw new Error('NotAllowedError');
          },
        },
      },
      Blob: function FakeBlob(parts, opts) { return { parts, opts }; },
      ClipboardItem: function FakeClipboardItem(data) { return { data }; },
      document: fakeDoc,
      window: fakeWin,
    });

    assert.strictEqual(ok, true);
    assert.strictEqual(execCalledWith, 'copy');
    assert.ok(appendedEl);
    assert.strictEqual(appendedEl.contentEditable, 'true');
    assert.strictEqual(appendedEl.innerHTML, '<p><em>Rich</em></p>');
    assert.strictEqual(rangeNode, appendedEl);
    assert.strictEqual(rangesAdded, 1);
    assert.ok(rangesCleared >= 2);
    assert.strictEqual(removedEl, appendedEl);
    assert.strictEqual(focusRestored, true);
  }

  // 6. copyRichTextToClipboard returns false gracefully when neither API is available
  {
    const ok = await copyRichTextToClipboard('<p>x</p>', 'x', {
      navigator: {},
      document: null,
      window: {},
      Blob: null,
      ClipboardItem: null,
    });
    assert.strictEqual(ok, false);
  }

  console.log('PASS  html_export_test');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
