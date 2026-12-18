// Static security lint checks for GitHub Actions workflow files (.github/workflows/*.{yml,yaml}).
// Zero-dependency ESM module used by evals/checks/static_contract.mjs and tests/workflow_hardening_test.mjs.
import fs from 'node:fs';
import path from 'node:path';

const INPUT_INTERPOLATION_RE = /\$\{\{\s*(?:github\.event\.inputs|inputs)\b[^}]*\}\}/;
const FULL_SHA_PIN_RE = /^[^@\s]+@[0-9a-f]{40}$/i;
const UPLOAD_ARTIFACT_USES_RE = /^actions\/upload-artifact(?:@|$)/i;
const RUN_ATTEMPT_EXPR_RE = /\$\{\{[^}]*\bgithub\.run_attempt\b[^}]*\}\}/;
const NATIVE_COMMAND_NAMES = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'git',
  'gh',
  'cargo',
  'rustc',
  'rustup',
  'powershell',
  'pwsh',
  'python',
  'python3',
  'pip',
  'pip3',
  'dotnet',
  'docker',
  'curl',
  'tar',
  'cmake',
  'msbuild',
  'bash',
  'sh',
  'cmd',
  'make',
  'go',
  'ruby',
  'perl',
  'java',
  'javac',
  'mvn',
  'gradle',
  'kubectl',
  'helm',
  'terraform',
  'az',
  'aws',
  'gcloud',
]);
const PS_NATIVE_ERROR_PREF_RE =
  /^\s*(?:\$(?:script:|global:|local:)?PSNativeCommandUseErrorActionPreference)\s*=\s*(\$true|\$false)\b/i;
const LASTEXITCODE_RE = /\$(?:global:|script:|local:)?LASTEXITCODE\b/i;
const LOCKABLE_CARGO_SUBCOMMANDS = new Set([
  'build',
  'test',
  'clippy',
  'check',
  'run',
  'bench',
  'doc',
  'fetch',
  'metadata',
]);
const CARGO_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '--config',
  '--color',
  '--manifest-path',
  '--target-dir',
  '-Z',
]);
const SHELL_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_COMMAND_PREFIXES = new Set(['&', 'env', 'command', 'time']);

function leadingSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') count++;
  return count;
}

function stripYamlComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function unquoteYamlScalar(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function listWorkflowFiles(repoRoot) {
  const wfDir = path.join(repoRoot, '.github', 'workflows');
  if (!fs.existsSync(wfDir)) return [];
  return fs
    .readdirSync(wfDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort()
    .map((name) => ({
      name: `.github/workflows/${name}`,
      content: fs.readFileSync(path.join(wfDir, name), 'utf8'),
    }));
}

export function findInputInterpolationsInRun(content) {
  const lines = content.split(/\r?\n/);
  const violations = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const match = /^(\s*)(?:-\s+)?run\s*:\s*(.*)$/.exec(line);
    if (!match) continue;

    const keyIndent = match[1].length + (line.slice(match[1].length).startsWith('-') ? 2 : 0);
    const rest = stripYamlComment(match[2]);

    if (/^[|>][+-]?\d*$/.test(rest)) {
      let blockIndent = null;
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (!nextLine.trim()) continue;
        const indent = leadingSpaces(nextLine);
        if (blockIndent === null) {
          if (indent <= keyIndent) break;
          blockIndent = indent;
        } else if (indent < blockIndent) {
          break;
        }
        const hit = INPUT_INTERPOLATION_RE.exec(nextLine);
        if (hit) {
          violations.push({ line: j + 1, expression: hit[0] });
        }
        i = j;
      }
    } else {
      const hit = INPUT_INTERPOLATION_RE.exec(rest);
      if (hit) {
        violations.push({ line: i + 1, expression: hit[0] });
      }
    }
  }

  return violations;
}

export function validateTopLevelPermissions(content) {
  const lines = content.split(/\r?\n/);
  let foundPermissions = false;
  let hasContentsRead = false;
  const problems = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (leadingSpaces(line) !== 0) continue;

    const match = /^permissions\s*:\s*(.*)$/.exec(line);
    if (!match) continue;

    foundPermissions = true;
    const inlineValue = unquoteYamlScalar(stripYamlComment(match[1]));
    if (inlineValue) {
      if (inlineValue === 'read-all') {
        hasContentsRead = true;
      } else if (inlineValue === 'write-all') {
        problems.push(`line ${i + 1}: top-level permissions must not be 'write-all'`);
      } else if (inlineValue === '{}') {
        problems.push(`line ${i + 1}: top-level permissions must explicitly include 'contents: read'`);
      } else {
        problems.push(`line ${i + 1}: unsupported top-level permissions value '${inlineValue}'`);
      }
      continue;
    }

    for (let j = i + 1; j < lines.length; j++) {
      const sub = lines[j];
      if (!sub.trim() || sub.trim().startsWith('#')) continue;
      if (leadingSpaces(sub) === 0) break;

      const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(sub);
      if (!kv) continue;
      const scope = kv[1];
      const level = unquoteYamlScalar(stripYamlComment(kv[2]));
      if (scope === 'contents' && level === 'read') {
        hasContentsRead = true;
      }
      if (level === 'write') {
        problems.push(`line ${j + 1}: top-level permission '${scope}: write' is disallowed`);
      }
    }
  }

  if (!foundPermissions) {
    problems.push("missing top-level 'permissions: contents: read'");
  } else if (!hasContentsRead) {
    problems.push("top-level permissions must set 'contents: read'");
  }

  return problems;
}

