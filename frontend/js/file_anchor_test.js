// Unit tests for file_anchor.js pure helpers (link parsing, path->file:// URL, misc predicates).
const assert = require('assert');

global.window = global;
global.document = {
  documentElement: { lang: 'ja' },
  getElementById: () => null,
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, querySelector: () => null }),
  head: { appendChild() {} },
  body: { appendChild() {} },
  addEventListener: () => {}
};
global.backend = {};

const FA = require('./file_anchor.js');

// ---- findLinkAt ---------------------------------------------------------------------------------

(function testPlainFileUrlLink() {
  const text = 'see [report](file:///C:/Users/a/report.pdf) for details';
  const caret = text.indexOf('report.pdf') + 2;
  const link = FA.findLinkAt(text, caret);
  assert.ok(link);
  assert.strictEqual(link.isImage, false);
  assert.strictEqual(link.label, 'report');
  assert.strictEqual(link.target, 'file:///C:/Users/a/report.pdf');
})();

(function testImageRelativeLink() {
  const text = '![photo](./assets/x.png)';
  const link = FA.findLinkAt(text, 5);
  assert.ok(link);
  assert.strictEqual(link.isImage, true);
  assert.strictEqual(link.target, './assets/x.png');
})();

(function testAngleWrappedTargetWithSpaces() {
  const text = 'open [doc](<file:///C:/My Documents/a (1).pdf>) now';
  const caret = text.indexOf('My Documents') + 3;
  const link = FA.findLinkAt(text, caret);
  assert.ok(link, 'angle-wrapped target with spaces and parens must parse');
  assert.strictEqual(link.target, 'file:///C:/My Documents/a (1).pdf');
})();

(function testPercentEncodedParenInTarget() {
  const text = '[f](./assets/a%29b.txt)';
  const link = FA.findLinkAt(text, 5);
  assert.ok(link);
  assert.strictEqual(link.target, './assets/a%29b.txt');
})();

(function testHttpLinksAreRemoteAndMailtoIsIgnored() {
  const web = FA.findLinkAt('[site](https://example.com)', 3);
  assert.ok(web, 'a web link is now openable from the editor');
  assert.strictEqual(web.remote, true);
  assert.strictEqual(web.target, 'https://example.com');
  const local = FA.findLinkAt('[doc](./a.pdf)', 3);
  assert.strictEqual(local.remote, false);
  assert.strictEqual(FA.findLinkAt('[me](mailto:a@example.com)', 3), null, 'nothing to open for mailto:');
  assert.strictEqual(FA.findLinkAt('[x](javascript:alert(1))', 3), null, 'other schemes are not links');
})();

(function testBareUrlUnderCaret() {
  const text = 'see https://example.com/a?b=1#c, then more';
  const caret = text.indexOf('example') + 2;
  const link = FA.findLinkAt(text, caret);
  assert.ok(link);
  assert.strictEqual(link.remote, true);
  assert.strictEqual(link.target, 'https://example.com/a?b=1#c', 'trailing comma is not part of the address');
  assert.strictEqual(text.slice(link.start, link.end), link.target);
  assert.strictEqual(FA.findLinkAt(text, 1), null, 'caret in the plain words before it');
})();

(function testCaretInsideMarkdownLinkTargetIsTheMarkdownLink() {
  const text = '[label](https://example.com/x)';
  const link = FA.findLinkAt(text, text.indexOf('example'));
  assert.ok(link);
  assert.strictEqual(link.label, 'label', 'the address inside a Markdown link is not a second, bare link');
  assert.strictEqual(link.start, 0);
  assert.strictEqual(link.end, text.length);
})();

(function testTwoLinksOnOneLinePicksCorrectOne() {
  const text = '[a](./assets/a.png) and [b](./assets/b.png)';
  const bStart = text.lastIndexOf('[b]');
  const link = FA.findLinkAt(text, bStart + 1);
  assert.strictEqual(link.label, 'b');
  assert.strictEqual(link.target, './assets/b.png');

  const linkA = FA.findLinkAt(text, 1);
  assert.strictEqual(linkA.label, 'a');
})();

