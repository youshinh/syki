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

// Dynamically constructed translation keys verified in runtime callers.
// Keep this allowlist minimal and cite the caller for every entry.

export function run(repoRoot) {
  return {
    'rust.workspace_present': checkRustWorkspace(repoRoot),
    'rust.zero_powershell_static': checkRustStaticPattern(repoRoot, /powershell(?:\.exe)?/i, 'powershell'),
    'rust.zero_macos_static': checkRustStaticPattern(repoRoot, /target_os\s*=\s*"macos"|\b(?:objc|cocoa|core_foundation)\b/i, 'macOS/objc', ['crates/syki-mac/']),
    'rust.nextest_filter_contract': checkNextestFilterContract(repoRoot),
  };
}