export function findUnpinnedUses(content) {
  const lines = content.split(/\r?\n/);
  const violations = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const match = /^\s*(?:-\s+)?uses\s*:\s*(.+)$/.exec(line);
    if (!match) continue;

    const ref = unquoteYamlScalar(stripYamlComment(match[1]));
    if (!ref) continue;
    // Allow local actions (./...) and digest-pinned docker images (docker://...@sha256:...)
    if (ref.startsWith('./')) continue;
    if (ref.startsWith('docker://')) {
      if (!/@sha256:[0-9a-f]{64}$/i.test(ref)) {
        violations.push({ line: i + 1, ref });
      }
      continue;
    }
    if (!FULL_SHA_PIN_RE.test(ref)) {
      violations.push({ line: i + 1, ref });
    }
  }

  return violations;
}

function splitShellSegments(command) {
  const cleaned = stripYamlComment(command);
  const segments = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '\\' && !inSingle && i + 1 < cleaned.length) {
      current += ch + cleaned[i + 1];
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const next = cleaned[i + 1];
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (current.trim()) segments.push(current.trim());
        current = '';
        i++;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeShellSegment(segment) {
  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '\\' && !inSingle && i + 1 < segment.length) {
      current += segment[i + 1];
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (current) tokens.push(current);
  return tokens;
}

function inspectCargoSegment(segment) {
  const tokens = tokenizeShellSegment(segment);
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (SHELL_COMMAND_PREFIXES.has(tok) || SHELL_ENV_ASSIGN_RE.test(tok)) {
      idx++;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return null;

  const cmd = tokens[idx].toLowerCase();
  if (cmd !== 'cargo' && cmd !== 'cargo.exe') return null;

  let subcommand = null;
  let hasLockFlag = false;
  let skipNextValue = false;

  for (let i = idx + 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '--') break;
    if (tok === '--locked' || tok === '--frozen') {
      hasLockFlag = true;
      continue;
    }
    if (!subcommand) {
      if (skipNextValue) {
        skipNextValue = false;
        continue;
      }
      if (tok.startsWith('+')) continue;
      if (tok.startsWith('-')) {
        if (CARGO_GLOBAL_VALUE_FLAGS.has(tok)) {
          skipNextValue = true;
        }
        continue;
      }
      subcommand = tok;
    }
  }

  if (subcommand && LOCKABLE_CARGO_SUBCOMMANDS.has(subcommand) && !hasLockFlag) {
    return { subcommand, command: segment };
  }
  return null;
}

function collectRunCommands(content) {
  const lines = content.split(/\r?\n/);
  const commands = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const match = /^(\s*)(?:-\s+)?run\s*:\s*(.*)$/.exec(line);
    if (!match) continue;

    const keyIndent = match[1].length + (line.slice(match[1].length).startsWith('-') ? 2 : 0);
    const rest = stripYamlComment(match[2]);

    if (/^[|>][+-]?\d*$/.test(rest)) {
      const isFolded = rest.startsWith('>');
      const blockLines = [];
      let blockIndent = null;
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (!nextLine.trim()) {
          blockLines.push({ line: j + 1, text: '' });
          continue;
        }
        const indent = leadingSpaces(nextLine);
        if (blockIndent === null) {
          if (indent <= keyIndent) break;
          blockIndent = indent;
        } else if (indent < blockIndent) {
          break;
        }
        blockLines.push({ line: j + 1, text: nextLine.slice(blockIndent) });
        i = j;
      }

      if (isFolded) {
        let startLine = null;
        let parts = [];
        for (const entry of blockLines) {
          const t = entry.text.trim();
          if (!t) {
            if (parts.length > 0) {
              commands.push({ line: startLine, text: parts.join(' ') });
              startLine = null;
              parts = [];
            }
            continue;
          }
          if (startLine === null) startLine = entry.line;
          parts.push(t);
        }
        if (parts.length > 0) {
          commands.push({ line: startLine, text: parts.join(' ') });
        }
      } else {
        let startLine = null;
        let parts = [];
        for (const entry of blockLines) {
          const t = entry.text.trim();
          if (!t || (parts.length === 0 && t.startsWith('#'))) continue;
          if (startLine === null) startLine = entry.line;
          const contMatch = /^(.*?)(?:\\|`)\s*$/.exec(t);
          if (contMatch) {
            parts.push(contMatch[1].trim());
          } else {
            parts.push(t);
            commands.push({ line: startLine, text: parts.join(' ') });
            startLine = null;
            parts = [];
          }
        }
        if (parts.length > 0) {
          commands.push({ line: startLine, text: parts.join(' ') });
        }
      }
    } else if (rest) {
      commands.push({ line: i + 1, text: unquoteYamlScalar(rest) });
    }
  }

  return commands;
}

export function findUnlockedCargoCommands(content) {
  const violations = [];
  for (const { line, text } of collectRunCommands(content)) {
    for (const segment of splitShellSegments(text)) {
      const hit = inspectCargoSegment(segment);
      if (hit) {
        violations.push({ line, subcommand: hit.subcommand, command: hit.command });
      }
    }
  }
  return violations;
}

export function checkWorkflowNoInputInjection(workflows) {
  if (workflows.length === 0) {
    return { ok: false, status: 'fail', detail: 'no workflow files found under .github/workflows' };
  }
  const hits = [];
  for (const wf of workflows) {
    for (const v of findInputInterpolationsInRun(wf.content)) {
      hits.push(`${wf.name}:L${v.line} (${v.expression})`);
    }
  }
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail:
      hits.length === 0
        ? `0 dispatch input interpolations in run: blocks across ${workflows.length} workflow(s)`
        : `input interpolation in run: ${hits.join(', ')}`,
  };
}

export function checkWorkflowTopLevelReadOnly(workflows) {
  if (workflows.length === 0) {
    return { ok: false, status: 'fail', detail: 'no workflow files found under .github/workflows' };
  }
  const hits = [];
  for (const wf of workflows) {
    for (const prob of validateTopLevelPermissions(wf.content)) {
      hits.push(`${wf.name}: ${prob}`);
    }
  }
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail:
      hits.length === 0
        ? `all ${workflows.length} workflow(s) enforce top-level contents: read`
        : hits.join('; '),
  };
}

export function checkWorkflowShaPinnedActions(workflows) {
  if (workflows.length === 0) {
    return { ok: false, status: 'fail', detail: 'no workflow files found under .github/workflows' };
  }
  const hits = [];
  for (const wf of workflows) {
    for (const v of findUnpinnedUses(wf.content)) {
      hits.push(`${wf.name}:L${v.line} (${v.ref})`);
    }
  }
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail:
      hits.length === 0
        ? `all remote uses: actions pinned to 40-char SHAs across ${workflows.length} workflow(s)`
        : `unpinned action uses: ${hits.join(', ')}`,
  };
}

function stripPwshComment(text) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble && ch === '`') {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i).trim();
    }
  }
  return text.trim();
}

function hasUnquotedPipe(text) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble && ch === '`') {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '|' && !inSingle && !inDouble) {
      if (text[i + 1] === '|') {
        i++;
        continue;
      }
      return true;
    }
  }
  return false;
}

