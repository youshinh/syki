import fs from 'node:fs';
import path from 'node:path';
import { escapeRegExp, stripJsCommentsPreserveLines } from './_lib.mjs';

// Narrow allowlist for structural bridge members on deferredHost that are not
// destructured as helper functions by deferred modules:
// - state: live getter/setter bridge object (deferredHostState)
// - m: registry map populated by register() and read by app.js stubs
// - register: module registration method called by each deferred_*.js IIFE
export const DEFERRED_HOST_META_KEYS = new Set(['state', 'm', 'register']);

function extractObjectLiteralBody(src, declRe) {
  const m = declRe.exec(src);
  if (!m) return null;
  const openIdx = m.index + m[0].length - 1;
  if (src[openIdx] !== '{') return null;

  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\' && i + 1 < src.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return src.slice(openIdx + 1, i);
      }
    }
  }
  return null;
}

function splitTopLevelObjectEntries(body) {
  const entries = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let start = 0;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\' && i + 1 < body.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    else if (ch === ',' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      const part = body.slice(start, i).trim();
      if (part) entries.push(part);
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) entries.push(tail);
  return entries;
}

function parseDeferredHostState(appSrc) {
  let body = extractObjectLiteralBody(appSrc, /\b(?:const|let|var)\s+deferredHostState\s*=\s*\{/);
  let isDefineProperties = false;
  if (body === null) {
    body = extractObjectLiteralBody(
      appSrc,
      /\b(?:const|let|var)\s+deferredHostState\s*=\s*Object\.defineProperties\s*\(\s*\{\s*\}\s*,\s*\{/
    );
    isDefineProperties = body !== null;
  }
  if (body === null) return null;

  const props = new Map();
  for (const entry of splitTopLevelObjectEntries(body)) {
    if (!isDefineProperties) {
      const gm = /^get\s+([A-Za-z_$][\w$]*)\s*\(/.exec(entry);
      if (gm) {
        const rec = props.get(gm[1]) || { hasGetter: false, hasSetter: false };
        rec.hasGetter = true;
        props.set(gm[1], rec);
        continue;
      }
      const sm = /^set\s+([A-Za-z_$][\w$]*)\s*\(/.exec(entry);
      if (sm) {
        const rec = props.get(sm[1]) || { hasGetter: false, hasSetter: false };
        rec.hasSetter = true;
        props.set(sm[1], rec);
      }
      continue;
    }

    const pm = /^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+)$/.exec(entry);
    if (!pm) continue;
    const name = pm[1];
    const rhs = pm[2].trim();
    const callMatch = /^[A-Za-z_$][\w$]*\s*\(([\s\S]*)\)$/.exec(rhs);
    if (callMatch) {
      const args = splitTopLevelObjectEntries(callMatch[1]);
      const hasGetter = args.length >= 1 && args[0] !== 'undefined' && args[0] !== 'null';
      const hasSetter = args.length >= 2 && args[1] !== 'undefined' && args[1] !== 'null';
      props.set(name, { hasGetter, hasSetter });
      continue;
    }
    if (rhs.startsWith('{') && rhs.endsWith('}')) {
      const descEntries = splitTopLevelObjectEntries(rhs.slice(1, -1));
      const hasGetter = descEntries.some((d) => /^(?:get\s*:|get\s*\()/.test(d));
      const hasSetter = descEntries.some((d) => /^(?:set\s*:|set\s*\()/.test(d));
      props.set(name, { hasGetter, hasSetter });
    }
  }
  return props;
}

function parseDeferredHostKeys(appSrc) {
  const body = extractObjectLiteralBody(appSrc, /\b(?:const|let|var)\s+deferredHost\s*=\s*\{/);
  if (body === null) return null;

  const keys = [];
  for (const entry of splitTopLevelObjectEntries(body)) {
    const methodOrProp = /^(?:(?:async\s+|get\s+|set\s+)?([A-Za-z_$][\w$]*))\s*(?:\(|:|$)/.exec(entry);
    if (methodOrProp) {
      keys.push(methodOrProp[1]);
    }
  }
  return keys;
}

function parseDestructuredBindings(src, hostParam) {
  const bindings = [];
  const hostEsc = escapeRegExp(hostParam);
  const re = new RegExp(`\\b(?:const|let|var)\\s*\\{([\\s\\S]*?)\\}\\s*=\\s*${hostEsc}\\b`, 'g');
  let m;
  while ((m = re.exec(src)) !== null) {
    const afterIdx = m.index + m[0].length;
    const rawItems = splitTopLevelObjectEntries(m[1]);
    for (const item of rawItems) {
      const clean = item.replace(/=[\s\S]*$/, '').trim();
      if (!clean || clean.startsWith('...')) continue;
      const aliasMatch = /^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)$/.exec(clean);
      if (aliasMatch) {
        bindings.push({ key: aliasMatch[1], local: aliasMatch[2], afterIdx });
      } else if (/^[A-Za-z_$][\w$]*$/.test(clean)) {
        bindings.push({ key: clean, local: clean, afterIdx });
      }
    }
  }
  return bindings;
}

function scanComputedAccesses(src, targetExprRe) {
  let hasDynamicRead = false;
  let hasDynamicWrite = false;
  const literalReads = new Set();
  const literalWrites = new Set();

  const bracketRe = new RegExp(`${targetExprRe}\\s*\\[([^\\]]+)\\](\\s*(?:=(?!=|>)|[+\\-*/%&|^]=|\\*\\*=|<<=|>>=|>>>=|&&=|\\|\\|=|\\?\\?=|\\+\\+|--))?`, 'g');
  let m;
  while ((m = bracketRe.exec(src)) !== null) {
    const inside = m[1].trim();
    const isWrite = Boolean(m[2]);
    const lit = /^['"]([A-Za-z_$][\w$]*)['"]$/.exec(inside);
    if (lit) {
      literalReads.add(lit[1]);
      if (isWrite) literalWrites.add(lit[1]);
    } else {
      hasDynamicRead = true;
      if (isWrite) hasDynamicWrite = true;
    }
  }

  const assignRe = new RegExp(`\\bObject\\.assign\\s*\\(\\s*${targetExprRe}\\b`);
  if (assignRe.test(src)) {
    hasDynamicWrite = true;
  }

  return { hasDynamicRead, hasDynamicWrite, literalReads, literalWrites };
}

export function checkDeferredBridgeContract(repoRoot) {
  const appPath = path.join(repoRoot, 'frontend', 'js', 'app.js');
  if (!fs.existsSync(appPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/js/app.js missing' };
  }
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  const deferredFiles = fs
    .readdirSync(jsDir)
    .filter((f) => f.startsWith('deferred_') && f.endsWith('.js') && !f.endsWith('_test.js'))
    .sort();
  // Also scan helper modules that receive H.state (`S`) directly from deferred_*.js.
  const bridgeConsumerFiles = [...deferredFiles];
  if (fs.existsSync(path.join(jsDir, 'settings_modal.js'))) {
    bridgeConsumerFiles.push('settings_modal.js');
  }
  if (deferredFiles.length === 0) {
    return { ok: false, status: 'fail', detail: 'no frontend/js/deferred_*.js modules found' };
  }

  const appSrc = stripJsCommentsPreserveLines(fs.readFileSync(appPath, 'utf8'));
  const stateProps = parseDeferredHostState(appSrc);
  if (!stateProps || stateProps.size === 0) {
    return { ok: false, status: 'fail', detail: 'could not parse deferredHostState in frontend/js/app.js' };
  }
  const hostKeys = parseDeferredHostKeys(appSrc);
  if (!hostKeys || hostKeys.length === 0) {
    return { ok: false, status: 'fail', detail: 'could not parse deferredHost in frontend/js/app.js' };
  }

  const usedHostKeys = new Set();
  const unusedDestructured = [];
  const readStateProps = new Set();
  const writtenStateProps = new Set();
  let anyDynamicHostRead = false;
  let anyDynamicStateRead = false;
  let anyDynamicStateWrite = false;

  for (const file of bridgeConsumerFiles) {
    const raw = fs.readFileSync(path.join(jsDir, file), 'utf8');
    const src = stripJsCommentsPreserveLines(raw);

    const initMatch = /\bfunction\s+initDeferred\w*\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/.exec(src);
    const hostParam = initMatch ? initMatch[1] : 'H';
    const hostEsc = escapeRegExp(hostParam);

    const stateAliasMatch = new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${hostEsc}\\.state\\b`).exec(src);
    const stateVar = stateAliasMatch ? stateAliasMatch[1] : 'S';
    const stateTargetRe = `(?:\\b${escapeRegExp(stateVar)}|\\b${hostEsc}\\.state)`;

    // 1. Audit destructured bindings from H
    const bindings = parseDestructuredBindings(src, hostParam);
    for (const b of bindings) {
      const bodyAfter = src.slice(b.afterIdx);
      const refRe = new RegExp(`\\b${escapeRegExp(b.local)}\\b`);
      if (refRe.test(bodyAfter)) {
        usedHostKeys.add(b.key);
      } else {
        unusedDestructured.push(`${file}:${b.local}`);
      }
    }

    // 2. Audit direct & computed H.<prop> reads
    const directHostRe = new RegExp(`\\b${hostEsc}\\.([A-Za-z_$][\\w$]*)\\b`, 'g');
    let hm;
    while ((hm = directHostRe.exec(src)) !== null) {
      usedHostKeys.add(hm[1]);
    }
    const hostComputed = scanComputedAccesses(src, `\\b${hostEsc}`);
    if (hostComputed.hasDynamicRead) anyDynamicHostRead = true;
    for (const k of hostComputed.literalReads) usedHostKeys.add(k);

    // 3. Audit deferredHostState reads & writes
    const stateComputed = scanComputedAccesses(src, stateTargetRe);
    if (stateComputed.hasDynamicRead) anyDynamicStateRead = true;
    if (stateComputed.hasDynamicWrite) anyDynamicStateWrite = true;
    for (const k of stateComputed.literalReads) readStateProps.add(k);
    for (const k of stateComputed.literalWrites) {
      readStateProps.add(k);
      writtenStateProps.add(k);
    }

    for (const prop of stateProps.keys()) {
      const propEsc = escapeRegExp(prop);
      const readRe = new RegExp(`${stateTargetRe}\\.${propEsc}\\b`);
      if (readRe.test(src)) {
        readStateProps.add(prop);
      }
      const writeRe = new RegExp(
        `${stateTargetRe}\\.${propEsc}\\s*(?:=(?!=|>)|[+\\-*/%&|^]=|\\*\\*=|<<=|>>=|>>>=|&&=|\\|\\|=|\\?\\?=|\\+\\+|--)|(?:\\+\\+|--)\\s*${stateTargetRe}\\.${propEsc}\\b`
      );
      if (writeRe.test(src)) {
        readStateProps.add(prop);
        writtenStateProps.add(prop);
      }
    }
  }

  const exportedHostKeys = hostKeys.filter((k) => !DEFERRED_HOST_META_KEYS.has(k));
  const unusedHostExports = anyDynamicHostRead
    ? []
    : exportedHostKeys.filter((k) => !usedHostKeys.has(k));

  const unusedStateProps = anyDynamicStateRead
    ? []
    : Array.from(stateProps.keys()).filter((k) => !readStateProps.has(k));

  const writeUnusedSetters = anyDynamicStateWrite
    ? []
    : Array.from(stateProps.entries())
        .filter(([k, info]) => info.hasSetter && !writtenStateProps.has(k))
        .map(([k]) => k);

  const issues = [];
  if (unusedHostExports.length > 0) {
    issues.push(`unused deferredHost exports (${unusedHostExports.length}): ${unusedHostExports.join(', ')}`);
  }
  if (unusedDestructured.length > 0) {
    issues.push(`unused destructured bindings (${unusedDestructured.length}): ${unusedDestructured.join(', ')}`);
  }
  if (unusedStateProps.length > 0) {
    issues.push(`unused deferredHostState props (${unusedStateProps.length}): ${unusedStateProps.join(', ')}`);
  }
  if (writeUnusedSetters.length > 0) {
    issues.push(`write-unused deferredHostState setters (${writeUnusedSetters.length}): ${writeUnusedSetters.join(', ')}`);
  }

  const setterCount = Array.from(stateProps.values()).filter((v) => v.hasSetter).length;
  return {
    ok: issues.length === 0,
    status: issues.length === 0 ? 'pass' : 'fail',
    detail:
      issues.length === 0
        ? `${exportedHostKeys.length} deferredHost export(s), ${stateProps.size} state prop(s) (${setterCount} writable) verified across ${deferredFiles.length} deferred module(s)`
        : issues.join('; '),
  };
}

export function run(repoRoot) {
  return {
    'frontend.deferred_bridge_contract': checkDeferredBridgeContract(repoRoot),
  };
}
