/**
 * syki-dsl v1 Deterministic Compiler (Zero-Dependency UMD/CJS/Browser)
 *
 * Compiles compact symbol-based syki-dsl v1 into valid Mermaid diagrams
 * and Markdown tables with 0% syntax errors, plus instant re-styling
 * (flowDirection, theme/palette presets, layout, curve) without re-running AI.
 *
 * Supported block types:
 *   @F flowchart (subgraphs max 4, conditional diamond '?')
 *   @S sequenceDiagram (alt/else max 3, 1-space indent auto-close)
 *   @T stateDiagram-v2
 *   @C classDiagram
 *   @Q quadrantChart
 *   @E erDiagram
 *   @M mindmap
 *   @G gantt
 *   @B Markdown table
 */

const LIMITS = Object.freeze({
  MAX_BLOCKS: 4,
  MAX_SUBGRAPHS: 4,
  MAX_ALT_BLOCKS: 3,
  MAX_GANTT_SECTIONS: 4,
  MAX_ITEMS_PER_BLOCK: 25,
  MAX_TABLE_ROWS: 12,
  MAX_TABLE_COLS: 6,
  MAX_MINDMAP_DEPTH: 4,
});

const VALID_DIRECTIONS = new Set(["TD", "TB", "LR", "RL", "BT"]);
const VALID_LAYOUTS = new Set(["dagre", "elk"]);
const VALID_CURVES = new Set(["basis", "linear", "step"]);

const THEME_PRESETS = Object.freeze({
  default: null,
  light: Object.freeze({
    theme: "base",
    themeVariables: {
      primaryColor: "#EEF2FF",
      primaryTextColor: "#1E293B",
      primaryBorderColor: "#6366F1",
      lineColor: "#475569",
      secondaryColor: "#F8FAFC",
      tertiaryColor: "#F1F5F9",
      background: "#FFFFFF",
    },
    decisionStyle: "fill:#FEF3C7,stroke:#D97706,color:#92400E",
  }),
  dark: Object.freeze({
    theme: "dark",
    themeVariables: {
      primaryColor: "#1E293B",
      primaryTextColor: "#F1F5F9",
      primaryBorderColor: "#60A5FA",
      lineColor: "#94A3B8",
      secondaryColor: "#0F172A",
      tertiaryColor: "#334155",
      background: "#0B1120",
    },
    decisionStyle: "fill:#451A03,stroke:#F59E0B,color:#FEF3C7",
  }),
  "high-contrast": Object.freeze({
    theme: "base",
    themeVariables: {
      primaryColor: "#FFFFFF",
      primaryTextColor: "#000000",
      primaryBorderColor: "#000000",
      lineColor: "#000000",
      secondaryColor: "#F3F4F6",
      tertiaryColor: "#E5E7EB",
      background: "#FFFFFF",
    },
    decisionStyle: "fill:#FEF08A,stroke:#000000,stroke-width:2px,color:#000000",
  }),
  business: Object.freeze({
    theme: "base",
    themeVariables: {
      primaryColor: "#E0F2FE",
      primaryTextColor: "#0C4A6E",
      primaryBorderColor: "#0284C7",
      lineColor: "#0369A1",
      secondaryColor: "#F0F9FF",
      tertiaryColor: "#F8FAFC",
      background: "#FFFFFF",
    },
    decisionStyle: "fill:#DBEAFE,stroke:#1D4ED8,color:#1E3A8A",
  }),
  monochrome: Object.freeze({
    theme: "neutral",
    themeVariables: {
      primaryColor: "#F4F4F5",
      primaryTextColor: "#18181B",
      primaryBorderColor: "#52525B",
      lineColor: "#3F3F46",
      secondaryColor: "#FAFAFA",
      tertiaryColor: "#E4E4E7",
      background: "#FFFFFF",
    },
    decisionStyle: "fill:#E4E4E7,stroke:#27272A,stroke-dasharray:4 2,color:#18181B",
  }),
});

