import fs from 'node:fs';
import path from 'node:path';
import { escapeRegExp, walkFiles } from './_lib.mjs';

function checkRustWorkspace(repoRoot) {
  const cargoPath = path.join(repoRoot, 'Cargo.toml');
  if (!fs.existsSync(cargoPath)) {
    return { ok: false, status: 'pending', detail: 'Cargo.toml not created yet (#01)' };
  }
  const txt = fs.readFileSync(cargoPath, 'utf8');
  const needed = ['syki-core', 'syki-win', 'syki-gui', 'syki-cli'];
  const missing = needed.filter((c) => !txt.includes(c));
  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? 'pass' : 'fail',
    detail: missing.length === 0 ? 'Cargo workspace defines all 4 crates' : `missing crates: ${missing.join(', ')}`,
  };
}

function checkRustStaticPattern(repoRoot, pattern, label, excludePrefixes = []) {
  const cratesDir = path.join(repoRoot, 'crates');
  if (!fs.existsSync(cratesDir)) {
    return { ok: false, status: 'pending', detail: `crates/ not created yet (#01) for ${label}` };
  }
  const rsFiles = walkFiles(cratesDir, (n) => n.endsWith('.rs') || n === 'Cargo.toml').filter((p) => {
    const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
    return !excludePrefixes.some((prefix) => rel.startsWith(prefix));
  });
  const hits = [];
  for (const p of rsFiles) {
    const txt = fs.readFileSync(p, 'utf8');
    if (pattern.test(txt)) hits.push(path.relative(repoRoot, p));
  }
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail: hits.length === 0 ? `0 ${label} occurrences across ${rsFiles.length} Rust file(s)` : `${label} found in: ${hits.join(', ')}`,
  };
}

function extractNextestFilterStrings(tomlText) {
  const filters = [];
  let i = 0;
  const len = tomlText.length;

  while (i < len) {
    const ch = tomlText[i];
    if (ch === '#') {
      while (i < len && tomlText[i] !== '\n') i++;
      continue;
    }
    if (
      tomlText.startsWith('filter', i) &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(tomlText[i - 1]))
    ) {
      let j = i + 6;
      while (j < len && (tomlText[j] === ' ' || tomlText[j] === '\t')) j++;
      if (tomlText[j] === '=') {
        j++;
        while (j < len && (tomlText[j] === ' ' || tomlText[j] === '\t')) j++;
        if (tomlText.startsWith("'''", j)) {
          const end = tomlText.indexOf("'''", j + 3);
          if (end !== -1) {
            filters.push(tomlText.slice(j + 3, end));
            i = end + 3;
            continue;
          }
        } else if (tomlText.startsWith('"""', j)) {
          const end = tomlText.indexOf('"""', j + 3);
          if (end !== -1) {
            filters.push(tomlText.slice(j + 3, end));
            i = end + 3;
            continue;
          }
        } else if (tomlText[j] === "'") {
          const end = tomlText.indexOf("'", j + 1);
          if (end !== -1) {
            filters.push(tomlText.slice(j + 1, end));
            i = end + 1;
            continue;
          }
        } else if (tomlText[j] === '"') {
          let k = j + 1;
          while (k < len && tomlText[k] !== '"') {
            if (tomlText[k] === '\\') k++;
            k++;
          }
          if (k < len) {
            filters.push(tomlText.slice(j + 1, k));
            i = k + 1;
            continue;
          }
        }
      }
    }
    i++;
  }
  return filters;
}

function parseExactTestFilters(tomlText) {
  const entries = [];
  const filterStrings = extractNextestFilterStrings(tomlText);

  for (const expr of filterStrings) {
    const pkgRe = /\bpackage\(\s*([A-Za-z0-9_-]+)\s*\)\s*&/g;
    let match;
    while ((match = pkgRe.exec(expr)) !== null) {
      const crateName = match[1];
      let j = match.index + match[0].length;
      while (j < expr.length && /\s/.test(expr[j])) j++;

      let blockText = '';
      if (expr[j] === '(') {
        let depth = 0;
        const start = j;
        while (j < expr.length) {
          if (expr[j] === '(') depth++;
          else if (expr[j] === ')') {
            depth--;
            if (depth === 0) {
              j++;
              break;
            }
          }
          j++;
        }
        blockText = expr.slice(start, j);
      } else {
        const single = expr.slice(j).match(/^test\(\s*=([^)]+)\)/);
        if (single) {
          blockText = single[0];
        }
      }

      const testRe = /\btest\(\s*=([A-Za-z0-9_:]+)\s*\)/g;
      let tMatch;
      while ((tMatch = testRe.exec(blockText)) !== null) {
        entries.push({ crateName, testPath: tMatch[1] });
      }
    }
  }
  return entries;
}