function braceDelta(text) {
  let inSingle = false;
  let inDouble = false;
  let delta = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble && ch === '`') {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '{') delta++;
      else if (ch === '}') delta--;
    }
  }
  return delta;
}

function extractPwshSteps(content) {
  const lines = content.split(/\r?\n/);
  const steps = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const itemMatch = /^(\s*)-\s+(.*)$/.exec(line);
    if (!itemMatch) continue;

    const itemIndent = itemMatch[1].length;
    const firstKeyStart = line.indexOf(itemMatch[2], itemIndent + 1);
    const propIndent = firstKeyStart >= 0 ? firstKeyStart : itemIndent + 2;

    const step = { name: '', shell: '', runLines: [] };
    let cursor = i;

    const parseKeyValue = (key, rawVal, lineIdx) => {
      if (key === 'name') {
        step.name = unquoteYamlScalar(stripYamlComment(rawVal));
        return lineIdx;
      }
      if (key === 'shell') {
        step.shell = unquoteYamlScalar(stripYamlComment(rawVal)).toLowerCase();
        return lineIdx;
      }
      if (key === 'run') {
        const rest = stripYamlComment(rawVal);
        if (/^[|>][+-]?\d*$/.test(rest)) {
          let blockIndent = null;
          let lastIdx = lineIdx;
          for (let j = lineIdx + 1; j < lines.length; j++) {
            const nextLine = lines[j];
            if (!nextLine.trim()) {
              lastIdx = j;
              continue;
            }
            const indent = leadingSpaces(nextLine);
            if (blockIndent === null) {
              if (indent <= propIndent) break;
              blockIndent = indent;
            } else if (indent < blockIndent) {
              break;
            }
            step.runLines.push({ line: j + 1, text: nextLine });
            lastIdx = j;
          }
          return lastIdx;
        }
        if (rest) {
          step.runLines.push({ line: lineIdx + 1, text: unquoteYamlScalar(rest) });
        }
      }
      return lineIdx;
    };

    const firstKv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(itemMatch[2]);
    if (firstKv) {
      cursor = parseKeyValue(firstKv[1], firstKv[2], i);
    }

    for (let j = cursor + 1; j < lines.length; j++) {
      const sub = lines[j];
      const trimmed = sub.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        cursor = j;
        continue;
      }
      const indent = leadingSpaces(sub);
      if (indent <= itemIndent) break;
      if (indent === propIndent) {
        const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(sub);
        if (kv) {
          j = parseKeyValue(kv[1], kv[2], j);
        }
      }
      cursor = j;
    }

    if (step.shell === 'pwsh' && step.runLines.length > 0) {
      steps.push(step);
    }
    i = cursor;
  }

  return steps;
}

