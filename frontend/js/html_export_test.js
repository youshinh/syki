const assert = require('node:assert/strict');
const {
  copyRichTextToClipboard,
} = require('./html_export.js');

async function run() {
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

  // 5. copyRichTextToClipboard returns false when navigator.clipboard.write rejects
  {
    let writeCalled = 0;
    const ok = await copyRichTextToClipboard('<p><em>Rich</em></p>', '*Rich*', {
      navigator: {
        clipboard: {
          async write() {
            writeCalled++;
            throw new Error('NotAllowedError');
          },
        },
      },
      Blob: function FakeBlob(parts, opts) { return { parts, opts }; },
      ClipboardItem: function FakeClipboardItem(data) { return { data }; },
    });

    assert.strictEqual(writeCalled, 1);
    assert.strictEqual(ok, false);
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