function stripRustCommentsAndStrings(src) {
  const out = [];
  let i = 0;
  const len = src.length;

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < len && src[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    // Nested block comment
    if (ch === '/' && next === '*') {
      let depth = 1;
      out.push(' ', ' ');
      i += 2;
      while (i < len && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth++;
          out.push(' ', ' ');
          i += 2;
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth--;
          out.push(' ', ' ');
          i += 2;
        } else {
          out.push(src[i] === '\n' ? '\n' : ' ');
          i++;
        }
      }
      continue;
    }

    // Raw string literals: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      ch === 'r' &&
      (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]) || (i >= 1 && (src[i - 1] === 'b' || src[i - 1] === 'c') && (i === 1 || !/[A-Za-z0-9_]/.test(src[i - 2]))))
    ) {
      let hashes = 0;
      let j = i + 1;
      while (j < len && src[j] === '#') {
        hashes++;
        j++;
      }
      if (j < len && src[j] === '"') {
        while (i <= j) {
          out.push(' ');
          i++;
        }
        const closeToken = '"' + '#'.repeat(hashes);
        while (i < len) {
          if (src.startsWith(closeToken, i)) {
            for (let k = 0; k < closeToken.length; k++) out.push(' ');
            i += closeToken.length;
            break;
          }
          out.push(src[i] === '\n' ? '\n' : ' ');
          i++;
        }
        continue;
      }
    }

    // Normal string literal
    if (ch === '"') {
      out.push(' ');
      i++;
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) {
          out.push(' ', src[i + 1] === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          out.push(' ');
          i++;
          break;
        }
        out.push(src[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    // Char literal vs lifetime
    if (ch === "'") {
      if (next === '\\') {
        out.push(' ', ' ');
        i += 2;
        while (i < len && src[i] !== "'" && src[i] !== '\n') {
          out.push(' ');
          i++;
        }
        if (i < len && src[i] === "'") {
          out.push(' ');
          i++;
        }
        continue;
      }
      if (i + 2 < len && next !== '\n' && src[i + 2] === "'") {
        out.push(' ', ' ', ' ');
        i += 3;
        continue;
      }
    }

    out.push(ch);
    i++;
  }
  return out.join('');
}

function extractInlineModBodies(strippedSrc, modName) {
  const bodies = [];
  const modRe = new RegExp(`\\bmod\\s+${escapeRegExp(modName)}\\s*\\{`, 'g');
  let depth = 0;
  let i = 0;
  const len = strippedSrc.length;

  while (i < len) {
    const ch = strippedSrc[i];
    if (depth === 0 && ch === 'm') {
      modRe.lastIndex = i;
      const m = modRe.exec(strippedSrc);
      if (m && m.index === i) {
        const openBraceIdx = i + m[0].length - 1;
        let innerDepth = 1;
        let j = openBraceIdx + 1;
        while (j < len && innerDepth > 0) {
          if (strippedSrc[j] === '{') innerDepth++;
          else if (strippedSrc[j] === '}') innerDepth--;
          j++;
        }
        if (innerDepth === 0) {
          bodies.push(strippedSrc.slice(openBraceIdx + 1, j - 1));
          i = j;
          continue;
        }
      }
    }
    if (ch === '{') depth++;
    else if (ch === '}' && depth > 0) depth--;
    i++;
  }
  return bodies;
}

function hasTopLevelFn(strippedSrc, fnName) {
  const fnRe = new RegExp(`\\bfn\\s+${escapeRegExp(fnName)}\\s*(?:<|\\()`, 'g');
  let depth = 0;
  for (let i = 0; i < strippedSrc.length; i++) {
    const ch = strippedSrc[i];
    if (depth === 0 && ch === 'f') {
      fnRe.lastIndex = i;
      const m = fnRe.exec(strippedSrc);
      if (m && m.index === i) return true;
    }
    if (ch === '{') depth++;
    else if (ch === '}' && depth > 0) depth--;
  }
  return false;
}

export function checkNextestFilterContract(repoRoot) {
  const nextestPath = path.join(repoRoot, '.config', 'nextest.toml');
  if (!fs.existsSync(nextestPath)) {
    return { ok: false, status: 'fail', detail: '.config/nextest.toml not found' };
  }
  const cratesDir = path.join(repoRoot, 'crates');
  if (!fs.existsSync(cratesDir)) {
    return { ok: false, status: 'pending', detail: 'crates/ not created yet (#01)' };
  }

  const tomlText = fs.readFileSync(nextestPath, 'utf8');
  const entries = parseExactTestFilters(tomlText);
  const fileCache = new Map();

  function readStripped(filePath) {
    if (fileCache.has(filePath)) return fileCache.get(filePath);
    if (!fs.existsSync(filePath)) {
      fileCache.set(filePath, null);
      return null;
    }
    const stripped = stripRustCommentsAndStrings(fs.readFileSync(filePath, 'utf8'));
    fileCache.set(filePath, stripped);
    return stripped;
  }

  function resolveInModule(dirPath, strippedSrc, modSegments, fnName) {
    if (modSegments.length === 0) {
      return strippedSrc !== null && hasTopLevelFn(strippedSrc, fnName);
    }
    const [seg, ...rest] = modSegments;

    if (strippedSrc !== null) {
      const inlineBodies = extractInlineModBodies(strippedSrc, seg);
      for (const body of inlineBodies) {
        if (resolveInModule(null, body, rest, fnName)) return true;
      }
    }

    if (dirPath !== null) {
      const fileCandidate = path.join(dirPath, `${seg}.rs`);
      const fileSrc = readStripped(fileCandidate);
      if (fileSrc !== null && resolveInModule(path.join(dirPath, seg), fileSrc, rest, fnName)) {
        return true;
      }

      const modCandidate = path.join(dirPath, seg, 'mod.rs');
      const modSrc = readStripped(modCandidate);
      if (modSrc !== null && resolveInModule(path.join(dirPath, seg), modSrc, rest, fnName)) {
        return true;
      }
    }

    return false;
  }

  const missing = [];
  for (const { crateName, testPath } of entries) {
    const srcDir = path.join(cratesDir, crateName, 'src');
    const segments = testPath.split('::');
    const fnName = segments[segments.length - 1];
    const modSegments = segments.slice(0, -1);

    let found = false;
    if (fs.existsSync(srcDir)) {
      const libSrc = readStripped(path.join(srcDir, 'lib.rs'));
      const mainSrc = readStripped(path.join(srcDir, 'main.rs'));
      if (resolveInModule(srcDir, libSrc, modSegments, fnName)) {
        found = true;
      } else if (mainSrc !== null && resolveInModule(srcDir, mainSrc, modSegments, fnName)) {
        found = true;
      }
    }

    if (!found) {
      missing.push(`${crateName}::${testPath}`);
    }
  }

  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? 'pass' : 'fail',
    detail:
      missing.length === 0
        ? `all ${entries.length} exact nextest filter(s) match Rust test definitions`
        : `${missing.length} unmatched nextest filter(s): ${missing.join(', ')}`,
  };
}