function joinBacktickContinuations(runLines) {
  const statements = [];
  for (let i = 0; i < runLines.length; i++) {
    let text = runLines[i].text;
    const startLine = runLines[i].line;
    while (/`\s*$/.test(text) && i + 1 < runLines.length) {
      text = text.replace(/`\s*$/, ' ') + runLines[i + 1].text.trim();
      i++;
    }
    const clean = stripPwshComment(text);
    if (clean) {
      statements.push({ line: startLine, clean });
    }
  }
  return statements;
}

function extractNativeCommand(stmt) {
  let s = stmt.trim();
  let prev;
  do {
    prev = s;
    s = s.replace(/^(?:try|else)\s*\{\s*/i, '');
    s = s.replace(/^if\s*\([^)]*\)\s*\{\s*/i, '');
    s = s.replace(/^\$[A-Za-z0-9_:]+\s*=\s*/, '');
    s = s.replace(/^&\s*/, '');
    s = s.trim();
  } while (s !== prev);

  if (!s) return null;

  const tokenMatch = /^(?:"([^"]+)"|'([^']+)'|([^\s;|}&()]+))/.exec(s);
  if (!tokenMatch) return null;
  const rawToken = tokenMatch[1] ?? tokenMatch[2] ?? tokenMatch[3];
  if (!rawToken || rawToken.startsWith('$')) return null;

  const normalized = rawToken.replace(/\\/g, '/');
  const base = normalized.split('/').pop().toLowerCase();
  if (!base) return null;

  if (/\.(?:exe|cmd|bat)$/i.test(base)) {
    return base;
  }
  if ((normalized.startsWith('./') || normalized.includes('/')) && !/\.ps1$/i.test(base)) {
    return base;
  }
  if (NATIVE_COMMAND_NAMES.has(base)) {
    return base;
  }
  return null;
}

function isTerminalInControlFlow(statements, idx, depths) {
  const stmtDepth = depths[idx];
  let k = idx + 1;
  while (k < statements.length) {
    const s = statements[k].clean;
    if (/^\}+(?:\s*;)?$/.test(s)) {
      k++;
      continue;
    }
    if (
      stmtDepth > 0 &&
      depths[k] === stmtDepth &&
      /^\}\s*(?:else\b|elseif\b)/i.test(s)
    ) {
      let branchDepth = depths[k] + braceDelta(s);
      k++;
      while (k < statements.length && branchDepth >= stmtDepth) {
        if (
          branchDepth === stmtDepth &&
          /^\}\s*(?:else\b|elseif\b)/i.test(statements[k].clean)
        ) {
          branchDepth += braceDelta(statements[k].clean);
          k++;
          continue;
        }
        branchDepth += braceDelta(statements[k].clean);
        k++;
      }
      continue;
    }
    return false;
  }
  return true;
}

export function findUnguardedPwshNativeCommands(content) {
  const steps = extractPwshSteps(content);
  const violations = [];

  for (const step of steps) {
    const statements = joinBacktickContinuations(step.runLines);
    const depths = [];
    let currentDepth = 0;
    for (const stmt of statements) {
      depths.push(currentDepth);
      currentDepth = Math.max(0, currentDepth + braceDelta(stmt.clean));
    }

    let nativeErrorPrefEnabled = false;
    for (let i = 0; i < statements.length; i++) {
      const { line, clean } = statements[i];
      const prefMatch = PS_NATIVE_ERROR_PREF_RE.exec(clean);
      if (prefMatch) {
        nativeErrorPrefEnabled = prefMatch[1].toLowerCase() === '$true';
        continue;
      }

      if (nativeErrorPrefEnabled) continue;

      const cmd = extractNativeCommand(clean);
      if (!cmd) continue;

      const hasInlineLastExitCheck =
        clean.includes(';') && LASTEXITCODE_RE.test(clean.slice(clean.indexOf(';') + 1));
      const nextStmt = statements[i + 1];
      const hasNextLastExitCheck = Boolean(nextStmt && LASTEXITCODE_RE.test(nextStmt.clean));
      if (hasInlineLastExitCheck || hasNextLastExitCheck) {
        continue;
      }

      if (hasUnquotedPipe(clean)) {
        violations.push({
          line,
          stepName: step.name,
          command: cmd,
          reason: `piped native command '${cmd}' without $PSNativeCommandUseErrorActionPreference = $true or $LASTEXITCODE check`,
        });
        continue;
      }

      if (!isTerminalInControlFlow(statements, i, depths)) {
        violations.push({
          line,
          stepName: step.name,
          command: cmd,
          reason: `non-terminal native command '${cmd}' without $PSNativeCommandUseErrorActionPreference = $true or $LASTEXITCODE check`,
        });
      }
    }
  }

  return violations;
}