const HEADER_RE = /^@([FSTCQEMGB])(?:\s+(.*))?$/;
const FENCE_RE = /^```/;

function normalizeOptions(options) {
  const raw = options && typeof options === "object" ? options : {};
  const dir = VALID_DIRECTIONS.has(raw.flowDirection) ? raw.flowDirection : "TD";
  const theme = Object.prototype.hasOwnProperty.call(THEME_PRESETS, raw.theme)
    ? raw.theme
    : "default";
  const layout = VALID_LAYOUTS.has(raw.layout) ? raw.layout : "dagre";
  const curve = VALID_CURVES.has(raw.curve) ? raw.curve : "basis";
  return { flowDirection: dir, theme, layout, curve };
}

function buildInitDirective(kind, opts) {
  const cfg = {};
  const preset = THEME_PRESETS[opts.theme];
  if (preset) {
    cfg.theme = preset.theme;
    if (preset.themeVariables) {
      cfg.themeVariables = preset.themeVariables;
    }
  }
  if (kind === "F") {
    if (opts.layout === "elk") {
      cfg.layout = "elk";
    }
    if (opts.curve !== "basis") {
      cfg.flowchart = { curve: opts.curve };
    }
  }
  if (Object.keys(cfg).length === 0) return "";
  return `%%{init: ${JSON.stringify(cfg)}}%%`;
}

function cleanText(raw) {
  if (raw == null) return "";
  return String(raw)
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeMermaidQuoted(raw) {
  return cleanText(raw)
    .replace(/"/g, "#quot;")
    .replace(/`/g, "'");
}

