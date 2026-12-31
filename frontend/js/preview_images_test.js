// Unit tests for preview_images.js: local images whose path has a space or non-ASCII characters
// (the macOS "Application Support" folder) must reach the preview as the real file path.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createMockDocument, createMockNode } = require('../../tests/helpers/mock_dom.js');

global.window = global;
const PI = require('./preview_images.js');

// The real markdown-it the app ships, configured like app.js configures it.
const ctx = {};
ctx.window = ctx;
ctx.self = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'markdown-it.min.js'), 'utf8'), ctx);
function newMd() {
  const md = ctx.markdownit({ html: false, linkify: true, typographer: true, breaks: true });
  PI.installLooseImageRule(md);
  return md;
}
function srcsOf(md, text) {
  const out = [];
  const re = /<img src="([^"]*)" alt="([^"]*)"/g;
  let m;
  const html = md.render(text);
  while ((m = re.exec(html))) out.push({ src: m[1], alt: m[2] });
  return { html, imgs: out };
}

// ---- the reported case: a generated diagram under ~/Library/Application Support ---------------------

(function testSpaceInTargetIsAnImage() {
  const md = newMd();
  const { html, imgs } = srcsOf(md, '![Generated Diagram](/Users/you/Library/Application Support/syki-sok/assets/diagram_1.jpg)');
  assert.strictEqual(imgs.length, 1, 'a target with a space must render as an image, got: ' + html);
  assert.strictEqual(imgs[0].alt, 'Generated Diagram');
  assert.strictEqual(imgs[0].src, '/Users/you/Library/Application%20Support/syki-sok/assets/diagram_1.jpg');
  assert.strictEqual(
    PI.resolveLocalImagePath(imgs[0].src, ''),
    '/Users/you/Library/Application Support/syki-sok/assets/diagram_1.jpg',
    'the preview must ask for the real path, not the percent-encoded text');
})();

(function testWithoutTheRuleTheSourceStaysText() {
  // Documents why the rule exists: stock markdown-it shows the source.
  const stock = ctx.markdownit({ html: false, linkify: true, typographer: true, breaks: true });
  assert.strictEqual(srcsOf(stock, '![x](/a b/c.png)').imgs.length, 0);
})();

(function testEncodedTargetsFromTheApp() {
  const md = newMd();
  // What the app now writes (Go markdownTarget): spaces and parentheses escaped.
  const { imgs } = srcsOf(md, '![Generated Diagram](/Users/you/Library/Application%20Support/syki-sok/assets/d.jpg)');
  assert.strictEqual(imgs.length, 1);
  assert.strictEqual(PI.resolveLocalImagePath(imgs[0].src, ''), '/Users/you/Library/Application Support/syki-sok/assets/d.jpg');
  const paren = srcsOf(md, '![x](assets/my%20photo%20%281%29.png)').imgs[0];
  assert.strictEqual(PI.resolveLocalImagePath(paren.src, '/notes'), '/notes/assets/my photo (1).png');
})();

(function testWindowsPathWithASpace() {
  const md = newMd();
  const { imgs } = srcsOf(md, '![x](C:/Users/a b/AppData/Roaming/syki-sok/assets/d.png)');
  assert.strictEqual(imgs.length, 1);
  assert.strictEqual(PI.resolveLocalImagePath(imgs[0].src, ''), 'C:/Users/a b/AppData/Roaming/syki-sok/assets/d.png');
})();

(function testNonAsciiAndPercentInNames() {
  const md = newMd();
  const jp = srcsOf(md, '![x](assets/写真.png)').imgs[0];
  assert.strictEqual(PI.resolveLocalImagePath(jp.src, '/n'), '/n/assets/写真.png', 'Japanese file names were sent percent-encoded before');
  const pct = srcsOf(md, '![x](assets/100%.png)').imgs[0];
  assert.strictEqual(PI.resolveLocalImagePath(pct.src, '/n'), '/n/assets/100%.png');
  assert.strictEqual(PI.resolveLocalImagePath('assets/bad%zz.png', '/n'), '/n/assets/bad%zz.png', 'a stray % is kept');
})();

// ---- the rule must not disturb anything it does not own ---------------------------------------------

(function testOrdinaryImagesAndTextAreUntouched() {
  const md = newMd();
  const a = srcsOf(md, '![a](assets/x.png)').imgs;
  assert.deepStrictEqual(a, [{ src: 'assets/x.png', alt: 'a' }]);
  const titled = srcsOf(md, '![a](assets/x.png "a title")').imgs;
  assert.strictEqual(titled.length, 1, 'an image with a title still renders (the built-in rule)');
  const angle = srcsOf(md, '![a](<assets/my pic.png>)').imgs;
  assert.strictEqual(angle.length, 1, 'the CommonMark angle-bracket form still works');
  // Not an image extension: stays text, like before.
  assert.strictEqual(srcsOf(md, '![a](not an image)').imgs.length, 0);
  assert.strictEqual(srcsOf(md, '![a](notes and more.txt)').imgs.length, 0);
  // A normal link is not turned into an image.
  assert.strictEqual(srcsOf(md, '[a](assets/x y.png)').imgs.length, 0);
})();

(function testCodeIsNotRewritten() {
  const md = newMd();
  const html = md.render('```\n![x](/a b/c.png)\n```\n\n`![x](/a b/c.png)`');
  assert.ok(!/<img/.test(html), 'code must show the source, not a picture: ' + html);
  assert.ok(html.includes('![x](/a b/c.png)'), 'the source text is kept in code');
})();

(function testTwoImagesOnOneLine() {
  const md = newMd();
  const { imgs } = srcsOf(md, '![a](/p q/a.png) and ![b](/r s/b.jpg)');
  assert.strictEqual(imgs.length, 2);
  assert.strictEqual(imgs[1].src, '/r%20s/b.jpg');
})();

(function testRuleIsInstalledOnce() {
  const md = newMd();
  PI.installLooseImageRule(md);
  PI.installLooseImageRule(md);
  assert.strictEqual(srcsOf(md, '![a](/p q/a.png)').imgs.length, 1);
  PI.installLooseImageRule(null); // must not throw
})();

// ---- resolveLocalImagePath ---------------------------------------------------------------------------

(function testResolveLocalImagePath() {
  const r = PI.resolveLocalImagePath;
  assert.strictEqual(r('', '/n'), null);
  assert.strictEqual(r('https://example.com/a.png', '/n'), null);
  assert.strictEqual(r('http://example.com/a.png', '/n'), null);
  assert.strictEqual(r('data:image/png;base64,AAAA', '/n'), null);
  assert.strictEqual(r('/api/image?path=x', '/n'), '', 'raw /api/image src from Markdown must be blocked');
  assert.strictEqual(
    r('/api/image?path=%2F%5C127.0.0.1%5Cshare%5Cmarker.png', '/note/dir'),
    '',
    'raw /api/image with mixed-slash UNC query must be blocked'
  );
  assert.strictEqual(r('assets/a.png', '/notes'), '/notes/assets/a.png');
  assert.strictEqual(r('assets/a.png', ''), 'assets/a.png', 'an unsaved note has no folder to resolve against');
  assert.strictEqual(r('C:\\pics\\a.png', '/notes'), 'C:\\pics\\a.png');
  assert.strictEqual(r('C:/pics/a.png', '/notes'), 'C:/pics/a.png');
  assert.strictEqual(r('/abs/a.png', '/notes'), '/abs/a.png');
})();

(function testFileUrls() {
  const r = PI.resolveLocalImagePath;
  assert.strictEqual(r('file:///C:/pics/a%20b.png', ''), 'C:/pics/a b.png');
  assert.strictEqual(r('file:///Users/me/Library/Application%20Support/x.png', ''), '/Users/me/Library/Application Support/x.png',
    'a macOS file URL keeps its leading slash (it was dropped before, turning the path relative)');
  assert.strictEqual(r('file://C:/x.png', ''), 'C:/x.png');
})();

// ---- network paths (B23 of the UX review): //host/share/x.png is a file on another machine ------------------

(function testNetworkPathsAreNeverResolved() {
  const r = PI.resolveLocalImagePath;
  const bs = String.fromCharCode(92);
  // Windows opens both spellings over SMB; the server would hand either to os.Stat, so the preview must not ask.
  assert.strictEqual(r('//evil.example/share/pic.png', '/notes'), '');
  assert.strictEqual(r('//evil.example/share/pic.png', ''), '');
  assert.strictEqual(r(bs + bs + 'evil.example' + bs + 'share' + bs + 'pic.png', 'C:' + bs + 'notes'), '');
  assert.strictEqual(r('/' + bs + 'evil.example/share/pic.png', ''), '', 'mixed separators are the same thing to Windows');
  assert.strictEqual(r(bs + '/evil.example/share/pic.png', ''), '');
  assert.strictEqual(r('%2F%2Fevil.example/share/pic.png', '/notes'), '', 'percent-escaped slashes are decoded before the check');
  assert.strictEqual(r('%5C%5Cevil.example%5Cshare%5Cpic.png', ''), '');
  assert.strictEqual(r('file://///evil.example/share/pic.png', ''), '', 'a file: URL that spells a UNC path');
  assert.strictEqual(r('file:////evil.example/share/pic.png', ''), '');
  // Ordinary local paths still resolve.
  assert.strictEqual(r('/abs/a.png', '/notes'), '/abs/a.png');
  assert.strictEqual(r('C:' + bs + 'pics' + bs + 'a.png', '/notes'), 'C:' + bs + 'pics' + bs + 'a.png');
  assert.strictEqual(r('C:/pics/a.png', ''), 'C:/pics/a.png');
  assert.strictEqual(r('./a.png', '/notes'), '/notes/./a.png');
  assert.strictEqual(r('file:///Users/me/x.png', ''), '/Users/me/x.png');
  assert.strictEqual(r('file:///C:/x.png', ''), 'C:/x.png');
  assert.strictEqual(r('a//b.png', '/notes'), '/notes/a//b.png', 'a double slash inside a path is not a network path');
  assert.strictEqual(PI.isNetworkPath('//h/s'), true);
  assert.strictEqual(PI.isNetworkPath(bs + '??' + bs + 'UNC' + bs + '127.0.0.1' + bs + 'share' + bs + 'marker.png'), true);
  assert.strictEqual(PI.isNetworkPath(bs + bs + '?' + bs + 'UNC' + bs + '127.0.0.1' + bs + 'share' + bs + 'marker.png'), true);
  assert.strictEqual(PI.isNetworkPath(bs + bs + '.' + bs + 'pipe' + bs + 'a.png'), true);
  assert.strictEqual(PI.isNetworkPath('/' + bs + 'host' + bs + 'share' + bs + 'a.png'), true);
  assert.strictEqual(PI.isNetworkPath(bs + '/host/share/a.png'), true);
  assert.strictEqual(PI.isNetworkPath('/h/s'), false);
  assert.strictEqual(PI.isNetworkPath(''), false);

  // Device-namespace paths and parent-directory traversal are also blocked.
  assert.strictEqual(r(bs + '??' + bs + 'UNC' + bs + '127.0.0.1' + bs + 'share' + bs + 'marker.png', '/notes'), '');
  assert.strictEqual(r(bs + bs + '?' + bs + 'UNC' + bs + '127.0.0.1' + bs + 'share' + bs + 'marker.png', '/notes'), '');
  assert.strictEqual(r(bs + bs + '.' + bs + 'pipe' + bs + 'marker.png', '/notes'), '');
  assert.strictEqual(r('../secret.png', '/notes'), '');
  assert.strictEqual(r('assets/../../secret.png', '/notes'), '');
  assert.strictEqual(r('assets' + bs + '..' + bs + '..' + bs + 'secret.png', 'C:' + bs + 'notes'), '');
})();

(function testNetworkPathThroughTheRealMarkdownIt() {
  const md = newMd();
  const bs = String.fromCharCode(92);
  // (markdown-it reads a backslash pair in a link target as one backslash, so a UNC path needs four to survive as two)
  for (const target of ['//evil.example/share/pic.png', bs + bs + bs + bs + 'evil.example' + bs + 'share' + bs + 'pic.png']) {
    const { html, imgs } = srcsOf(md, 'x\n\n![img](' + target + ')\n');
    assert.strictEqual(imgs.length, 1, 'still an image element: ' + html);
    assert.strictEqual(PI.resolveLocalImagePath(imgs[0].src, ''), '', 'what markdown-it emitted (' + imgs[0].src + ') is refused');
    assert.strictEqual(PI.resolveLocalImagePath(imgs[0].src, 'C:' + bs + 'notes'), '');
  }
})();

(function testHtmlPreviewImagePathConfinement() {
  const appSource = fs.readFileSync(path.join(__dirname, 'deferred_preview.js'), 'utf8');
  const start = appSource.indexOf('function htmlPreviewImagePath(');
  const end = appSource.indexOf('\n  function hasHtmlPreviewImages(', start);
  assert.ok(start !== -1 && end > start, 'htmlPreviewImagePath must be present in app.js');
  const fnSource = appSource.slice(start, end) + '\nhtmlPreviewImagePath;';
  const htmlPreviewImagePath = vm.runInNewContext(fnSource);
  const bs = String.fromCharCode(92);

  // Allowed: relative image paths inside noteDir
  assert.strictEqual(htmlPreviewImagePath('./assets/diagram.png', '/note/dir'), '/note/dir/assets/diagram.png');
  assert.strictEqual(htmlPreviewImagePath('assets/diagram.png', 'C:' + bs + 'notes'), 'C:' + bs + 'notes/assets/diagram.png');
  assert.strictEqual(htmlPreviewImagePath('diagram.svg?v=1', '/note/dir/'), '/note/dir/diagram.svg');

  // Blocked: missing noteDir, absolute paths, file: URLs, parent traversal, UNC/device paths, raw /api/image
  assert.strictEqual(htmlPreviewImagePath('./assets/diagram.png', ''), null);
  assert.strictEqual(htmlPreviewImagePath('/outside-note-dir/marker.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath('C:' + bs + 'outside' + bs + 'marker.png', 'C:' + bs + 'notes'), null);
  assert.strictEqual(htmlPreviewImagePath('C:/outside/marker.png', 'C:/notes'), null);
  assert.strictEqual(htmlPreviewImagePath('file:///outside/marker.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath('../secret.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath('assets/../../secret.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath('assets/%2e%2e/secret.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath(bs + bs + 'host' + bs + 'share' + bs + 'a.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath('/' + bs + 'host' + bs + 'share' + bs + 'a.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath(bs + '/host/share/a.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath(bs + '??' + bs + 'UNC' + bs + 'host' + bs + 'share' + bs + 'a.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath(bs + bs + '?' + bs + 'UNC' + bs + 'host' + bs + 'share' + bs + 'a.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath(bs + bs + '.' + bs + 'pipe' + bs + 'a.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath('/api/image?path=a.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath('https://example.com/a.png', '/note/dir'), null);
  assert.strictEqual(htmlPreviewImagePath('javascript:alert(1).png', '/note/dir'), null);
})();

// ---- unsaved relative path classification & inline fallback rendering --------------------------------

(function testIsUnsavedRelativeImagePath() {
  const isUnsaved = PI.isUnsavedRelativeImagePath;
  const bs = String.fromCharCode(92);

  // Relative local paths in an unsaved note (empty noteDir) -> true
  assert.strictEqual(isUnsaved('assets/diagram.png', ''), true);
  assert.strictEqual(isUnsaved('./photo.jpg', ''), true);
  assert.strictEqual(isUnsaved('image.png', ''), true);
  assert.strictEqual(isUnsaved('assets/%E5%86%99%E7%9C%9F.png', ''), true);

  // Saved note (non-empty noteDir) -> false
  assert.strictEqual(isUnsaved('assets/diagram.png', '/notes'), false);
  assert.strictEqual(isUnsaved('./photo.jpg', 'C:' + bs + 'notes'), false);

  // Absolute paths and file: URLs in an unsaved note -> false
  assert.strictEqual(isUnsaved('/abs/photo.png', ''), false);
  assert.strictEqual(isUnsaved('C:/pics/photo.png', ''), false);
  assert.strictEqual(isUnsaved('C:' + bs + 'pics' + bs + 'photo.png', ''), false);
  assert.strictEqual(isUnsaved('file:///Users/me/photo.png', ''), false);
  assert.strictEqual(isUnsaved('file:///C:/pics/photo.png', ''), false);

  // Blocked paths (network/UNC, traversal, raw /api/image) -> false (classified as blocked, not unsaved relative)
  assert.strictEqual(isUnsaved('//evil.example/share/a.png', ''), false);
  assert.strictEqual(isUnsaved('../secret.png', ''), false);
  assert.strictEqual(isUnsaved('/api/image?path=a.png', ''), false);

  // Remote, data URIs, and empty -> false
  assert.strictEqual(isUnsaved('https://example.com/a.png', ''), false);
  assert.strictEqual(isUnsaved('http://example.com/a.png', ''), false);
  assert.strictEqual(isUnsaved('data:image/png;base64,AAAA', ''), false);
  assert.strictEqual(isUnsaved('', ''), false);
})();

(function testFormatFallbackDetailAndPlainTextEscaping() {
  assert.strictEqual(
    PI.formatFallbackDetail('assets/%E5%86%99%E7%9C%9F.png', 'Architecture'),
    'Architecture (assets/写真.png)'
  );
  assert.strictEqual(
    PI.formatFallbackDetail('assets/only.png', ''),
    'assets/only.png'
  );
  assert.strictEqual(
    PI.formatFallbackDetail('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==', 'Inline badge'),
    'Inline badge',
    'data: URI payload must not be dumped into fallback detail'
  );
  assert.strictEqual(
    PI.formatFallbackDetail('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==', ''),
    'data:'
  );

  const doc = createMockDocument();
  const p = createMockNode('p', doc);
  const img = createMockNode('img', doc);
  const xssAlt = '<img src=x onerror=alert(1)>';
  const xssSrc = '//evil.example/<script>alert(2)</script>.png';
  img.setAttribute('src', xssSrc);
  img.setAttribute('alt', xssAlt);
  p.appendChild(img);

  const detail = PI.formatFallbackDetail(xssSrc, xssAlt);
  const box = PI.replacePreviewImageWithFallback(img, 'Image blocked for security', detail, 'blocked');
  assert.ok(box, 'fallback element must be created');
  assert.strictEqual(box.tagName, 'SPAN', 'fallback must use inline <span> for validity inside <p>');
  assert.strictEqual(box.className, 'preview-image-fallback');
  assert.strictEqual(box.dataset.fallbackReason, 'blocked');
  assert.strictEqual(p.children.length, 1);
  assert.strictEqual(p.children[0], box);
  assert.strictEqual(img.dataset.previewImageFailed, '1');
  assert.strictEqual(img.getAttribute('src'), null);

  const reasonEl = box.children[0];
  const detailEl = box.children[1];
  assert.strictEqual(reasonEl.className, 'preview-image-fallback-reason');
  assert.strictEqual(reasonEl.textContent, 'Image blocked for security');
  assert.strictEqual(detailEl.className, 'preview-image-fallback-detail');
  assert.strictEqual(detailEl.textContent, xssAlt + ' (' + xssSrc + ')');
  assert.strictEqual(box.innerHTML, '', 'fallback must populate text via textContent, never innerHTML');
  assert.strictEqual(detailEl.innerHTML, '', 'detail must populate text via textContent, never innerHTML');
})();

(function testBindPreviewImageLoadErrorBeforeAndAfterWrap() {
  const doc = createMockDocument();

  // Case 1: error fires before .img-draw-wrap wrapping -> replaces bare <img>
  const p1 = createMockNode('p', doc);
  const img1 = createMockNode('img', doc);
  img1.complete = false;
  img1.naturalWidth = 0;
  img1.setAttribute('src', 'https://example.com/missing.png');
  p1.appendChild(img1);

  PI.bindPreviewImageLoadError(img1, 'Image could not be loaded', 'missing.png');
  assert.strictEqual(p1.children[0], img1, 'pending image stays in DOM until error fires');

  img1.dispatch('error');
  assert.strictEqual(p1.children.length, 1);
  assert.strictEqual(p1.children[0].className, 'preview-image-fallback');
  assert.strictEqual(p1.children[0].dataset.fallbackReason, 'load-failed');
  assert.strictEqual(img1.dataset.previewImageFailed, '1');

  // Dispatching error again is a no-op
  const firstFallback = p1.children[0];
  img1.dispatch('error');
  assert.strictEqual(p1.children[0], firstFallback);

  // Case 2: async race where ImageDraw wraps <img> in .img-draw-wrap BEFORE error fires -> replaces entire .img-draw-wrap
  const p2 = createMockNode('p', doc);
  const img2 = createMockNode('img', doc);
  img2.complete = false;
  img2.naturalWidth = 0;
  img2.setAttribute('src', '/api/image?path=gone.png');
  p2.appendChild(img2);

  PI.bindPreviewImageLoadError(img2, 'Image could not be loaded', 'gone.png');

  const wrap = createMockNode('span', doc, { className: 'img-draw-wrap' });
  const stage = createMockNode('span', doc, { className: 'img-draw-stage' });
  p2.insertBefore(wrap, img2);
  stage.appendChild(img2);
  wrap.appendChild(stage);
  assert.strictEqual(p2.children[0], wrap);

  img2.dispatch('error');
  assert.strictEqual(p2.children.length, 1);
  assert.strictEqual(p2.children[0].className, 'preview-image-fallback', 'enclosing .img-draw-wrap must be replaced');
  assert.strictEqual(p2.querySelector('.img-draw-wrap'), null, '.img-draw-wrap must be removed on load failure');

  // Case 3: cached failure (complete && naturalWidth === 0) -> replaced immediately
  const p3 = createMockNode('p', doc);
  const img3 = createMockNode('img', doc);
  img3.complete = true;
  img3.naturalWidth = 0;
  img3.setAttribute('src', 'https://example.com/cached-404.png');
  p3.appendChild(img3);

  PI.bindPreviewImageLoadError(img3, 'Image could not be loaded', 'cached-404.png');
  assert.strictEqual(p3.children.length, 1);
  assert.strictEqual(p3.children[0].className, 'preview-image-fallback', 'cached broken image must be replaced immediately');
})();

console.log('preview_images tests passed');