(function testCaretOutsideAnyLink() {
  const text = '[a](./assets/a.png) plain text after';
  const caret = text.indexOf('plain');
  assert.strictEqual(FA.findLinkAt(text, caret), null);
})();

(function testCaretOnBracketEdges() {
  const text = '[a](./assets/a.png)';
  assert.ok(FA.findLinkAt(text, 0), 'caret at the very start of the link');
  assert.ok(FA.findLinkAt(text, text.length), 'caret at the very end of the link');
})();

(function testNoLinkAtAll() {
  assert.strictEqual(FA.findLinkAt('just some text', 5), null);
  assert.strictEqual(FA.findLinkAt('', 0), null);
})();

// ---- collectImageLinks ----------------------------------------------------------------------

(function testCollectImageLinksSkipsNonImagesAndRemote() {
  const text = '[doc](./a.pdf)\n![pic](./b.png)\n![remote](https://x.example/c.png)';
  const links = FA.collectImageLinks(text);
  assert.strictEqual(links.length, 1);
  assert.strictEqual(links[0].target, './b.png');
})();

(function testCollectImageLinksSkipsNetworkPaths() {
  // B23: the hover scan must not even list //host/share and \\host\share targets (Windows opens them over SMB).
  const bs = String.fromCharCode(92);
  const text = [
    '![a](//evil.example/share/a.png)',
    '![b](<' + bs + bs + 'evil.example' + bs + 'share' + bs + 'b.png>)',
    '![c](' + bs + '/evil.example/c.png)',
    '![ok](./d.png)',
    '![ok2](/abs/e.png)',
    '![ok3](C:/f.png)'
  ].join('\n');
  const targets = FA.collectImageLinks(text).map((l) => l.target);
  assert.deepStrictEqual(targets, ['./d.png', '/abs/e.png', 'C:/f.png']);
})();

// ---- pathToFileUrl --------------------------------------------------------------------------

(function testWindowsPathWithSpace() {
  assert.strictEqual(FA.pathToFileUrl('C:\\Users\\a b\\file.txt'), 'file:///C:/Users/a%20b/file.txt');
})();

(function testWindowsPathWithHashAndPercent() {
  const url = FA.pathToFileUrl('C:\\notes\\a#1%.txt');
  assert.strictEqual(url, 'file:///C:/notes/a%231%25.txt');
})();

(function testPosixPathWithJapanese() {
  const url = FA.pathToFileUrl('/home/user/日本語 file.txt');
  assert.strictEqual(url, 'file:///home/user/' + encodeURIComponent('日本語 file.txt'));
})();

(function testEmptyOrInvalidPath() {
  assert.strictEqual(FA.pathToFileUrl(''), '');
  assert.strictEqual(FA.pathToFileUrl(undefined), '');
})();

// ---- resolveLocalImageSrc ---------------------------------------------------------------------

(function testResolveFileUrlToApiImage() {
  const src = FA.resolveLocalImageSrc('file:///C:/notes/x.png', '');
  assert.strictEqual(src, '/api/image?path=' + encodeURIComponent('C:/notes/x.png'));
})();

(function testResolveRelativeJoinsNoteDir() {
  const src = FA.resolveLocalImageSrc('./assets/x.png', 'C:\\notes');
  assert.strictEqual(src, '/api/image?path=' + encodeURIComponent('C:\\notes/./assets/x.png'));
})();

(function testResolveRefusesNetworkPaths() {
  // B23: nothing that names another machine is turned into an /api/image request, whatever the spelling.
  const bs = String.fromCharCode(92);
  for (const target of [
    '//evil.example/share/pic.png',
    bs + bs + 'evil.example' + bs + 'share' + bs + 'pic.png',
    '/' + bs + 'evil.example/share/pic.png',
    bs + '/evil.example/share/pic.png',
    bs + '??' + bs + 'UNC' + bs + 'evil.example' + bs + 'share' + bs + 'pic.png',
    bs + bs + '?' + bs + 'UNC' + bs + 'evil.example' + bs + 'share' + bs + 'pic.png',
    bs + bs + '.' + bs + 'pipe' + bs + 'pic.png',
    '../secret.png',
    'assets' + bs + '..' + bs + '..' + bs + 'secret.png',
    '/api/image?path=x.png',
    '%2F%2Fevil.example/share/pic.png',
    '%5C%5Cevil.example%5Cshare%5Cpic.png',
    'file://///evil.example/share/pic.png'
  ]) {
    assert.strictEqual(FA.resolveLocalImageSrc(target, ''), '', 'refused: ' + target);
    assert.strictEqual(FA.resolveLocalImageSrc(target, 'C:' + bs + 'notes'), '', 'refused with a note folder: ' + target);
  }
  // Local files still resolve, including a double slash that is not at the start.
  assert.strictEqual(FA.resolveLocalImageSrc('/abs/a.png', ''), '/api/image?path=' + encodeURIComponent('/abs/a.png'));
  assert.strictEqual(FA.resolveLocalImageSrc('a//b.png', 'C:' + bs + 'n'), '/api/image?path=' + encodeURIComponent('C:' + bs + 'n/a//b.png'));
})();

