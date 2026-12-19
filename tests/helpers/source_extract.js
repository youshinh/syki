'use strict';

const assert = require('node:assert/strict');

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

function extractSlice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start !== -1, `Could not find start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end !== -1, `Could not find end marker: ${endMarker}`);
  return src.slice(start, end);
}

module.exports = {
  extractFunctionSource,
  extractFunctionSources,
  extractSlice,
};