function escapeMermaidPlain(raw) {
  return cleanText(raw)
    .replace(/["`;]/g, " ")
    .replace(/[<>]/g, "")
    .replace(/:/g, " - ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeQuadrantText(raw) {
  return escapeMermaidPlain(raw)
    .replace(/\(/g, "（")
    .replace(/\)/g, "）")
    .replace(/\[/g, "［")
    .replace(/\]/g, "］");
}

function escapeMarkdownCell(raw) {
  return cleanText(raw).replace(/\|/g, "\\|");
}

function clamp01(val, fallback = 0.5) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(0.99, Math.max(0.01, n));
}

function isAsciiIdent(str) {
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(str);
}

const DOTTED_EDGE_OPS = new Set(["-.->", "..->", "..>", ".->", "~>", ".>"]);
const EDGE_OP_RE = /(-\.->|\.\.->|\.\.>|\.->|~>|\.>|-->>|-->|==>>|==>|->>|->|>>|>)(?:\s*\|([^|]*)\|)?/;

function splitFirstEdge(line) {
  const m = EDGE_OP_RE.exec(line);
  if (!m) return null;
  const arrow = DOTTED_EDGE_OPS.has(m[1]) ? "dotted" : "solid";
  const inlineLabel = m[2] !== undefined ? cleanText(m[2]) : "";
  const left = cleanText(line.slice(0, m.index));
  const rest = line.slice(m.index + m[0].length);
  let right = "";
  let label = inlineLabel;
  if (!inlineLabel) {
    const pipeIdx = rest.indexOf("|");
    if (pipeIdx !== -1) {
      right = cleanText(rest.slice(0, pipeIdx));
      label = cleanText(rest.slice(pipeIdx + 1));
    } else {
      right = cleanText(rest);
    }
  } else {
    right = cleanText(rest);
  }
  if (!left || !right) return null;
  return { left, right, label, arrow };
}

function parseEdgeChain(line) {
  const firstMatch = EDGE_OP_RE.exec(line);
  if (!firstMatch) return [];

  const nodes = [];
  const hops = [];
  let cursor = 0;
  let match = firstMatch;

  while (match) {
    const absIdx = cursor + match.index;
    const nodeText = cleanText(line.slice(cursor, absIdx));
    if (!nodeText) return [];
    nodes.push(nodeText);
    hops.push({
      arrow: DOTTED_EDGE_OPS.has(match[1]) ? "dotted" : "solid",
      label: match[2] !== undefined ? cleanText(match[2]) : "",
    });
    cursor = absIdx + match[0].length;
    const remaining = line.slice(cursor);
    const nextMatch = EDGE_OP_RE.exec(remaining);
    const nextPipeIdx = remaining.indexOf("|");
    if (nextMatch && (nextPipeIdx === -1 || nextMatch.index < nextPipeIdx)) {
      match = nextMatch;
    } else {
      match = null;
    }
  }

  let tail = line.slice(cursor);
  let trailingLabel = "";
  const lastHop = hops[hops.length - 1];
  if (lastHop && !lastHop.label) {
    const pipeIdx = tail.indexOf("|");
    if (pipeIdx !== -1) {
      trailingLabel = cleanText(tail.slice(pipeIdx + 1));
      tail = tail.slice(0, pipeIdx);
    }
  }
  const lastNode = cleanText(tail);
  if (!lastNode) return [];
  nodes.push(lastNode);
  if (trailingLabel && lastHop && !lastHop.label) {
    lastHop.label = trailingLabel;
  }

  const result = [];
  for (let i = 0; i < hops.length; i++) {
    result.push({
      left: nodes[i],
      right: nodes[i + 1],
      label: hops[i].label,
      arrow: hops[i].arrow,
    });
  }
  return result;
}

function compileFlowchart(lines, opts, warnings) {
  const nodeIds = new Map();
  const aliasToId = new Map();
  const nodeShapes = new Map();
  const nodeGroup = new Map();
  const groups = [];
  const edges = [];

  let currentGroupIdx = -1;
  let nextNodeNum = 1;

  function ensureNode(rawName) {
    const trimmed = cleanText(rawName);
    if (!trimmed) return null;
    if (aliasToId.has(trimmed)) {
      return aliasToId.get(trimmed);
    }

    let alias = "";
    let isDecision = false;
    let label = trimmed;

    if (trimmed.startsWith("?")) {
      isDecision = true;
      label = cleanText(trimmed.slice(1));
    } else {
      const braceMatch = /^([A-Za-z][A-Za-z0-9_]*)\{([^}]+)\}$/.exec(trimmed);
      const bracketMatch = /^([A-Za-z][A-Za-z0-9_]*)\[([^\]]+)\]$/.exec(trimmed);
      const colonMatch = /^([A-Za-z][A-Za-z0-9_]*):(?!\/\/)(.+)$/.exec(trimmed);
      if (braceMatch) {
        alias = braceMatch[1];
        isDecision = true;
        label = cleanText(braceMatch[2]);
      } else if (bracketMatch) {
        alias = bracketMatch[1];
        label = cleanText(bracketMatch[2]);
      } else if (colonMatch) {
        alias = colonMatch[1];
        label = cleanText(colonMatch[2]);
      }
    }

    if (!label) return null;
    if (alias && aliasToId.has(alias)) {
      return aliasToId.get(alias);
    }

    const key = `${isDecision ? "?" : ""}${label}`;
    if (!nodeIds.has(key)) {
      const id = `n${nextNodeNum++}`;
      nodeIds.set(key, id);
      nodeShapes.set(id, { label, isDecision });
      nodeGroup.set(id, currentGroupIdx);
      if (currentGroupIdx >= 0) {
        groups[currentGroupIdx].nodes.push(id);
      }
    }
    const id = nodeIds.get(key);
    if (alias) {
      aliasToId.set(alias, id);
    }
    return id;
  }

  function renderNodeDecl(id) {
    const info = nodeShapes.get(id);
    const safe = escapeMermaidQuoted(info.label);
    return info.isDecision ? `${id}{"${safe}"}` : `${id}["${safe}"]`;
  }

  for (const rawLine of lines) {
    const line = cleanText(rawLine);
    if (!line) continue;

    if (line.startsWith("[") && line.endsWith("]") && line.length > 2 && !line.includes(">")) {
      const title = cleanText(line.slice(1, -1));
      if (!title) continue;
      if (groups.length >= LIMITS.MAX_SUBGRAPHS) {
        warnings.push(`@F: subgraph limit (${LIMITS.MAX_SUBGRAPHS}) exceeded; ignoring [${title}]`);
        continue;
      }
      currentGroupIdx = groups.length;
      groups.push({ id: `sg${currentGroupIdx + 1}`, title, nodes: [] });
      continue;
    }

    const parsedEdges = parseEdgeChain(line);
    if (parsedEdges.length === 0) {
      warnings.push(`@F: skipped unparseable line "${line}"`);
      continue;
    }
    let limitReached = false;
    for (const edge of parsedEdges) {
      if (edges.length >= LIMITS.MAX_ITEMS_PER_BLOCK) {
        warnings.push(`@F: edge limit (${LIMITS.MAX_ITEMS_PER_BLOCK}) reached`);
        limitReached = true;
        break;
      }
      const fromId = ensureNode(edge.left);
      const toId = ensureNode(edge.right);
      if (!fromId || !toId) continue;
      edges.push({ fromId, toId, label: edge.label, arrow: edge.arrow });
    }
    if (limitReached) break;
  }

  if (edges.length === 0) return null;

  const out = [`flowchart ${opts.flowDirection}`];
  const decisionIds = [];
  for (const [id, info] of nodeShapes) {
    if (info.isDecision) decisionIds.push(id);
    if (nodeGroup.get(id) === -1) {
      out.push(`  ${renderNodeDecl(id)}`);
    }
  }
  for (const g of groups) {
    if (g.nodes.length === 0) continue;
    out.push(`  subgraph ${g.id}["${escapeMermaidQuoted(g.title)}"]`);
    for (const id of g.nodes) {
      out.push(`    ${renderNodeDecl(id)}`);
    }
    out.push("  end");
  }
  for (const e of edges) {
    const op = e.arrow === "dotted" ? "-.->" : "-->";
    if (e.label) {
      out.push(`  ${e.fromId} ${op}|"${escapeMermaidQuoted(e.label)}"| ${e.toId}`);
    } else {
      out.push(`  ${e.fromId} ${op} ${e.toId}`);
    }
  }

  const preset = THEME_PRESETS[opts.theme];
  if (preset && preset.decisionStyle && decisionIds.length > 0) {
    out.push(`  classDef sykiDecision ${preset.decisionStyle}`);
    out.push(`  class ${decisionIds.join(",")} sykiDecision`);
  }

  return out.join("\n");
}