// ---- escapeLabel / isImageName / hasFiles ------------------------------------------------------

(function testEscapeLabel() {
  assert.strictEqual(FA.escapeLabel('a[1]b'), 'a\\[1\\]b');
  assert.strictEqual(FA.escapeLabel(''), '');
})();

(function testIsImageName() {
  assert.strictEqual(FA.isImageName('x.png'), true);
  assert.strictEqual(FA.isImageName('x.PDF'), false);
  assert.strictEqual(FA.isImageName('x', 'image/jpeg'), true);
})();

(function testHasFiles() {
  assert.strictEqual(FA.hasFiles({ types: ['Files', 'text/plain'] }), true);
  assert.strictEqual(FA.hasFiles({ types: ['text/plain'] }), false);
  assert.strictEqual(FA.hasFiles({ files: [{}] }), true);
  assert.strictEqual(FA.hasFiles({ files: [] }), false);
  assert.strictEqual(FA.hasFiles(null), false);
})();

(function testEncodeLinkTargetRoundTrips() {
  const encoded = FA.encodeLinkTarget('./assets/my photo (1).png');
  assert.strictEqual(encoded, './assets/my%20photo%20%281%29.png');
  const text = 'see ![pic](' + encoded + ') end';
  const hit = FA.findLinkAt(text, 8);
  assert.ok(hit && hit.isImage, 'an encoded target must be found as a link');
  assert.strictEqual(hit.target, encoded);
  assert.strictEqual(FA.encodeLinkTarget('./assets/日本語.png'), './assets/日本語.png');
  assert.strictEqual(FA.encodeLinkTarget(''), '');
})();

// ---- scanLinks / segmentText (the link marks) --------------------------------------------------

(function testScanLinksFindsEveryKindInOrder() {
  const text = 'a [doc](./a.pdf) b ![pic](./b.png) c https://x.example/p d [w](https://w.example) e';
  const links = FA.scanLinks(text);
  assert.deepStrictEqual(links.map((l) => [l.target, l.isImage, l.remote]), [
    ['./a.pdf', false, false],
    ['./b.png', true, false],
    ['https://w.example', false, true],
    ['https://x.example/p', false, true]
  ].sort((a, b) => text.indexOf(a[0]) - text.indexOf(b[0])));
  for (let i = 1; i < links.length; i++) assert.ok(links[i].start >= links[i - 1].end, 'ordered, not overlapping');
  links.forEach((l) => assert.ok(text.slice(l.start, l.end).length > 0));
})();

(function testScanLinksSkipsWhatCannotBeOpened() {
  const links = FA.scanLinks('[m](mailto:a@b.c) [j](javascript:x) [e]() https:// plain');
  assert.strictEqual(links.length, 0);
})();

(function testBareUrlStopsAtJapaneseAndBrackets() {
  const a = FA.scanLinks('詳しくは https://example.com/pathです。');
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].target, 'https://example.com/path');
  const b = FA.scanLinks('<https://example.com/x> and (https://example.com/y)');
  assert.deepStrictEqual(b.map((l) => l.target), ['https://example.com/x', 'https://example.com/y']);
})();