export function checkWorkflowPwshNativeErrorHandling(workflows) {
  if (workflows.length === 0) {
    return { ok: false, status: 'fail', detail: 'no workflow files found under .github/workflows' };
  }
  const hits = [];
  for (const wf of workflows) {
    for (const v of findUnguardedPwshNativeCommands(wf.content)) {
      hits.push(`${wf.name}:L${v.line} (${v.reason})`);
    }
  }
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail:
      hits.length === 0
        ? `all pwsh steps enforce native command error handling across ${workflows.length} workflow(s)`
        : `unguarded pwsh native commands: ${hits.join('; ')}`,
  };
}

export function checkWorkflowCargoLocked(workflows) {
  if (workflows.length === 0) {
    return { ok: false, status: 'fail', detail: 'no workflow files found under .github/workflows' };
  }
  const hits = [];
  for (const wf of workflows) {
    for (const v of findUnlockedCargoCommands(wf.content)) {
      hits.push(`${wf.name}:L${v.line} (${v.command})`);
    }
  }
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail:
      hits.length === 0
        ? `all dependency-resolving cargo commands use --locked or --frozen across ${workflows.length} workflow(s)`
        : `unlocked cargo command(s): ${hits.join(', ')}`,
  };
}

export function findRerunUnsafeArtifactUploads(content) {
  const lines = content.split(/\r?\n/);
  const violations = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const itemMatch = /^(\s*)-\s+(.*)$/.exec(line);
    if (!itemMatch) continue;

    const itemIndent = itemMatch[1].length;
    const firstKeyStart = line.indexOf(itemMatch[2], itemIndent + 1);
    const propIndent = firstKeyStart >= 0 ? firstKeyStart : itemIndent + 2;

    const step = {
      name: '',
      uses: '',
      usesLine: i + 1,
      artifactName: null,
      overwrite: false,
    };
    let cursor = i;

    const parseWithBlock = (startIdx) => {
      let withChildIndent = null;
      let lastIdx = startIdx;
      for (let j = startIdx + 1; j < lines.length; j++) {
        const sub = lines[j];
        const trimmed = sub.trim();
        if (!trimmed || trimmed.startsWith('#')) {
          lastIdx = j;
          continue;
        }
        const indent = leadingSpaces(sub);
        if (indent <= propIndent) break;
        if (withChildIndent === null) {
          withChildIndent = indent;
        }
        if (indent === withChildIndent) {
          const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(sub);
          if (kv) {
            const wKey = kv[1];
            const wRest = stripYamlComment(kv[2]);
            if (/^[|>][+-]?\d*$/.test(wRest)) {
              let scalarIndent = null;
              for (let k = j + 1; k < lines.length; k++) {
                const sLine = lines[k];
                if (!sLine.trim()) {
                  j = k;
                  continue;
                }
                const sIndent = leadingSpaces(sLine);
                if (scalarIndent === null) {
                  if (sIndent <= withChildIndent) break;
                  scalarIndent = sIndent;
                } else if (sIndent < scalarIndent) {
                  break;
                }
                j = k;
              }
            } else if (wKey === 'name') {
              step.artifactName = unquoteYamlScalar(wRest);
            } else if (wKey === 'overwrite') {
              step.overwrite = unquoteYamlScalar(wRest).toLowerCase() === 'true';
            }
          }
        }
        lastIdx = j;
      }
      return lastIdx;
    };

    const parseStepKey = (key, rawVal, lineIdx) => {
      if (key === 'name') {
        step.name = unquoteYamlScalar(stripYamlComment(rawVal));
        return lineIdx;
      }
      if (key === 'uses') {
        step.uses = unquoteYamlScalar(stripYamlComment(rawVal));
        step.usesLine = lineIdx + 1;
        return lineIdx;
      }
      if (key === 'with') {
        return parseWithBlock(lineIdx);
      }
      return lineIdx;
    };

    const firstKv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(itemMatch[2]);
    if (firstKv) {
      cursor = parseStepKey(firstKv[1], firstKv[2], i);
    }

    for (let j = cursor + 1; j < lines.length; j++) {
      const sub = lines[j];
      const trimmed = sub.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        cursor = j;
        continue;
      }
      const indent = leadingSpaces(sub);
      if (indent <= itemIndent) break;
      if (indent === propIndent) {
        const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(sub);
        if (kv) {
          j = parseStepKey(kv[1], kv[2], j);
        }
      }
      cursor = j;
    }

    if (UPLOAD_ARTIFACT_USES_RE.test(step.uses)) {
      const hasRunAttempt = Boolean(step.artifactName && RUN_ATTEMPT_EXPR_RE.test(step.artifactName));
      if (!hasRunAttempt && !step.overwrite) {
        const artifactLabel = step.artifactName ?? '(default)';
        violations.push({
          line: step.usesLine,
          stepName: step.name,
          artifactName: artifactLabel,
          reason: `artifact '${artifactLabel}' omits github.run_attempt in name: and does not set overwrite: true`,
        });
      }
    }
    i = cursor;
  }

  return violations;
}