function compileSequence(lines, warnings) {
  const participants = new Map();
  let nextP = 1;
  const body = [];

  let inAlt = false;
  let altCount = 0;
  let msgCount = 0;

  function ensureParticipant(name) {
    const key = cleanText(name);
    if (!key) return null;
    if (!participants.has(key)) {
      participants.set(key, `p${nextP++}`);
    }
    return participants.get(key);
  }

  function closeAltIfOpen() {
    if (inAlt) {
      body.push("  end");
      inAlt = false;
    }
  }

  for (const rawLine of lines) {
    if (!rawLine || !rawLine.trim()) continue;
    const isIndented = /^[ \t]+/.test(rawLine);
    const line = cleanText(rawLine);
    if (!line) continue;

    if (!isIndented && line.startsWith("?")) {
      closeAltIfOpen();
      if (altCount >= LIMITS.MAX_ALT_BLOCKS) {
        warnings.push(`@S: alt block limit (${LIMITS.MAX_ALT_BLOCKS}) exceeded`);
        continue;
      }
      const cond = escapeMermaidPlain(line.slice(1)) || "条件";
      body.push(`  alt ${cond}`);
      inAlt = true;
      altCount++;
      continue;
    }

    if (!isIndented && line.startsWith(":")) {
      if (!inAlt) {
        warnings.push(`@S: stray else line "${line}" outside alt`);
        continue;
      }
      const cond = escapeMermaidPlain(line.slice(1)) || "その他";
      body.push(`  else ${cond}`);
      continue;
    }

    if (!isIndented && inAlt) {
      closeAltIfOpen();
    }

    const edge = splitFirstEdge(line);
    if (!edge) {
      warnings.push(`@S: skipped unparseable line "${line}"`);
      continue;
    }
    if (msgCount >= LIMITS.MAX_ITEMS_PER_BLOCK) {
      warnings.push(`@S: message limit (${LIMITS.MAX_ITEMS_PER_BLOCK}) reached`);
      break;
    }

    const fromId = ensureParticipant(edge.left);
    const toId = ensureParticipant(edge.right);
    if (!fromId || !toId) continue;

    const op = edge.arrow === "dotted" ? "-->>" : "->>";
    const msg = escapeMermaidPlain(edge.label) || " ";
    const indent = inAlt ? "    " : "  ";
    body.push(`${indent}${fromId}${op}${toId}: ${msg}`);
    msgCount++;
  }

  closeAltIfOpen();
  if (msgCount === 0) return null;

  const out = ["sequenceDiagram"];
  for (const [name, id] of participants) {
    out.push(`  participant ${id} as ${escapeMermaidPlain(name)}`);
  }
  out.push(...body);
  return out.join("\n");
}

function compileState(lines, warnings) {
  const states = new Map();
  let nextS = 1;
  const edges = [];

  function ensureState(raw) {
    const s = cleanText(raw);
    if (!s) return null;
    if (s === "*") return "[*]";
    if (!states.has(s)) {
      states.set(s, `s${nextS++}`);
    }
    return states.get(s);
  }

  for (const rawLine of lines) {
    const line = cleanText(rawLine);
    if (!line) continue;
    const edge = splitFirstEdge(line);
    if (!edge) {
      warnings.push(`@T: skipped unparseable line "${line}"`);
      continue;
    }
    if (edges.length >= LIMITS.MAX_ITEMS_PER_BLOCK) break;
    const fromId = ensureState(edge.left);
    const toId = ensureState(edge.right);
    if (!fromId || !toId) continue;
    edges.push({ fromId, toId, label: edge.label });
  }

  if (edges.length === 0) return null;

  const out = ["stateDiagram-v2"];
  for (const [name, id] of states) {
    out.push(`  state "${escapeMermaidQuoted(name)}" as ${id}`);
  }
  for (const e of edges) {
    if (e.label) {
      out.push(`  ${e.fromId} --> ${e.toId} : ${escapeMermaidPlain(e.label)}`);
    } else {
      out.push(`  ${e.fromId} --> ${e.toId}`);
    }
  }
  return out.join("\n");
}