(function testScanLinksHonoursTheLimit() {
  const text = Array.from({ length: 50 }, (_, i) => '[l' + i + '](./f' + i + '.md)').join(' ');
  assert.strictEqual(FA.scanLinks(text, 10).length, 10);
  assert.strictEqual(FA.scanLinks(text).length, 50);
  assert.deepStrictEqual(FA.scanLinks('', 5), []);
  assert.deepStrictEqual(FA.scanLinks('no links here'), []);
})();

(function testSegmentTextRebuildsTheNote() {
  const text = 'x [a](./a.md) y\nhttps://e.example z';
  const links = FA.scanLinks(text);
  const parts = FA.segmentText(text, links);
  assert.strictEqual(parts.map((p) => p.text).join(''), text, 'the pieces put back together are the note');
  assert.ok(parts.every((p) => p.text.length > 0), 'no empty pieces');
  const linkParts = parts.filter((p) => p.link >= 0);
  assert.deepStrictEqual(linkParts.map((p) => p.text), ['[a](./a.md)', 'https://e.example']);
  assert.deepStrictEqual(linkParts.map((p) => p.link), [0, 1]);
  assert.deepStrictEqual(FA.segmentText('plain', []), [{ text: 'plain', link: -1 }]);
  assert.deepStrictEqual(FA.segmentText('', []), []);
})();

// ---- openOrReveal / handleEditorClick security validation --------------------------------------