// Explicit allowlist for pub fn items in internal library crates that intentionally have
// no non-test callers (cross-crate test hooks, integration-test entry points, FFI/trait
// entry points, or pre-existing helpers outside current pruning scope).
// Format: '<repo-relative-path>::<fn_name>'. Cite the caller/reason for every entry.
export const RUST_DEAD_PUB_ALLOWLIST = new Set([
  // Cross-crate test hooks called by crates/syki-win/src/rpc_dispatch/tests.rs
  'crates/syki-core/src/search.rs::is_dir_cached_in_search_cache',
  'crates/syki-core/src/search.rs::has_active_search_worker_pool',
  'crates/syki-core/src/semindex.rs::semantic_freshness_scan_count',
  'crates/syki-core/src/storage/atomic.rs::reset_sync_all_count',
  'crates/syki-core/src/storage/atomic.rs::sync_all_count',
  // Cross-crate test helper called by crates/syki-win/src/webview_host.rs #[cfg(test)]
  'crates/syki-core/src/storage/session.rs::save_delta_raw_with_durability',
  // Integration-test entry points called by crates/syki-win/tests/*_e2e.rs
  'crates/syki-win/src/decision.rs::standard_syki_choices',
  'crates/syki-win/src/quick_capture.rs::submit_quick_capture_with_snapshots',
  // Pre-existing constraint_verify helpers (unit-tested in constraint_verify.rs)
  'crates/syki-core/src/constraint_verify.rs::is_constraint_failed',
  'crates/syki-core/src/constraint_verify.rs::count_chars_no_ws',
  'crates/syki-core/src/constraint_verify.rs::check_degeneration_with_base',
]);