const CLASS_REL_OPS = [
  { dsl: "--|>", mermaid: "--|>" },
  { dsl: "--*", mermaid: "*--" },
  { dsl: "--o", mermaid: "o--" },
  { dsl: "-->", mermaid: "-->" },
  { dsl: "..>", mermaid: "..>" },
];

function splitTopLevelCommas(str) {
  const parts = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

function sanitizeMindmapNode(text) {
  return escapeMermaidPlain(text)
    .replace(/\(/g, "（")
    .replace(/\)/g, "）")
    .replace(/\[/g, "［")
    .replace(/\]/g, "］")
    .replace(/\{/g, "｛")
    .replace(/\}/g, "｝");
}

function compileClass(lines, warnings) {
  const classes = new Map();
  const relations = [];
  let nextC = 1;

  function ensureClass(rawName) {
    const name = cleanText(rawName);
    if (!name) return null;
    if (!classes.has(name)) {
      const id = isAsciiIdent(name) ? name : `C${nextC++}`;
      classes.set(name, { id, label: name, fields: [], methods: [] });
    }
    return classes.get(name);
  }

  function matchRelation(line) {
    for (const op of CLASS_REL_OPS) {
      const idx = line.indexOf(op.dsl);
      if (idx !== -1) {
        const left = cleanText(line.slice(0, idx));
        const rest = line.slice(idx + op.dsl.length);
        const pipeIdx = rest.indexOf("|");
        const right = cleanText(pipeIdx !== -1 ? rest.slice(0, pipeIdx) : rest);
        const label = pipeIdx !== -1 ? cleanText(rest.slice(pipeIdx + 1)) : "";
        if (left && right) {
          return { left, right, label, mermaidOp: op.mermaid };
        }
      }
    }
    return null;
  }

  let itemCount = 0;
  for (const rawLine of lines) {
    const line = cleanText(rawLine);
    if (!line) continue;
    if (itemCount >= LIMITS.MAX_ITEMS_PER_BLOCK) break;

    const rel = matchRelation(line);
    if (rel) {
      const cA = ensureClass(rel.left);
      const cB = ensureClass(rel.right);
      if (cA && cB) {
        relations.push({ fromId: cA.id, toId: cB.id, op: rel.mermaidOp, label: rel.label });
        itemCount++;
      }
      continue;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx !== -1) {
      const name = cleanText(line.slice(0, colonIdx));
      const body = line.slice(colonIdx + 1);
      const cls = ensureClass(name);
      if (!cls) continue;
      const pipeIdx = body.indexOf("|");
      const fieldStr = pipeIdx !== -1 ? body.slice(0, pipeIdx) : body;
      const methodStr = pipeIdx !== -1 ? body.slice(pipeIdx + 1) : "";

      for (const f of splitTopLevelCommas(fieldStr)) {
        const cleanF = escapeMermaidPlain(f);
        if (cleanF) cls.fields.push(cleanF);
      }
      for (const m of splitTopLevelCommas(methodStr)) {
        const cleanM = escapeMermaidPlain(m);
        if (cleanM) cls.methods.push(cleanM);
      }
      itemCount++;
      continue;
    }

    warnings.push(`@C: skipped unparseable line "${line}"`);
  }

  if (classes.size === 0) return null;

  const out = ["classDiagram"];
  for (const cls of classes.values()) {
    const header =
      cls.id === cls.label
        ? `  class ${cls.id}`
        : `  class ${cls.id}["${escapeMermaidQuoted(cls.label)}"]`;
    if (cls.fields.length === 0 && cls.methods.length === 0) {
      out.push(header);
    } else {
      out.push(`${header} {`);
      for (const f of cls.fields) out.push(`    ${f}`);
      for (const m of cls.methods) out.push(`    ${m}`);
      out.push("  }");
    }
  }
  for (const r of relations) {
    if (r.label) {
      out.push(`  ${r.fromId} ${r.op} ${r.toId} : ${escapeMermaidPlain(r.label)}`);
    } else {
      out.push(`  ${r.fromId} ${r.op} ${r.toId}`);
    }
  }

  return out.join("\n");
}

function compileQuadrant(lines, title, warnings) {
  let xAxis = ["低", "高"];
  let yAxis = ["低", "高"];
  let quads = ["第1象限", "第2象限", "第3象限", "第4象限"];
  const points = [];

  for (const rawLine of lines) {
    const line = cleanText(rawLine);
    if (!line) continue;

    if (/^X:/i.test(line)) {
      const parts = line.slice(2).split("|").map(escapeQuadrantText).filter(Boolean);
      if (parts.length >= 2) xAxis = [parts[0], parts[1]];
      continue;
    }
    if (/^Y:/i.test(line)) {
      const parts = line.slice(2).split("|").map(escapeQuadrantText).filter(Boolean);
      if (parts.length >= 2) yAxis = [parts[0], parts[1]];
      continue;
    }
    if (/^Q:/i.test(line)) {
      const parts = line.slice(2).split("|").map(escapeQuadrantText);
      for (let i = 0; i < 4; i++) {
        if (parts[i]) quads[i] = parts[i];
      }
      continue;
    }

    const colonIdx = line.lastIndexOf(":");
    if (colonIdx !== -1) {
      const label = escapeQuadrantText(line.slice(0, colonIdx));
      const coords = line.slice(colonIdx + 1).split(",").map((s) => s.trim());
      if (label && coords.length >= 2) {
        const x = clamp01(coords[0], 0.5).toFixed(2);
        const y = clamp01(coords[1], 0.5).toFixed(2);
        if (points.length < LIMITS.MAX_ITEMS_PER_BLOCK) {
          points.push({ label, x, y });
        }
        continue;
      }
    }

    warnings.push(`@Q: skipped unparseable line "${line}"`);
  }

  if (points.length === 0) return null;

  const out = ["quadrantChart"];
  if (title) out.push(`  title ${escapeQuadrantText(title)}`);
  out.push(`  x-axis ${xAxis[0]} --> ${xAxis[1]}`);
  out.push(`  y-axis ${yAxis[0]} --> ${yAxis[1]}`);
  out.push(`  quadrant-1 ${quads[0]}`);
  out.push(`  quadrant-2 ${quads[1]}`);
  out.push(`  quadrant-3 ${quads[2]}`);
  out.push(`  quadrant-4 ${quads[3]}`);
  for (const p of points) {
    out.push(`  ${p.label}: [${p.x}, ${p.y}]`);
  }
  return out.join("\n");
}

const ER_CARD_MAP = {
  "1:1": "||--||",
  "1:N": "||--o{",
  "1:*": "||--o{",
  "N:1": "}o--||",
  "*:1": "}o--||",
  "N:M": "}o--o{",
  "*:*": "}o--o{",
  "1:0..1": "||--o|",
  "1:1..N": "||--|{",
};

function compileEr(lines, warnings) {
  const entities = new Map();
  const rels = [];
  let nextE = 1;

  function ensureEntity(raw) {
    const name = cleanText(raw);
    if (!name) return null;
    if (!entities.has(name)) {
      const id = isAsciiIdent(name) ? name : `E${nextE++}`;
      entities.set(name, { id, label: name });
    }
    return entities.get(name);
  }

  for (const rawLine of lines) {
    const line = cleanText(rawLine);
    if (!line) continue;
    const parts = line.split("|").map(cleanText);
    if (parts.length < 3 || !parts[0] || !parts[2]) {
      warnings.push(`@E: skipped unparseable line "${line}"`);
      continue;
    }
    if (rels.length >= LIMITS.MAX_ITEMS_PER_BLOCK) break;
    const eA = ensureEntity(parts[0]);
    const cardKey = parts[1].toUpperCase();
    const op = ER_CARD_MAP[cardKey] || "||--o{";
    const eB = ensureEntity(parts[2]);
    const label = escapeMermaidQuoted(parts[3] || "relates");
    rels.push({ fromId: eA.id, op, toId: eB.id, label });
  }

  if (rels.length === 0) return null;

  const out = ["erDiagram"];
  for (const ent of entities.values()) {
    if (ent.id !== ent.label) {
      out.push(`  ${ent.id}["${escapeMermaidQuoted(ent.label)}"]`);
    }
  }
  for (const r of rels) {
    out.push(`  ${r.fromId} ${r.op} ${r.toId} : "${r.label}"`);
  }
  return out.join("\n");
}

function compileMindmap(lines, warnings) {
  const entries = [];
  for (const rawLine of lines) {
    if (!rawLine || !rawLine.trim()) continue;
    const expanded = rawLine.replace(/\t/g, "  ");
    const leadingSpaces = expanded.match(/^ */)[0].length;
    const text = sanitizeMindmapNode(expanded.trim());
    if (!text) continue;
    entries.push({ spaces: leadingSpaces, text });
    if (entries.length >= LIMITS.MAX_ITEMS_PER_BLOCK) break;
  }

  if (entries.length === 0) return null;

  const out = ["mindmap"];
  out.push(`  root(("${escapeMermaidQuoted(entries[0].text)}"))`);

  const spaceStack = [entries[0].spaces];
  for (let i = 1; i < entries.length; i++) {
    const { spaces, text } = entries[i];
    while (spaceStack.length > 1 && spaces <= spaceStack[spaceStack.length - 1]) {
      spaceStack.pop();
    }
    if (spaceStack.length < LIMITS.MAX_MINDMAP_DEPTH) {
      spaceStack.push(spaces);
    }
    const depth = spaceStack.length - 1;
    const indent = "  ".repeat(depth + 1);
    out.push(`${indent}${text}`);
  }

  return out.join("\n");
}

function compileGantt(lines, title, warnings) {
  const out = [
    "gantt",
    `  title ${escapeMermaidPlain(title) || "スケジュール"}`,
    "  dateFormat YYYY-MM-DD",
    "  axisFormat %m/%d",
  ];

  let sectionCount = 0;
  let taskCount = 0;
  let lastTaskId = null;

  for (const rawLine of lines) {
    const line = cleanText(rawLine);
    if (!line) continue;

    if (line.startsWith("[") && line.endsWith("]") && line.length > 2) {
      if (sectionCount >= LIMITS.MAX_GANTT_SECTIONS) {
        warnings.push(`@G: section limit (${LIMITS.MAX_GANTT_SECTIONS}) exceeded`);
        continue;
      }
      const sec = escapeMermaidPlain(line.slice(1, -1));
      if (sec) {
        out.push(`  section ${sec}`);
        sectionCount++;
      }
      continue;
    }

    const colonIdx = line.lastIndexOf(":");
    if (colonIdx === -1) {
      warnings.push(`@G: skipped unparseable line "${line}"`);
      continue;
    }
    if (taskCount >= LIMITS.MAX_ITEMS_PER_BLOCK) break;

    const name = escapeMermaidPlain(line.slice(0, colonIdx));
    const specRaw = cleanText(line.slice(colonIdx + 1));
    if (!name || !specRaw) continue;

    const taskId = `t${++taskCount}`;
    const specParts = specRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (specParts.length >= 2 && /^\d{4}-\d{2}-\d{2}$/.test(specParts[0])) {
      const dur = /^\d+[dhwm]$/.test(specParts[1]) ? specParts[1] : "1d";
      out.push(`  ${name} :${taskId}, ${specParts[0]}, ${dur}`);
    } else {
      const dur = /^\d+[dhwm]$/.test(specParts[0]) ? specParts[0] : "1d";
      const anchor = lastTaskId ? `after ${lastTaskId}` : "2026-01-01";
      out.push(`  ${name} :${taskId}, ${anchor}, ${dur}`);
    }
    lastTaskId = taskId;
  }

  if (taskCount === 0) return null;
  return out.join("\n");
}

function compileTable(lines, warnings) {
  const rows = [];
  for (const rawLine of lines) {
    const line = cleanText(rawLine);
    if (!line || !line.includes("|")) continue;
    const cells = line.split("|").map(escapeMarkdownCell);
    if (cells.length > 2 && cells[0] === "" && cells[cells.length - 1] === "") {
      cells.shift();
      cells.pop();
    }
    if (cells.length < 2) continue;
    rows.push(cells);
    if (rows.length >= LIMITS.MAX_TABLE_ROWS + 1) {
      warnings.push(`@B: table row limit (${LIMITS.MAX_TABLE_ROWS}) reached`);
      break;
    }
  }

  if (rows.length < 2) return null;

  const colCount = Math.min(LIMITS.MAX_TABLE_COLS, rows[0].length);
  const normalize = (row) => {
    const fixed = row.slice(0, colCount);
    while (fixed.length < colCount) fixed.push("");
    return `| ${fixed.join(" | ")} |`;
  };

  const out = [
    normalize(rows[0]),
    `| ${Array(colCount).fill("---").join(" | ")} |`,
  ];
  for (let i = 1; i < rows.length; i++) {
    out.push(normalize(rows[i]));
  }
  return out.join("\n");
}

function compileBlock(block, opts, warnings) {
  const { kind, title, lines } = block;
  let content = null;
  let format = "mermaid";

  switch (kind) {
    case "F":
      content = compileFlowchart(lines, opts, warnings);
      break;
    case "S":
      content = compileSequence(lines, warnings);
      break;
    case "T":
      content = compileState(lines, warnings);
      break;
    case "C":
      content = compileClass(lines, warnings);
      break;
    case "Q":
      content = compileQuadrant(lines, title, warnings);
      break;
    case "E":
      content = compileEr(lines, warnings);
      break;
    case "M":
      content = compileMindmap(lines, warnings);
      break;
    case "G":
      content = compileGantt(lines, title, warnings);
      break;
    case "B":
      content = compileTable(lines, warnings);
      format = "table";
      break;
    default:
      warnings.push(`Unknown block kind: @${kind}`);
      return null;
  }

  if (!content) {
    warnings.push(`@${kind} (${title || "untitled"}): produced empty output, omitted`);
    return null;
  }

  if (format === "mermaid") {
    const initLine = buildInitDirective(kind, opts);
    if (initLine) {
      content = `${initLine}\n${content}`;
    }
  }

  const markdown =
    format === "mermaid"
      ? `${title ? `### ${title}\n\n` : ""}\`\`\`mermaid\n${content}\n\`\`\``
      : `${title ? `### ${title}\n\n` : ""}${content}`;

  return { kind, title, format, content, markdown };
}

/**
 * Compile a complete syki-dsl v1 string into structured blocks and rendered Markdown.
 * @param {string} dslText
 * @param {{ flowDirection?: "TD"|"TB"|"LR"|"RL"|"BT", theme?: "default"|"light"|"dark"|"high-contrast"|"business"|"monochrome", layout?: "dagre"|"elk", curve?: "basis"|"linear"|"step" }} [options]
 */
function compileSykiDsl(dslText, options) {
  const opts = normalizeOptions(options);
  const warnings = [];
  const rawBlocks = [];
  let current = null;
  let truncatedBlocks = false;

  const normalized = String(dslText || "").replace(/\r\n?/g, "\n");
  for (const rawLine of normalized.split("\n")) {
    const trimmed = rawLine.trim();
    if (FENCE_RE.test(trimmed)) continue;

    const headerMatch = trimmed.match(HEADER_RE);
    if (headerMatch) {
      if (rawBlocks.length >= LIMITS.MAX_BLOCKS) {
        truncatedBlocks = true;
        current = null;
        continue;
      }
      current = {
        kind: headerMatch[1],
        title: cleanText(headerMatch[2] || ""),
        lines: [],
      };
      rawBlocks.push(current);
      continue;
    }

    if (current) {
      current.lines.push(rawLine);
    }
  }

  if (truncatedBlocks) {
    warnings.push(`Block limit (${LIMITS.MAX_BLOCKS}) exceeded; extra blocks ignored`);
  }

  const blocks = [];
  for (const rb of rawBlocks) {
    const compiled = compileBlock(rb, opts, warnings);
    if (compiled) blocks.push(compiled);
  }

  const markdown = blocks.map((b) => b.markdown).join("\n\n");
  return { blocks, markdown, warnings, truncatedBlocks, options: opts };
}

/**
 * Streaming line-by-line parser for real-time UI rendering during CPU generation.
 */
class SykiDslStreamParser {
  constructor(onBlock, options) {
    this.onBlock = onBlock;
    this.opts = normalizeOptions(options);
    this.buffer = "";
    this.current = null;
    this.emittedCount = 0;
    this.warnings = [];
  }

  pushChunk(chunk) {
    this.buffer += String(chunk || "").replace(/\r\n?/g, "\n");
    let nl;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this._processLine(line);
    }
  }

  flush() {
    if (this.buffer.length > 0) {
      this._processLine(this.buffer);
      this.buffer = "";
    }
    this._emitCurrent();
  }

  _emitCurrent() {
    if (!this.current) return;
    const compiled = compileBlock(this.current, this.opts, this.warnings);
    this.current = null;
    if (compiled && typeof this.onBlock === "function") {
      this.onBlock(compiled);
    }
  }

  _processLine(rawLine) {
    const trimmed = rawLine.trim();
    if (FENCE_RE.test(trimmed)) return;

    const headerMatch = trimmed.match(HEADER_RE);
    if (headerMatch) {
      this._emitCurrent();
      if (this.emittedCount >= LIMITS.MAX_BLOCKS) {
        this.current = null;
        return;
      }
      this.emittedCount++;
      this.current = {
        kind: headerMatch[1],
        title: cleanText(headerMatch[2] || ""),
        lines: [],
      };
      return;
    }

    if (this.current) {
      this.current.lines.push(rawLine);
    }
  }
}

const SykiDslApi = { LIMITS, THEME_PRESETS, compileSykiDsl, SykiDslStreamParser };
if (typeof module !== "undefined" && module.exports) {
  module.exports = SykiDslApi;
}
if (typeof globalThis !== "undefined") {
  globalThis.SykiDsl = SykiDslApi;
}
