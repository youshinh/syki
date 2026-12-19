'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

/**
 * Reads `frontend/js/app.js` concatenated with all extracted feature modules
 * under `frontend/js/features/*.js` so source-slicing tests work seamlessly
 * across the split app architecture.
 */
function readAppSources(frontendJsDir) {
  const parts = [fs.readFileSync(path.join(frontendJsDir, 'app.js'), 'utf8')];
  const featuresDir = path.join(frontendJsDir, 'features');
  if (fs.existsSync(featuresDir) && fs.statSync(featuresDir).isDirectory()) {
    for (const f of fs.readdirSync(featuresDir).filter((n) => n.endsWith('.js')).sort()) {
      parts.push(fs.readFileSync(path.join(featuresDir, f), 'utf8'));
    }
  }
  return parts.join('\n');
}

/**
 * Reads `frontend/css/style.css` concatenated with all component stylesheets
 * under `frontend/css/components/*.css`.
 */
function readStyleSources(frontendCssDir) {
  const parts = [fs.readFileSync(path.join(frontendCssDir, 'style.css'), 'utf8')];
  const componentsDir = path.join(frontendCssDir, 'components');
  if (fs.existsSync(componentsDir) && fs.statSync(componentsDir).isDirectory()) {
    for (const f of fs.readdirSync(componentsDir).filter((n) => n.endsWith('.css')).sort()) {
      parts.push(fs.readFileSync(path.join(componentsDir, f), 'utf8'));
    }
  }
  return parts.join('\n');
}

/**
 * Extracts a function definition from JavaScript source starting at `signature`
 * (either a substring or a RegExp matching the function header),
 * tracking parameter parentheses so default object parameters (e.g. `opts = {}`)
 * do not prematurely open or close the function body.
 */
function extractFunctionSource(src, signature) {
  let start = -1;
  if (signature instanceof RegExp) {
    const flags = signature.flags.replace(/[gy]/g, '');
    const re = new RegExp(signature.source, flags);
    const match = re.exec(src);
    assert.ok(match, `Expected function not found in source: ${signature}`);
    start = match.index;
  } else {
    start = src.indexOf(signature);
    assert.ok(start !== -1, `Expected function not found in source: ${signature}`);
  }
  let parenDepth = 0;
  let seenParams = false;
  let braceDepth = 0;
  let inFunc = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (!inFunc) {
      if (ch === '(') {
        parenDepth++;
        seenParams = true;
      } else if (ch === ')') {
        parenDepth--;
      } else if (ch === '{' && seenParams && parenDepth === 0) {
        braceDepth = 1;
        inFunc = true;
      }
      continue;
    }
    if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      braceDepth--;
      if (braceDepth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Could not find closing brace for ${signature}`);
}

function extractFunctionSources(src, signatures) {
  return signatures.map((sig) => extractFunctionSource(src, sig)).join('\n\n');
}

module.exports = {
  extractFunctionSource,
  extractFunctionSources,
  readAppSources,
  readStyleSources,
};