const DEAD_PUB_TARGET_PREFIXES = [
  'crates/syki-core/src/',
  'crates/syki-win/src/',
];

function stripCfgTestItems(strippedSrc) {
  const out = strippedSrc.split('');
  const len = strippedSrc.length;
  const cfgRe = /#\[\s*cfg\s*\(\s*(?:test|all\s*\([^)]*\btest\b[^)]*\))\s*\)\s*\]/g;
  const itemKeywordRe = /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:const|async|unsafe|extern|fn|mod|impl|struct|enum|trait|type|static|use|macro_rules)\b/;

  let m;
  while ((m = cfgRe.exec(strippedSrc)) !== null) {
    let i = m.index + m[0].length;
    while (i < len) {
      while (i < len && /\s/.test(strippedSrc[i])) i++;
      if (strippedSrc[i] === '#' && strippedSrc[i + 1] === '[') {
        let adepth = 0;
        while (i < len) {
          if (strippedSrc[i] === '[') {
            adepth++;
            i++;
          } else if (strippedSrc[i] === ']') {
            adepth--;
            i++;
            if (adepth === 0) break;
          } else {
            i++;
          }
        }
        continue;
      }
      break;
    }

    const isItemDecl = itemKeywordRe.test(strippedSrc.slice(i, i + 64));
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let startedBrace = false;
    while (i < len) {
      const ch = strippedSrc[i];
      if (ch === '{') {
        braceDepth++;
        startedBrace = true;
      } else if (ch === '}') {
        if (braceDepth > 0) braceDepth--;
        if (startedBrace && braceDepth === 0) {
          i++;
          break;
        }
      } else if (ch === '(') {
        parenDepth++;
      } else if (ch === ')' && parenDepth > 0) {
        parenDepth--;
      } else if (ch === '[') {
        bracketDepth++;
      } else if (ch === ']' && bracketDepth > 0) {
        bracketDepth--;
      } else if (ch === ';' && !startedBrace && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        i++;
        break;
      } else if (!isItemDecl && ch === ',' && !startedBrace && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        i++;
        break;
      }
      i++;
    }

    for (let k = m.index; k < i; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
    cfgRe.lastIndex = i;
  }

  return out.join('');
}

function findFnItemEnd(prodSrc, startIdx) {
  const len = prodSrc.length;
  let i = startIdx;
  let braceDepth = 0;
  let startedBrace = false;
  while (i < len) {
    const ch = prodSrc[i];
    if (ch === '{') {
      braceDepth++;
      startedBrace = true;
    } else if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
      if (startedBrace && braceDepth === 0) return i + 1;
    } else if (ch === ';' && !startedBrace && braceDepth === 0) {
      return i + 1;
    }
    i++;
  }
  return len;
}