export function checkWorkflowArtifactRerunSafe(workflows) {
  if (workflows.length === 0) {
    return { ok: false, status: 'fail', detail: 'no workflow files found under .github/workflows' };
  }
  const hits = [];
  for (const wf of workflows) {
    for (const v of findRerunUnsafeArtifactUploads(wf.content)) {
      hits.push(`${wf.name}:L${v.line} (${v.reason})`);
    }
  }
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail:
      hits.length === 0
        ? `all actions/upload-artifact steps use github.run_attempt or overwrite: true across ${workflows.length} workflow(s)`
        : `rerun-unsafe actions/upload-artifact step(s): ${hits.join('; ')}`,
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseNeedsValue(rawVal, lines, startIdx, propIndent) {
  const rest = stripYamlComment(rawVal);
  if (rest) {
    if (rest.startsWith('[') && rest.endsWith(']')) {
      const inner = rest.slice(1, -1).trim();
      if (!inner) return { needs: [], lastIdx: startIdx };
      return {
        needs: inner
          .split(',')
          .map((item) => unquoteYamlScalar(item))
          .filter(Boolean),
        lastIdx: startIdx,
      };
    }
    return { needs: [unquoteYamlScalar(rest)].filter(Boolean), lastIdx: startIdx };
  }

  const needs = [];
  let lastIdx = startIdx;
  for (let j = startIdx + 1; j < lines.length; j++) {
    const sub = lines[j];
    const trimmed = sub.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      lastIdx = j;
      continue;
    }
    if (leadingSpaces(sub) <= propIndent) break;
    const itemMatch = /^\s*-\s+(.+)$/.exec(sub);
    if (itemMatch) {
      const val = unquoteYamlScalar(stripYamlComment(itemMatch[1]));
      if (val) needs.push(val);
    }
    lastIdx = j;
  }
  return { needs, lastIdx };
}

function parseJobSteps(lines, startIdx, propIndent) {
  const steps = [];
  let lastIdx = startIdx;

  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      lastIdx = i;
      continue;
    }
    const indent = leadingSpaces(line);
    if (indent <= propIndent) break;

    const itemMatch = /^(\s*)-\s+(.*)$/.exec(line);
    if (!itemMatch) {
      lastIdx = i;
      continue;
    }

    const itemIndent = itemMatch[1].length;
    const firstKeyStart = line.indexOf(itemMatch[2], itemIndent + 1);
    const stepPropIndent = firstKeyStart >= 0 ? firstKeyStart : itemIndent + 2;
    const step = { name: '', uses: '', env: [], run: '' };
    let cursor = i;

    const parseStepProp = (key, rawVal, lineIdx) => {
      if (key === 'name') {
        step.name = unquoteYamlScalar(stripYamlComment(rawVal));
        return lineIdx;
      }
      if (key === 'uses') {
        step.uses = unquoteYamlScalar(stripYamlComment(rawVal));
        return lineIdx;
      }
      if (key === 'env') {
        let envChildIndent = null;
        let envEnd = lineIdx;
        for (let j = lineIdx + 1; j < lines.length; j++) {
          const sub = lines[j];
          const subTrim = sub.trim();
          if (!subTrim || subTrim.startsWith('#')) {
            envEnd = j;
            continue;
          }
          const subIndent = leadingSpaces(sub);
          if (subIndent <= stepPropIndent) break;
          if (envChildIndent === null) envChildIndent = subIndent;
          if (subIndent === envChildIndent) {
            const ekv = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(sub);
            if (ekv) {
              step.env.push({
                key: ekv[1],
                value: unquoteYamlScalar(stripYamlComment(ekv[2])),
              });
            }
          }
          envEnd = j;
        }
        return envEnd;
      }
      if (key === 'run') {
        const rest = stripYamlComment(rawVal);
        if (/^[|>][+-]?\d*$/.test(rest)) {
          let blockIndent = null;
          let runEnd = lineIdx;
          const runLines = [];
          for (let j = lineIdx + 1; j < lines.length; j++) {
            const sub = lines[j];
            if (!sub.trim()) {
              runEnd = j;
              continue;
            }
            const subIndent = leadingSpaces(sub);
            if (blockIndent === null) {
              if (subIndent <= stepPropIndent) break;
              blockIndent = subIndent;
            } else if (subIndent < blockIndent) {
              break;
            }
            runLines.push(sub.slice(blockIndent));
            runEnd = j;
          }
          step.run = runLines.join('\n');
          return runEnd;
        }
        if (rest) {
          step.run = unquoteYamlScalar(rest);
        }
      }
      return lineIdx;
    };

    const firstKv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(itemMatch[2]);
    if (firstKv) {
      cursor = parseStepProp(firstKv[1], firstKv[2], i);
    }

    for (let j = cursor + 1; j < lines.length; j++) {
      const sub = lines[j];
      const subTrim = sub.trim();
      if (!subTrim || subTrim.startsWith('#')) {
        cursor = j;
        continue;
      }
      const subIndent = leadingSpaces(sub);
      if (subIndent <= itemIndent) break;
      if (subIndent === stepPropIndent) {
        const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(sub);
        if (kv) {
          j = parseStepProp(kv[1], kv[2], j);
        }
      }
      cursor = j;
    }

    steps.push(step);
    i = cursor;
    lastIdx = cursor;
  }

  return { steps, lastIdx };
}