(async function testHandleEditorClickBlocksUnsafeTargets() {
  const openPathCalls = [];
  const revealPathCalls = [];
  const toasts = [];
  const prevBackend = global.backend;
  const prevBridge = global.SykiBridge;

  global.backend = {
    openPath: async (p, dir) => { openPathCalls.push({ p, dir }); },
    revealPath: async (p, dir) => { revealPathCalls.push({ p, dir }); }
  };
  global.SykiBridge = {
    getNoteDir: async () => 'C:\\Users\\alice\\notes',
    showMessage: (msg) => { toasts.push(msg); }
  };

  try {
    const blockedOpenCases = [
      'See [Check](./marker.cmd) for notes',
      'See [Check](C:\\Windows\\System32\\notepad.exe) for notes',
      'See [Report](<\\\\127.0.0.1\\share\\marker.txt>) for notes',
      'See [Report](file://///127.0.0.1/share/marker.txt) for notes',
      'See [Report](file:////127.0.0.1/share/marker.txt) for notes',
      'See [Report](file://127.0.0.1/share/marker.txt) for notes',
      'See [Report](//127.0.0.1/share/marker.txt) for notes',
      'See [Report](\\/127.0.0.1/share/marker.txt) for notes',
      'See [Report](%5C%5C127.0.0.1%5Cshare%5Cmarker.txt) for notes',
      'See [Device](<\\\\?\\C:\\Windows\\win.ini>) for notes',
      'See [Pipe](<\\\\.\\pipe\\test>) for notes',
      'See [Dot](C:\\notes\\run.exe.) for notes',
      'See [Spaces](<C:\\notes\\run.BAT. >) for notes',
      'See [Shortcut](./launch.lnk) for notes',
      'See [Script](./payload.ps1) for notes',
      'See [ADS](C:\\notes\\note.txt:stream) for notes'
    ];

    for (const md of blockedOpenCases) {
      const caret = md.indexOf('[') + 2;
      const handled = global.FileAnchor.handleEditorClick({ value: md, selectionStart: caret }, { ctrlKey: true });
      assert.strictEqual(handled, true, 'click on link should be handled: ' + md);
    }
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(openPathCalls.length, 0, 'openPath must not be called for executable, UNC, device, or ADS targets');
    assert.strictEqual(toasts.length, blockedOpenCases.length, 'each blocked open should show an error toast');

    // Alt+Click reveal must also block UNC/device/ADS paths to prevent SMB NTLM leaks
    const blockedRevealCases = [
      'See [Report](<\\\\127.0.0.1\\share\\marker.txt>) for notes',
      'See [Report](file://///127.0.0.1/share/marker.txt) for notes',
      'See [Report](file://127.0.0.1/share/marker.txt) for notes',
      'See [Device](<\\\\?\\C:\\Windows\\win.ini>) for notes',
      'See [ADS](C:\\notes\\note.txt:stream) for notes'
    ];
    for (const md of blockedRevealCases) {
      const caret = md.indexOf('[') + 2;
      global.FileAnchor.handleEditorClick({ value: md, selectionStart: caret }, { altKey: true });
    }
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(revealPathCalls.length, 0, 'revealPath must not be called for UNC, device, or ADS targets');

    // Alt+Click reveal on a regular local file (even a script) is allowed
    const revealOk = 'See [Script](./marker.cmd) for notes';
    global.FileAnchor.handleEditorClick({ value: revealOk, selectionStart: revealOk.indexOf('[') + 2 }, { altKey: true });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(revealPathCalls.length, 1);
    assert.strictEqual(revealPathCalls[0].p, './marker.cmd');

    // Ctrl+Click on safe local documents and folders continues to work
    const allowedOpenCases = [
      ['See [Doc](./readme.md) for notes', './readme.md'],
      ['See [PDF](file:///C:/Users/alice/report.pdf) for notes', 'C:/Users/alice/report.pdf'],
      ['See [Pic](./assets/photo.png) for notes', './assets/photo.png'],
      ['See [Folder](C:\\Users\\alice\\Documents) for notes', 'C:\\Users\\alice\\Documents']
    ];
    for (const [md] of allowedOpenCases) {
      const caret = md.indexOf('[') + 2;
      global.FileAnchor.handleEditorClick({ value: md, selectionStart: caret }, { ctrlKey: true });
    }
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(
      openPathCalls.map((c) => c.p),
      allowedOpenCases.map(([, expected]) => expected)
    );

    // ---- handleDrop / insertOneFile backend rejection handling ----------------------------------
    const prevFileReader = global.FileReader;
    const dropToasts = [];
    const insertedChunks = [];
    const notifyCalls = [];
    global.FileReader = class MockFileReader {
      readAsDataURL(file) {
        this.result = 'data:application/octet-stream;base64,' + Buffer.from(file.content || 'abc').toString('base64');
        if (typeof this.onload === 'function') this.onload();
      }
    };
    global.backend = {
      importAssetFile: async (_dir, name) => {
        if (/\.(exe|bat|ps1|svg|html)$/i.test(name)) {
          throw new Error('disallowed asset extension: ' + name.split('.').pop().toLowerCase());
        }
        return { relPath: './assets/' + name, fileUrl: 'file:///C:/notes/assets/' + name };
      }
    };
    global.SykiBridge = {
      getNoteDir: async () => 'C:\\Users\\alice\\notes',
      showMessage: (msg) => { dropToasts.push(msg); },
      insertTextWithUndo: (text) => { insertedChunks.push(text); },
      notifyEdited: () => { notifyCalls.push(true); }
    };

    try {
      const editor = { value: '', parentElement: null };
      const rejectedDrop = await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: { types: ['Files'], files: [{ name: 'payload.exe', size: 12, content: 'MZ' }] }
      }, editor);
      assert.strictEqual(rejectedDrop, true);
      assert.strictEqual(insertedChunks.length, 0, 'rejected import must not insert any markdown link');
      assert.strictEqual(notifyCalls.length, 0, 'rejected import must not mark editor edited');
      assert.strictEqual(dropToasts.length, 1, 'rejected import must show an error toast');
      assert.ok(
        dropToasts[0].includes('payload.exe') && dropToasts[0].includes('disallowed asset extension: exe'),
        'toast should surface filename and backend rejection reason, got: ' + dropToasts[0]
      );

      const mixedDrop = await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: {
          types: ['Files'],
          files: [
            { name: 'script.ps1', size: 10, content: 'echo 1' },
            { name: 'report.pdf', size: 20, content: '%PDF' }
          ]
        }
      }, editor);
      assert.strictEqual(mixedDrop, true);
      assert.strictEqual(dropToasts.length, 2, 'rejected file in mixed drop must show toast');
      assert.ok(dropToasts[1].includes('script.ps1'), 'toast should mention rejected file name');
      assert.deepStrictEqual(insertedChunks, ['[report.pdf](./assets/report.pdf)\n']);
      assert.strictEqual(notifyCalls.length, 1);
    } finally {
      global.FileReader = prevFileReader;
    }

    console.log('file_anchor_test.js: all assertions passed');
  } finally {
    global.backend = prevBackend;
    global.SykiBridge = prevBridge;
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