function findNonTestPubFns(prodSrc) {
  const results = [];
  const stack = [];
  const len = prodSrc.length;
  let i = 0;
  let line = 1;
  let stmtStart = 0;

  while (i < len) {
    const ch = prodSrc[i];
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (ch === '{') {
      const header = prodSrc.slice(stmtStart, i).trim();
      const beforeWhere = header.split(/\bwhere\b/)[0];
      let kind = 'other';
      if (/\bimpl\b/.test(beforeWhere) && /\bfor\b/.test(beforeWhere) && !/\bfn\b/.test(beforeWhere)) {
        kind = 'impl_trait';
      } else if (/\bimpl\b/.test(beforeWhere) && !/\bfn\b/.test(beforeWhere)) {
        kind = 'impl';
      } else if (/\btrait\b/.test(beforeWhere) && !/\bfn\b/.test(beforeWhere)) {
        kind = 'trait';
      } else if (/\bmod\b/.test(beforeWhere) && !/\bfn\b/.test(beforeWhere)) {
        kind = 'mod';
      } else if (/\bfn\b/.test(beforeWhere)) {
        kind = 'fn';
      }
      stack.push(kind);
      stmtStart = i + 1;
      i++;
      continue;
    }
    if (ch === '}') {
      stack.pop();
      stmtStart = i + 1;
      i++;
      continue;
    }
    if (ch === ';') {
      stmtStart = i + 1;
      i++;
      continue;
    }

    const inAllowedScope = stack.every((k) => k === 'mod' || k === 'impl');
    if (inAllowedScope && ch === 'p' && (i === 0 || !/[A-Za-z0-9_]/.test(prodSrc[i - 1]))) {
      const sub = prodSrc.slice(i, i + 160);
      const m = sub.match(/^pub\s+(?:(?:const|async|unsafe)\s+)*(extern\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<|\()/);
      if (m) {
        const isExtern = Boolean(m[1]);
        const name = m[2];
        if (!isExtern) {
          results.push({
            name,
            line,
            defStart: i,
            defEnd: findFnItemEnd(prodSrc, i),
          });
        }
        const matched = m[0];
        for (let k = 0; k < matched.length; k++) {
          if (matched[k] === '\n') line++;
        }
        i += matched.length;
        continue;
      }
    }
    i++;
  }

  return results;
}

export function checkRustDeadPubFunctions(repoRoot, allowlist = RUST_DEAD_PUB_ALLOWLIST) {
  const cratesDir = path.join(repoRoot, 'crates');
  if (!fs.existsSync(cratesDir)) {
    return { ok: false, status: 'pending', detail: 'crates/ not created yet (#01)' };
  }

  const allRsFiles = walkFiles(cratesDir, (n) => n.endsWith('.rs')).sort();
  const prodByFile = new Map();
  const identCounts = new Map();
  const identRe = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;

  for (const absPath of allRsFiles) {
    const rel = path.relative(repoRoot, absPath).replace(/\\/g, '/');
    if (/\/tests\//.test(rel) || /\/tests\.rs$/.test(rel) || /_tests\.rs$/.test(rel)) {
      continue;
    }
    const raw = fs.readFileSync(absPath, 'utf8');
    const prod = stripCfgTestItems(stripRustCommentsAndStrings(raw));
    prodByFile.set(rel, prod);

    let m;
    while ((m = identRe.exec(prod)) !== null) {
      const ident = m[0];
      identCounts.set(ident, (identCounts.get(ident) || 0) + 1);
    }
  }

  const dead = [];
  let checked = 0;
  let scannedFiles = 0;

  for (const [rel, prod] of prodByFile.entries()) {
    if (!DEAD_PUB_TARGET_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
    if (rel.endsWith('/main.rs')) continue;
    scannedFiles++;

    const fns = findNonTestPubFns(prod);
    for (const { name, line, defStart, defEnd } of fns) {
      checked++;
      if (allowlist.has(`${rel}::${name}`)) continue;

      const selfSlice = prod.slice(defStart, defEnd);
      const selfRe = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'g');
      let selfCount = 0;
      while (selfRe.exec(selfSlice) !== null) selfCount++;

      const externalRefs = (identCounts.get(name) || 0) - selfCount;
      if (externalRefs <= 0) {
        dead.push(`${rel}:${line} (${name})`);
      }
    }
  }

  return {
    ok: dead.length === 0,
    status: dead.length === 0 ? 'pass' : 'fail',
    detail:
      dead.length === 0
        ? `0 dead pub fn items across ${checked} pub fn(s) in ${scannedFiles} library Rust file(s)`
        : `${dead.length} dead pub fn item(s) with zero non-test callers: ${dead.slice(0, 12).join(', ')}`,
  };
}

export function run(repoRoot) {
  return {
    'rust.workspace_present': checkRustWorkspace(repoRoot),
    'rust.zero_powershell_static': checkRustStaticPattern(repoRoot, /powershell(?:\.exe)?/i, 'powershell'),
    'rust.zero_macos_static': checkRustStaticPattern(repoRoot, /target_os\s*=\s*"macos"|\b(?:objc|cocoa|core_foundation)\b/i, 'macOS/objc', ['crates/syki-mac/']),
    'rust.nextest_filter_contract': checkNextestFilterContract(repoRoot),
    'rust.dead_pub_functions': checkRustDeadPubFunctions(repoRoot),
  };
}