function extractWorkflowJobs(content) {
  const lines = content.split(/\r?\n/);
  const jobs = [];
  let jobsStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (leadingSpaces(line) === 0 && /^jobs\s*:/.test(line)) {
      jobsStart = i;
      break;
    }
  }
  if (jobsStart === -1) return jobs;

  let jobIndent = null;
  for (let i = jobsStart + 1; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = leadingSpaces(line);
    if (indent === 0) break;
    if (jobIndent === null) jobIndent = indent;
    if (indent !== jobIndent) continue;

    const jobMatch = /^\s*([A-Za-z0-9_-]+)\s*:\s*$/.exec(stripYamlComment(line));
    if (!jobMatch) continue;

    const job = {
      name: jobMatch[1],
      line: i + 1,
      ifExpr: '',
      runsOn: '',
      timeoutMinutes: '',
      needs: [],
      hasWritePermission: false,
      steps: [],
    };

    let propIndent = null;
    let cursor = i;
    for (let j = i + 1; j < lines.length; j++) {
      const sub = lines[j];
      const subTrim = sub.trim();
      if (!subTrim || subTrim.startsWith('#')) {
        cursor = j;
        continue;
      }
      const subIndent = leadingSpaces(sub);
      if (subIndent <= jobIndent) break;
      if (propIndent === null) propIndent = subIndent;
      if (subIndent === propIndent) {
        const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(sub);
        if (kv) {
          const key = kv[1];
          const rawVal = kv[2];
          if (key === 'if') {
            job.ifExpr = unquoteYamlScalar(stripYamlComment(rawVal));
          } else if (key === 'runs-on') {
            job.runsOn = unquoteYamlScalar(stripYamlComment(rawVal));
          } else if (key === 'timeout-minutes') {
            job.timeoutMinutes = unquoteYamlScalar(stripYamlComment(rawVal));
          } else if (key === 'needs') {
            const parsed = parseNeedsValue(rawVal, lines, j, propIndent);
            job.needs = parsed.needs;
            j = parsed.lastIdx;
          } else if (key === 'permissions') {
            const inlineVal = unquoteYamlScalar(stripYamlComment(rawVal));
            if (inlineVal === 'write-all') {
              job.hasWritePermission = true;
            } else if (!inlineVal) {
              for (let k = j + 1; k < lines.length; k++) {
                const pLine = lines[k];
                const pTrim = pLine.trim();
                if (!pTrim || pTrim.startsWith('#')) {
                  j = k;
                  continue;
                }
                if (leadingSpaces(pLine) <= propIndent) break;
                const pkv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(pLine);
                if (pkv && unquoteYamlScalar(stripYamlComment(pkv[2])) === 'write') {
                  job.hasWritePermission = true;
                }
                j = k;
              }
            }
          } else if (key === 'steps') {
            const parsed = parseJobSteps(lines, j, propIndent);
            job.steps = parsed.steps;
            j = parsed.lastIdx;
          }
        }
      }
      cursor = j;
    }

    jobs.push(job);
    i = cursor;
  }

  return jobs;
}

