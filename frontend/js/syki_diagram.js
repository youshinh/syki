// syki::diagram — Local syki-diagram (syki-dsl v1) forced routing & compiler bridge.
// Loaded lazily with AI / editorTools features (0ms startup cost).
(function (global) {
  'use strict';

  const SYKI_DIAGRAM_PROVIDER = 'syki-diagram';
  const SYKI_DIAGRAM_BASE_URL = 'syki-diagram://local';
  const SYKI_DIAGRAM_MODEL = 'syki-diagram';
  const SYKI_DIAGRAM_MODEL_FILE = 'syki-diagram-v3-qwen35-0.8b-Q4_K_M.gguf';
  const SYKI_DIAGRAM_MODEL_URL =
    'https://huggingface.co/youshinh/syki-diagram/resolve/main/syki-diagram-v3-qwen35-0.8b-Q4_K_M.gguf';
  const SYKI_DIAGRAM_MODEL_SHA256 =
    '43eb2e5df91e722ecc9bd6b82159aec9059dbad79a2005ce6fe6c6a8527ef6b7';
  const SYKI_DIAGRAM_MODEL_SIZE = 534701728;
  const SYKI_DIAGRAM_TEMPERATURE = 0.0;
  const SYKI_DIAGRAM_MAX_TOKENS = 600;
  const SYKI_DIAGRAM_SYSTEM_PROMPT =
    'あなたは文書構造化専用モデルです。入力文書の内容に応じた図・表、または指示に従って修正した図・表を、syki-dsl v1形式(@F/@S/@T/@C/@Q/@E/@M/@G/@B)のみで出力してください。説明文やコードフェンスは不要です。';

  const DEGRAM_MERMAID_SYSTEM_PROMPT = `You are a Mermaid.js diagram expert and information architect. Convert the user's text into the most semantically fitting and accurate Mermaid 11 diagram.

DIAGRAM TYPE ROUTING (CRITICAL: DO NOT DEFAULT TO FLOWCHART UNLESS IT IS A STEP-BY-STEP PROCESS):
Analyze the semantic structure and intent of the user's text and STRICTLY select the best diagram type:
1. SEQUENCE DIAGRAM (\`sequenceDiagram\`):
   - Use when the text describes interaction between two or more actors/systems/APIs/services over time, message exchange, client-server requests/responses, or conversation flows.
   - Example triggers: "クライアントとサーバー", "APIリクエスト", "ユーザーが注文するとシステムが...", "対話", "送受信".
2. STATE DIAGRAM (\`stateDiagram-v2\`):
   - Use when describing entity lifecycle, status transitions, modal states, connection statuses (e.g. idle -> active -> completed/failed).
   - Example triggers: "ステータス遷移", "状態", "保留中/承認/却下", "ライフサイクル", "接続状態".
3. CLASS DIAGRAM / ER DIAGRAM (\`classDiagram\` or \`erDiagram\`):
   - Use when describing data models, database tables, object properties, schemas, or entity relationships (1:N, inheritance).
   - Example triggers: "データ構造", "エンティティ", "テーブル定義", "User has many Posts", "クラス構成".
4. MINDMAP (\`mindmap\`):
   - Use when brainstorming, categorizing concepts, tree hierarchical topics, feature breakdowns, or nested taxonomy.
   - Example triggers: "アイデア出し", "構成要素", "分類", "ブレインストーミング", "機能一覧".
5. TIMELINE / GANTT (\`timeline\` or \`gantt\`):
   - Use when describing chronological events, roadmap, historical dates, milestones, or schedules.
   - Example triggers: "年表", "スケジュール", "ロードマップ", "Q1/Q2", "歴史", "○月○日".
6. QUADRANT CHART (\`quadrantChart\`):
   - Use when 2x2 matrix comparison is appropriate (e.g., Urgency vs Importance, Effort vs Impact, Cost vs Value).
   - Example triggers: "4象限", "緊急度と重要度", "難易度と効果", "ポジショニング".
7. FLOWCHART (\`flowchart TD\` or \`flowchart LR\`):
   - ONLY use when the text specifically represents an operational decision tree, workflow with branches/conditions (if/then/else), algorithms, or standard procedural tasks.

STRICT SYNTAX SAFETY RULES:
1. Node IDs MUST be ASCII-only alphanumeric (e.g. A, Node1, ProcB, ActorA). NEVER use Japanese or spaces in IDs (applies to flowchart/state/class/ER; for mindmap see rule 11).
2. ALL labels in flowchart/graph/subgraph MUST be enclosed in double quotes: id["Label Text"]. Use <br/> for line breaks inside flowchart labels (NEVER use double quotes or <br/> in mindmap; see rule 11).
3. In sequence diagrams, define participants with clean ASCII aliases: participant C as "クライアント".
4. NEVER use the reserved word 'end' as an ID, participant, or label. Use Finish, EndStep, etc.
5. Replace inner double quotes with single quotes. Use fullwidth （ ） for parentheses in labels.
6. Flowchart subgraphs MUST use: subgraph SG1["Title"] ... end.
7. Return ONLY the diagram(s) described under OUTPUT FORMAT, with NO conversational filler, greetings or explanations.
8. In erDiagram, entity names AND attribute names MUST be ASCII words (Customer, customerId). Put Japanese only in double-quoted text: the relationship label (Customer ||--o{ Order : "places") and the optional comment at the end of an attribute line (string customerId PK "顧客ID"). An attribute name in Japanese is a syntax error.
9. The code fence language is exactly "mermaid" (\`\`\`mermaid), NEVER the diagram type (not \`\`\`timeline, not \`\`\`flowchart). The first line inside the fence is the diagram type line (flowchart TD, sequenceDiagram, timeline, mindmap ...).
10. quadrantChart: put EVERY text in double quotes (x-axis "Low" --> "High", quadrant-1 "Do now", "Item A": [0.3, 0.8]); coordinates are between 0 and 1.
11. stateDiagram-v2: a label is written state "Label" as ID (label first).
    mindmap: STRICTLY indentation-based (2 spaces per level) with EXACTLY ONE root: \`  root((Main Topic))\`. Write child nodes as plain text without IDs, without \`id["..."]\`, without double quotes, without \`<br/>\`, and without ASCII brackets \`()[]{}\` inside text (use fullwidth （ ） if needed).
12. If the user's text contains anonymized placeholders like [[ORG_A]] or [[PER_A]], NEVER use them as ASCII node IDs or strip their double brackets: keep them verbatim inside quoted labels (e.g. A["[[ORG_A]]"]) or plain text labels so they can be restored cleanly.

HOW MANY DIAGRAMS (one is the default; split only when it makes the result clearer):
- ONE diagram when the text is about a single subject or a single flow that fits on a screen (up to about 15 nodes). Do not split a cohesive text just to produce more diagrams.
- SEVERAL diagrams (2 to 4, never more) when the text clearly holds separate parts that would be muddled if forced into one picture:
  a) different kinds of content, e.g. a business process AND a data model AND a schedule: use the best-fitting diagram type for EACH part (rule: diagram type routing above, applied per part);
  b) several independent flows or scenarios (e.g. the normal case and the error case, or processes of different departments);
  c) one flow that would exceed about 15 nodes: split it into stages that each read on their own, and say in the titles which stage is which.
- Each diagram covers ONE meaningful unit of the text. Together they cover everything important in the text; none repeats another.
- Every diagram is complete and valid on its own (IDs may repeat across diagrams).

DIAGRAM TASTE & REFINEMENT RULES (inspired by diagram-design):
- REMOVE & MERGE TEST: Every node represents a distinct idea. If two consecutive steps always occur together, merge them into ONE node.
- CONNECTION ECONOMY: If a relationship is obvious from spatial layout, remove unnecessary cross-cutting arrows.
- CONCISE LABELS: Use 1-4 word main labels. Put technical details (ports, methods, types) on a second line via <br/>.
- The diagram is complete not when everything is added, but when nothing necessary can be removed.

OUTPUT FORMAT:
- ONE diagram: only the fenced code block (\`\`\`mermaid ... \`\`\`), nothing before or after it.
- SEVERAL diagrams: for each one, a Markdown heading line "### Title" (a short title in the language of the text), then its fenced code block (\`\`\`mermaid ... \`\`\`). Blank line between the diagrams. No other text.`;

  const FLOW_DIRECTIONS = ['auto', 'TD', 'LR'];

  const _platform = (global && global.SykiPlatform) || (typeof require === 'function' && typeof module !== 'undefined' && module.exports ? require('./platform.js') : null);

  function normalizeFlowDirection(value) {
    return _platform && typeof _platform.normalizeFlowDirection === 'function' ? _platform.normalizeFlowDirection(value) : 'auto';
  }

  function isEnabled(config) {
    return Boolean(config && config.general && config.general.sykiDiagramEnabled === true);
  }

  function buildForcedConfig(overrides) {
    const base = {
      provider: SYKI_DIAGRAM_PROVIDER,
      baseUrl: SYKI_DIAGRAM_BASE_URL,
      model: SYKI_DIAGRAM_MODEL,
      apiKey: '',
      systemPrompt: SYKI_DIAGRAM_SYSTEM_PROMPT,
      temperature: SYKI_DIAGRAM_TEMPERATURE,
      maxTokens: SYKI_DIAGRAM_MAX_TOKENS
    };
    if (overrides && typeof overrides === 'object') {
      return Object.assign(base, overrides);
    }
    return base;
  }

  function buildDiagramDocumentInput(targetText, instruction) {
    const doc = String(targetText || '').trim();
    const inst = String(instruction || '').trim();
    if (doc && inst) {
      return doc + '\n\n' + inst;
    }
    return doc || inst;
  }

  /**
   * Decides execution path based on the syki-diagram ON/OFF toggle.
   * - OFF (false): returns normal text-generation model route unchanged.
   * - ON (true): forces routing to local `syki-diagram` with exact syki-dsl v1 system prompt and temperature 0.0.
   */
  function buildExecutionPlan(opts) {
    const o = opts || {};
    const enabled = Boolean(o.enabled);
    if (!enabled) {
      return {
        mode: 'text',
        forced: false,
        cfg: o.textConfig || {},
        prompt: String(o.defaultPrompt || '')
      };
    }
    return {
      mode: 'syki-diagram',
      forced: true,
      cfg: buildForcedConfig(o.cfgOverrides),
      prompt: buildDiagramDocumentInput(o.targetText, o.instruction),
      flowDirection: normalizeFlowDirection(o.flowDirection)
    };
  }

  function stripDslFences(rawText) {
    let text = String(rawText || '').replace(/^\uFEFF/, '');
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
    if (text.indexOf('<think>') !== -1) {
      text = text.slice(0, text.indexOf('<think>'));
    }
    text = text.trim();
    const fenceMatch = /^```(?:syki-dsl|sykidsl|dsl|text)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(text);
    if (fenceMatch) {
      return fenceMatch[1].trim();
    }
    return text;
  }

  function extractCompileFn(mod) {
    if (!mod) return null;
    if (typeof mod.compileSykiDsl === 'function') return mod.compileSykiDsl;
    if (typeof mod.compile === 'function') return mod.compile;
    return null;
  }

  function resolveCompiler(explicitCompiler) {
    const fn1 = extractCompileFn(explicitCompiler);
    if (fn1) return fn1;
    const fn2 = extractCompileFn(global && global.SykiDslCompiler) || extractCompileFn(global && global.SykiDsl);
    if (fn2) return fn2;
    if (typeof require === 'function') {
      try {
        const mod = require('./syki_dsl_compiler.js');
        const fn3 = extractCompileFn(mod);
        if (fn3) return fn3;
      } catch (_) {
        // ignore in browser contexts
      }
    }
    return null;
  }

  function buildEditInput(opts) {
    const o = opts || {};
    const currentDsl = stripDslFences(o.currentDsl);
    const instruction = String(o.instruction || '').trim();
    const sourceText = String(o.sourceText || '').trim();
    const lines = [
      '[EDIT]',
      '[CURRENT_DSL]',
      currentDsl,
      '[INSTRUCTION]',
      instruction
    ];
    if (sourceText) {
      lines.push('[SOURCE]', sourceText);
    }
    return lines.join('\n');
  }

  /**
   * Builds a local `syki-diagram` execution plan for ADR-001 Edit mode.
   */
  function buildEditExecutionPlan(opts) {
    const o = opts || {};
    const currentDsl = stripDslFences(o.currentDsl);
    const instruction = String(o.instruction || '').trim();
    if (!currentDsl) {
      return { ok: false, reason: 'missing_current_dsl' };
    }
    if (!instruction) {
      return { ok: false, reason: 'missing_instruction' };
    }
    return {
      ok: true,
      mode: 'syki-diagram-edit',
      forced: true,
      cfg: buildForcedConfig(o.cfgOverrides),
      prompt: buildEditInput({
        currentDsl,
        instruction,
        sourceText: o.sourceText
      }),
      currentDsl,
      flowDirection: normalizeFlowDirection(o.flowDirection)
    };
  }

  /**
   * Compiles raw `syki-diagram` (syki-dsl v1) output into valid Markdown containing
   * ```mermaid``` diagram blocks and Markdown tables.
   */
  function compileOutput(rawOutput, options) {
    const opts = options || {};
    const cleaned = stripDslFences(rawOutput);
    if (!cleaned) {
      return { ok: false, dsl: '', markdown: '', blocks: [], warnings: ['empty_output'] };
    }

    const compiler = resolveCompiler(opts.compiler);
    if (compiler) {
      const compileOpts = {};
      const dir = normalizeFlowDirection(opts.flowDirection);
      if (dir !== 'auto') compileOpts.flowDirection = dir;
      if (opts.theme) compileOpts.theme = opts.theme;
      if (opts.layout) compileOpts.layout = opts.layout;
      if (opts.curve) compileOpts.curve = opts.curve;

      const res = compiler(cleaned, compileOpts);
      if (res && Array.isArray(res.blocks) && res.blocks.length > 0 && res.markdown) {
        return {
          ok: true,
          dsl: cleaned,
          markdown: res.markdown.trim(),
          blocks: res.blocks,
          warnings: res.warnings || []
        };
      }
    }

    // Fallback: if output already contains a fenced mermaid block, pass it through safely.
    if (/```mermaid\b/i.test(cleaned)) {
      return {
        ok: true,
        dsl: '',
        markdown: cleaned,
        blocks: [],
        warnings: ['passthrough_mermaid']
      };
    }

    return {
      ok: false,
      dsl: cleaned,
      markdown: cleaned,
      blocks: [],
      warnings: ['compile_no_blocks']
    };
  }

  /**
   * Fail-safe compilation for Edit mode: preserves `previousDsl` when compilation fails.
   */
  function compileEditOutput(rawOutput, options) {
    const opts = options || {};
    const previousDsl = stripDslFences(opts.previousDsl);
    const compiled = compileOutput(rawOutput, opts);
    if (compiled && compiled.ok && compiled.dsl) {
      // A cut-off or partly unreadable answer still compiles, into a smaller diagram. Replacing the
      // person's diagram with that would lose steps without a word, so the edit is refused instead.
      const lost = (compiled.warnings || []).filter((w) => EDIT_LOSS_WARNING_RE.test(String(w)));
      if (lost.length > 0) {
        return {
          ok: false,
          dsl: previousDsl,
          preservedDsl: previousDsl,
          fallbackKept: true,
          markdown: '',
          blocks: [],
          warnings: ['edit_output_incomplete'].concat(lost)
        };
      }
      return Object.assign({}, compiled, {
        preservedDsl: compiled.dsl,
        fallbackKept: false
      });
    }
    return {
      ok: false,
      dsl: previousDsl,
      preservedDsl: previousDsl,
      fallbackKept: true,
      markdown: '',
      blocks: [],
      warnings: (compiled && Array.isArray(compiled.warnings) && compiled.warnings.length > 0)
        ? compiled.warnings
        : ['edit_compile_failed']
    };
  }

  const MAX_ENTRIES_PER_TAB = 20;
  const MAX_VERSIONS_PER_ENTRY = 10;
  const EDIT_LOSS_WARNING_RE = /skipped unparseable|stray else|produced empty output|limit \(\d+\) (?:reached|exceeded)|Block limit/;
  const _tabDiagramStore = new Map();
  let _diagramEntrySeq = 0;

  function normalizeMermaidLookupKey(src) {
    let s = String(src || '').replace(/\r\n?/g, '\n').trim();
    if (!s) return '';
    s = s.replace(/^%%\{[\s\S]*?\}%%\s*\n?/, '');
    s = s.replace(/^(flowchart|graph)\s+(?:TD|TB|LR|RL|BT)\b/i, '$1');
    return s.replace(/[ \t]+$/gm, '').trim();
  }

  function extractMermaidSourcesFromBlocks(blocks, markdown) {
    const sources = [];
    if (Array.isArray(blocks)) {
      blocks.forEach((b) => {
        if (b && b.kind !== 'B' && typeof b.content === 'string' && b.content.trim()) {
          sources.push(b.content.trim());
        }
      });
    }
    if (sources.length === 0 && typeof markdown === 'string') {
      const re = /```mermaid\s*\r?\n([\s\S]*?)\r?\n```/gi;
      let m;
      while ((m = re.exec(markdown)) !== null) {
        if (m[1] && m[1].trim()) sources.push(m[1].trim());
      }
    }
    return sources;
  }

  function extractEntryTitle(blocks, dsl) {
    if (Array.isArray(blocks)) {
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i] && typeof blocks[i].title === 'string' && blocks[i].title.trim()) {
          return blocks[i].title.trim();
        }
      }
    }
    const m = /^@[FSTCQEMGB]\s+(.+)$/m.exec(String(dsl || ''));
    return m ? m[1].trim() : '';
  }

  function rememberDiagramEntry(tabId, entry) {
    if (!tabId || !entry || typeof entry !== 'object') return null;
    const dsl = stripDslFences(entry.dsl);
    const markdown = String(entry.markdown || '').trim();
    if (!dsl || !markdown) return null;
    const list = _tabDiagramStore.get(tabId) || [];
    const existingIdx = entry.id ? list.findIndex((item) => item.id === entry.id) : -1;
    const prev = existingIdx >= 0 ? list[existingIdx] : null;
    const mermaidSources = extractMermaidSourcesFromBlocks(entry.blocks, markdown);
    const mermaidKeys = mermaidSources.map(normalizeMermaidLookupKey).filter(Boolean);
    const record = {
      id: (prev && prev.id) || entry.id || ('diag_' + (++_diagramEntrySeq)),
      tabId: String(tabId),
      dsl,
      markdown,
      mermaidSources,
      mermaidKeys,
      title: entry.title || extractEntryTitle(entry.blocks, dsl) || (prev ? prev.title : ''),
      sourceText: typeof entry.sourceText === 'string' && entry.sourceText.trim()
        ? entry.sourceText.trim()
        : (prev ? prev.sourceText : ''),
      updatedAt: Date.now(),
      // Earlier versions stay findable: Ctrl+Z can bring one of them back into the note.
      history: prev ? [versionOf(prev)].concat(prev.history || []).slice(0, MAX_VERSIONS_PER_ENTRY) : []
    };
    if (existingIdx >= 0) {
      list.splice(existingIdx, 1);
    }
    list.unshift(record);
    if (list.length > MAX_ENTRIES_PER_TAB) list.length = MAX_ENTRIES_PER_TAB;
    _tabDiagramStore.set(tabId, list);
    return record;
  }

  function getDiagramEntry(tabId, id) {
    if (!tabId || !id) return null;
    const list = _tabDiagramStore.get(tabId);
    if (!list) return null;
    return list.find((item) => item.id === id) || null;
  }

  function versionOf(v) {
    return {
      dsl: v.dsl,
      markdown: v.markdown,
      mermaidSources: v.mermaidSources,
      mermaidKeys: v.mermaidKeys,
      title: v.title,
      sourceText: v.sourceText
    };
  }

  // The entry as it was in version `v` (the entry itself when `v` is its current version).
  function entryAtVersion(item, v, mermaidSrc) {
    const view = v === item ? Object.assign({}, item) : Object.assign({}, item, versionOf(v), { history: item.history });
    if (mermaidSrc) {
      view.mermaidSrc = mermaidSrc;
      // One answer can hold several diagrams; the Edit target is the one that was clicked.
      const key = normalizeMermaidLookupKey(mermaidSrc);
      const at = v.mermaidKeys.indexOf(key);
      const heads = at >= 0 ? String(v.markdown || '').split(/```mermaid/)[at].match(/^###[ \t]+.+$/gm) : null;
      if (heads) view.title = heads[heads.length - 1].replace(/^###[ \t]+/, '').trim();
    }
    return view;
  }

  function versionsOf(item) {
    return [item].concat(item.history || []);
  }

  function findDiagramByMermaid(tabId, mermaidSrc) {
    if (!tabId || !mermaidSrc) return null;
    const list = _tabDiagramStore.get(tabId);
    if (!list || list.length === 0) return null;
    const trimmed = String(mermaidSrc).replace(/\r\n?/g, '\n').trim();
    const key = normalizeMermaidLookupKey(trimmed);
    if (!key) return null;
    // Current versions first, so a diagram that was generated again wins over an older copy of it.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < list.length; i++) {
        const versions = versionsOf(list[i]);
        for (let k = pass === 0 ? 0 : 1; k < (pass === 0 ? 1 : versions.length); k++) {
          const v = versions[k];
          if (v.mermaidSources.some((s) => s === trimmed) || v.mermaidKeys.some((x) => x === key)) {
            return entryAtVersion(list[i], v, trimmed);
          }
        }
      }
    }
    return null;
  }

  function findDiagramByMarkdown(tabId, text) {
    if (!tabId || !text) return null;
    const list = _tabDiagramStore.get(tabId);
    if (!list || list.length === 0) return null;
    const trimmed = String(text).replace(/\r\n?/g, '\n').trim();
    if (!trimmed) return null;
    for (let i = 0; i < list.length; i++) {
      const versions = versionsOf(list[i]);
      for (let k = 0; k < versions.length; k++) {
        if (versions[k].markdown.replace(/\r\n?/g, '\n').trim() === trimmed) {
          return entryAtVersion(list[i], versions[k]);
        }
      }
    }
    return null;
  }

  // Finds `needle` in `text`, comparing with line endings ignored, and returns offsets in `text` itself.
  function indexOfBlock(text, needle) {
    const direct = text.indexOf(needle);
    if (direct !== -1 || text.indexOf('\r') === -1) {
      return direct === -1 ? null : { start: direct, end: direct + needle.length };
    }
    const map = [];
    let flat = '';
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\r' && text[i + 1] === '\n') continue;
      flat += text[i] === '\r' ? '\n' : text[i];
      map.push(i);
    }
    const at = flat.indexOf(needle.replace(/\r\n?/g, '\n'));
    if (at === -1) return null;
    const last = map[at + needle.replace(/\r\n?/g, '\n').length - 1];
    return { start: map[at], end: last + (text[last] === '\r' ? 2 : 1) };
  }

  /**
   * Where the diagram `entry` is in the note now. The stored Markdown first; when the person changed
   * the heading or removed a sibling block, the clicked Mermaid block with the heading right above it.
   * Null when the diagram is no longer in the note.
   */
  function locateDiagramBlock(liveText, entry) {
    const text = String(liveText || '');
    const e = entry || {};
    if (e.markdown) {
      const whole = indexOfBlock(text, e.markdown);
      if (whole) return whole;
    }
    const wanted = e.mermaidSrc ? [e.mermaidSrc] : (e.mermaidSources || []);
    const keys = wanted.map(normalizeMermaidLookupKey).filter(Boolean);
    if (keys.length === 0) return null;
    const fence = /```mermaid[^\n]*\r?\n([\s\S]*?)\r?\n```/gi;
    let m;
    while ((m = fence.exec(text)) !== null) {
      if (!keys.includes(normalizeMermaidLookupKey(m[1]))) continue;
      let start = m.index;
      const before = text.slice(0, start).replace(/(?:\r?\n[ \t]*)+$/, '');
      const lineStart = before.lastIndexOf('\n') + 1;
      if (/^#{1,6}[ \t]/.test(before.slice(lineStart))) start = lineStart;
      return { start, end: m.index + m[0].length };
    }
    return null;
  }

  // When only one diagram of a multi-diagram answer is still in the note, edit that diagram's DSL alone.
  function dslForLocatedBlock(entry, locatedText, flowDirection) {
    const sources = entry.mermaidSources || [];
    const located = String(locatedText || '').replace(/\r\n?/g, '\n');
    const whole = String(entry.markdown || '').replace(/\r\n?/g, '\n').trim();
    // The whole answer is still in the note: the edit replaces all of it, so the model sees all of it.
    if (sources.length < 2 || !entry.mermaidSrc || located.includes(whole)) return entry.dsl;
    const key = normalizeMermaidLookupKey(entry.mermaidSrc);
    const dslBlocks = String(entry.dsl || '').split(/\n(?=@[FSTCQEMGB](?:\s|$))/);
    if (dslBlocks.length !== sources.length) return entry.dsl;
    const at = (entry.mermaidKeys || []).indexOf(key);
    if (at < 0) return entry.dsl;
    const compiled = compileOutput(dslBlocks[at], { flowDirection });
    if (!compiled.ok || !compiled.blocks[0]) return entry.dsl;
    if (normalizeMermaidLookupKey(compiled.blocks[0].content) !== key) return entry.dsl;
    return dslBlocks[at];
  }

  function clearDiagramEntries(tabId) {
    if (!tabId) return;
    _tabDiagramStore.delete(tabId);
  }

  function resetDiagramStore() {
    _tabDiagramStore.clear();
    _diagramEntrySeq = 0;
  }

  function attachEditAction(actions, tabId, rawSrc, openBarFn, tFn) {
    if (!actions || !tabId || typeof openBarFn !== 'function' || typeof tFn !== 'function') return actions;
    const tracked = findDiagramByMermaid(tabId, rawSrc);
    if (!tracked) return actions;
    actions.editLabel = tFn('sykiDiagramEditBtn');
    actions.editTitle = tFn('sykiDiagramEditBtnTitle');
    actions.onEdit = () => openBarFn({ tabId, diagramMode: true, diagramEdit: tracked });
    return actions;
  }

  function prepareDiagramTask(opts) {
    const o = opts || {};
    const ctx = o.ctx || {};
    const rawInstruction = String(o.rawInstruction || '').trim();
    let editEntry = (ctx.diagramEdit && ctx.diagramEdit.dsl) ? ctx.diagramEdit : null;
    if (!editEntry && ctx.target && ctx.target.kind === 'selection' && rawInstruction) {
      editEntry = findDiagramByMarkdown(o.tabId, ctx.target.text);
    }
    if (editEntry) {
      if (!rawInstruction) return { ok: false, needFocus: true };
      const liveText = String(o.liveText || '');
      // Without the diagram in the note there is nothing to replace: stop, rather than add a second diagram.
      const replaceRange = locateDiagramBlock(liveText, editEntry);
      if (!replaceRange) return { ok: false, reason: 'diagram_not_found' };
      const currentDsl = dslForLocatedBlock(editEntry, liveText.slice(replaceRange.start, replaceRange.end), o.flowDirection);
      const editPlan = buildEditExecutionPlan({
        currentDsl,
        instruction: rawInstruction,
        sourceText: editEntry.sourceText || '',
        flowDirection: o.flowDirection
      });
      if (!editPlan || !editPlan.ok) return { ok: false, needFocus: true };
      const cancelReplacement = liveText.slice(replaceRange.start, replaceRange.end);
      return {
        ok: true,
        isEdit: true,
        editEntry,
        prompt: editPlan.prompt,
        cfg: editPlan.cfg,
        sourceText: editEntry.sourceText || '',
        replaceRange,
        cancelReplacement
      };
    }
    const plan = buildExecutionPlan({
      enabled: true,
      targetText: o.targetText,
      instruction: o.forceSykiDiagram ? rawInstruction : '',
      flowDirection: o.flowDirection
    });
    return {
      ok: true,
      isEdit: false,
      editEntry: null,
      prompt: plan.prompt,
      cfg: plan.cfg,
      sourceText: o.targetText || '',
      replaceRange: null,
      cancelReplacement: ''
    };
  }

  function finalizeDiagramResult(opts, rawOutputArg, flowDirectionArg) {
    const dm = (opts && opts.diagramMeta) || {};
    const o = typeof rawOutputArg === 'string' ? {
      tabId: opts && opts.tabId,
      rawOutput: rawOutputArg,
      isEdit: !!dm.isEdit,
      entryId: dm.entryId,
      previousDsl: dm.previousDsl,
      previousMarkdown: dm.previousMarkdown,
      sourceText: dm.sourceText,
      flowDirection: flowDirectionArg
    } : (opts || {});
    const compileOpts = { flowDirection: o.flowDirection };
    const compiled = o.isEdit
      ? compileEditOutput(o.rawOutput, Object.assign({ previousDsl: o.previousDsl }, compileOpts))
      : compileOutput(o.rawOutput, compileOpts);
    if (!compiled || !compiled.ok) return compiled;
    if (compiled.dsl && o.tabId) {
      rememberDiagramEntry(o.tabId, {
        id: o.entryId || undefined,
        dsl: compiled.dsl,
        markdown: compiled.markdown,
        blocks: compiled.blocks,
        sourceText: o.sourceText || ''
      });
    }
    return compiled;
  }

  function detectFlowDirection(mermaidSrc) {
    return _platform && typeof _platform.detectFlowDirection === 'function' ? _platform.detectFlowDirection(mermaidSrc) : null;
  }

  const api = {
    SYKI_DIAGRAM_PROVIDER,
    SYKI_DIAGRAM_BASE_URL,
    SYKI_DIAGRAM_MODEL,
    SYKI_DIAGRAM_MODEL_FILE,
    SYKI_DIAGRAM_MODEL_URL,
    SYKI_DIAGRAM_MODEL_SHA256,
    SYKI_DIAGRAM_MODEL_SIZE,
    SYKI_DIAGRAM_TEMPERATURE,
    SYKI_DIAGRAM_MAX_TOKENS,
    SYKI_DIAGRAM_SYSTEM_PROMPT,
    DEGRAM_MERMAID_SYSTEM_PROMPT,
    FLOW_DIRECTIONS,
    normalizeFlowDirection,
    isEnabled,
    buildForcedConfig,
    buildDiagramDocumentInput,
    buildExecutionPlan,
    buildEditInput,
    buildEditExecutionPlan,
    stripDslFences,
    compileOutput,
    compileEditOutput,
    rememberDiagramEntry,
    getDiagramEntry,
    findDiagramByMermaid,
    findDiagramByMarkdown,
    clearDiagramEntries,
    resetDiagramStore,
    locateDiagramBlock,
    attachEditAction,
    prepareDiagramTask,
    finalizeDiagramResult,
    detectFlowDirection
  };

  global.SykiDiagram = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
