// Regression checks ensuring frontend/js/app.js does not cache lazy-loaded globals at startup
// or keep duplicated inline fallbacks for infographic_prompt.js, find_replace_engine.js,
// line_operations.js, or editor_zoom.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP_JS_PATH = path.join(__dirname, 'app.js');
const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');

console.log('=== Lazy Module Delegation Regression Tests ===');

// 1. Must not cache window.InfographicPrompt or window.EditorZoom at startup/top-level
assert.ok(
  !/const\s+infoPrompt\s*=\s*[^;\n]*window\.InfographicPrompt/.test(appSrc),
  'app.js must not cache window.InfographicPrompt into a startup const'
);
assert.ok(
  !/^\s{2}const\s+zoomMod\s*=\s*window\.EditorZoom\b/m.test(appSrc),
  'app.js must not cache window.EditorZoom at startup scope'
);

// 2. Removed inline fallback declarations must not return to app.js
const REMOVED_FALLBACK_DECLS = [
  /function\s+getInfographicStylePrompt\s*\(/,
  /const\s+CLEAN_INFOGRAPHIC_STYLE\s*=/,
  /const\s+CLEAN_INFOGRAPHIC_NEGATIVES\s*=/,
  /function\s+extractFlowDirectionText\s*\(/,
  /function\s+deriveDiagramTitle\s*\(/,
  /function\s+buildInfographicImagePrompt\s*\(/,
  /function\s+isDedicatedImageModel\s*\(/,
  /function\s+buildFindRegex\s*\(/,
  /function\s+isWholeWordMatch\s*\(/,
  /function\s+scanFindMatches\s*\(/,
  /function\s+expandReplacement\s*\(/,
  /function\s+getLineBoundaries\s*\(/,
];
for (const re of REMOVED_FALLBACK_DECLS) {
  assert.ok(!re.test(appSrc), `Inline fallback returned to app.js: ${re}`);
}

// 3. Infographic prompt functions must guard with ensureFeature('ai') and read window.InfographicPrompt dynamically
const genImgMatch = appSrc.match(/async\s+function\s+generateImageFromMermaid\s*\([\s\S]*?\n  \}/);
assert.ok(genImgMatch, 'generateImageFromMermaid should be an async function');
assert.ok(genImgMatch[0].includes("ensureFeature('ai')"), 'generateImageFromMermaid must guard with ensureFeature(\'ai\')');
assert.ok(genImgMatch[0].includes('window.InfographicPrompt'), 'generateImageFromMermaid must read window.InfographicPrompt dynamically');
assert.ok(
  genImgMatch[0].indexOf('editorEl.selectionStart') < genImgMatch[0].indexOf("ensureFeature('ai')"),
  'generateImageFromMermaid must capture editor selection before awaiting ensureFeature(\'ai\')'
);

const genPromptMatch = appSrc.match(/async\s+function\s+generateImagePromptFromMermaid\s*\([\s\S]*?\n  \}/);
assert.ok(genPromptMatch, 'generateImagePromptFromMermaid should be an async function');
assert.ok(genPromptMatch[0].includes("ensureFeature('ai')"), 'generateImagePromptFromMermaid must guard with ensureFeature(\'ai\')');
assert.ok(genPromptMatch[0].includes('window.InfographicPrompt'), 'generateImagePromptFromMermaid must read window.InfographicPrompt dynamically');

// 4. Find & replace must guard with ensureFeature('search') and delegate to window.FindReplaceEngine
const openFindBarMatch = appSrc.match(/async\s+function\s+openFindBar\s*\([\s\S]*?\n  \}/);
assert.ok(openFindBarMatch, 'openFindBar should be an async function');
assert.ok(openFindBarMatch[0].includes("ensureFeature('search')"), 'openFindBar must await ensureFeature(\'search\')');
assert.ok(
  openFindBarMatch[0].indexOf("ensureFeature('search')") < openFindBarMatch[0].indexOf("findReplaceBar.classList.remove('hidden')"),
  'openFindBar must await ensureFeature(\'search\') before revealing findReplaceBar'
);

const searchMatch = appSrc.match(/function\s+searchMatches\s*\([\s\S]*?\n  \}/);
assert.ok(searchMatch, 'searchMatches function missing');
assert.ok(searchMatch[0].includes("ensureFeature('search')"), 'searchMatches must guard with ensureFeature(\'search\')');
assert.ok(searchMatch[0].includes('window.FindReplaceEngine'), 'searchMatches must delegate to window.FindReplaceEngine');

const runReplaceMatch = appSrc.match(/async\s+function\s+runReplaceOperation\s*\([\s\S]*?\n  \}/);
assert.ok(runReplaceMatch, 'runReplaceOperation function missing');
assert.ok(runReplaceMatch[0].includes("ensureFeature('search')"), 'runReplaceOperation must guard with ensureFeature(\'search\')');
assert.ok(runReplaceMatch[0].includes('window.FindReplaceEngine'), 'runReplaceOperation must delegate to window.FindReplaceEngine');

const replaceOneMatch = appSrc.match(/function\s+replaceOne\s*\([\s\S]*?\n  \}/);
assert.ok(replaceOneMatch, 'replaceOne function missing');
assert.ok(replaceOneMatch[0].includes('runReplaceOperation('), 'replaceOne must delegate to runReplaceOperation');

const replaceAllMatch = appSrc.match(/function\s+replaceAll\s*\([\s\S]*?\n  \}/);
assert.ok(replaceAllMatch, 'replaceAll function missing');
assert.ok(replaceAllMatch[0].includes('runReplaceOperation('), 'replaceAll must delegate to runReplaceOperation');

// 5. Line operations must guard with ensureFeature('editorTools') and delegate to window.LineOperations
for (const fnName of ['executeMoveLine', 'executeDuplicateLine', 'executeDeleteLine']) {
  const m = appSrc.match(new RegExp(`function\\s+${fnName}\\s*\\([\\s\\S]*?\\n  \\}`));
  assert.ok(m, `${fnName} function missing`);
  assert.ok(m[0].includes("ensureFeature('editorTools')"), `${fnName} must guard with ensureFeature('editorTools')`);
  assert.ok(m[0].includes('window.LineOperations'), `${fnName} must delegate to window.LineOperations`);
}

// 6. Editor zoom handlers must guard with ensureFeature('editorTools') and startup must use persist = false
for (const fnName of ['zoomIn', 'zoomOut', 'zoomReset']) {
  const m = appSrc.match(new RegExp(`function\\s+${fnName}\\s*\\([\\s\\S]*?\\n  \\}`));
  assert.ok(m, `${fnName} function missing`);
  assert.ok(m[0].includes("ensureFeature('editorTools')"), `${fnName} must guard with ensureFeature('editorTools')`);
  assert.ok(m[0].includes('window.EditorZoom'), `${fnName} must read window.EditorZoom dynamically`);
}
assert.ok(
  /applyFontSize\s*\(\s*currentFontSize\s*,\s*false\s*\)/.test(appSrc),
  'Startup font application must call applyFontSize(currentFontSize, false)'
);

console.log('All lazy module delegation regression tests passed.');