export function validateCiGateJob(content) {
  const jobs = extractWorkflowJobs(content);
  if (jobs.length === 0) {
    return ["missing top-level 'jobs:' block"];
  }

  const problems = [];
  const ciGateIdx = jobs.findIndex((j) => j.name === 'ci-gate');
  if (ciGateIdx === -1) {
    return ["missing aggregate 'ci-gate' job"];
  }

  const ciGate = jobs[ciGateIdx];
  const firstWriteIdx = jobs.findIndex((j) => j.hasWritePermission);
  if (firstWriteIdx !== -1 && ciGateIdx > firstWriteIdx) {
    problems.push(
      `ci-gate (line ${ciGate.line}) must be defined before write job '${jobs[firstWriteIdx].name}' (line ${jobs[firstWriteIdx].line})`
    );
  }

  if (ciGate.hasWritePermission) {
    problems.push(`ci-gate (line ${ciGate.line}) must remain read-only (no write permissions)`);
  }

  if (ciGate.steps.some((s) => /^actions\/checkout(?:@|$)/i.test(s.uses))) {
    problems.push(`ci-gate (line ${ciGate.line}) must not check out the repository`);
  }

  if (!ciGate.ifExpr || !/\balways\s*\(\s*\)/.test(ciGate.ifExpr)) {
    problems.push(`ci-gate (line ${ciGate.line}) must use always() in its if: condition`);
  }

  const verificationJobs = jobs.filter((j) => !j.hasWritePermission && j.name !== 'ci-gate');
  if (verificationJobs.length === 0) {
    problems.push('ci.yml must define at least one read-only verification job');
  }

  const needsSet = new Set(ciGate.needs);
  const missingNeeds = verificationJobs.map((j) => j.name).filter((name) => !needsSet.has(name));
  if (missingNeeds.length > 0) {
    problems.push(`ci-gate needs: is missing verification job(s): ${missingNeeds.join(', ')}`);
  }

  const allJobNames = new Set(jobs.map((j) => j.name));
  const unknownNeeds = ciGate.needs.filter((name) => !allJobNames.has(name));
  if (unknownNeeds.length > 0) {
    problems.push(`ci-gate needs: references unknown job(s): ${unknownNeeds.join(', ')}`);
  }

  const envResultByJob = new Map();
  let combinedRun = '';
  for (const step of ciGate.steps) {
    if (step.run) {
      combinedRun += `\n${step.run}`;
    }
    for (const entry of step.env) {
      const m = /^\$\{\{\s*needs\.([A-Za-z0-9_-]+)\.result\s*\}\}$/.exec(entry.value);
      if (m) {
        envResultByJob.set(m[1], { envKey: entry.key, run: step.run });
      }
    }
  }

  for (const vj of verificationJobs) {
    const binding = envResultByJob.get(vj.name);
    if (!binding) {
      problems.push(`ci-gate must pass needs.${vj.name}.result via env:`);
    } else if (!new RegExp(`(?:\\$\\{?|\\$env:)${escapeRegExp(binding.envKey)}\\b`).test(binding.run)) {
      problems.push(
        `ci-gate must check env var '${binding.envKey}' (needs.${vj.name}.result) in its run: step`
      );
    }
  }

  const hasSuccessComparison = /(?:!=|==|-ne|-eq)\s*['"]?success['"]?/.test(combinedRun);
  const hasNonZeroExit = /\bexit\s+[1-9]\d*\b/.test(combinedRun);
  if (!hasSuccessComparison || !hasNonZeroExit) {
    problems.push(
      'ci-gate run: step must compare upstream results against "success" and exit non-zero on non-success'
    );
  }

  return problems;
}

export function checkWorkflowCiGate(workflows) {
  if (workflows.length === 0) {
    return { ok: false, status: 'fail', detail: 'no workflow files found under .github/workflows' };
  }
  const ciWf = workflows.find((wf) => /(?:^|\/)ci\.ya?ml$/i.test(wf.name));
  if (!ciWf) {
    return { ok: false, status: 'fail', detail: 'missing .github/workflows/ci.yml' };
  }
  const problems = validateCiGateJob(ciWf.content);
  return {
    ok: problems.length === 0,
    status: problems.length === 0 ? 'pass' : 'fail',
    detail:
      problems.length === 0
        ? `${ciWf.name} defines read-only aggregate ci-gate covering all verification jobs`
        : `${ciWf.name}: ${problems.join('; ')}`,
  };
}

export function runWorkflowHardeningChecks(repoRoot) {
  const workflows = listWorkflowFiles(repoRoot);
  return {
    'ci.workflows_no_input_injection': checkWorkflowNoInputInjection(workflows),
    'ci.workflows_top_level_read_only': checkWorkflowTopLevelReadOnly(workflows),
    'ci.workflows_sha_pinned_actions': checkWorkflowShaPinnedActions(workflows),
    'ci.workflows_pwsh_native_error_handling': checkWorkflowPwshNativeErrorHandling(workflows),
    'ci.workflows_cargo_locked': checkWorkflowCargoLocked(workflows),
    'ci.workflows_artifact_rerun_safe': checkWorkflowArtifactRerunSafe(workflows),
    'ci.workflows_ci_gate': checkWorkflowCiGate(workflows),
  };
}
