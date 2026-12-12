// syki::diagram — Local syki-diagram (syki-dsl v1) forced routing & compiler bridge.
// Loaded lazily with AI / editorTools features (0ms startup cost).
(function (global) {
  'use strict';

  const SYKI_DIAGRAM_PROVIDER = 'syki-diagram';
  const SYKI_DIAGRAM_BASE_URL = 'syki-diagram://local';
  const SYKI_DIAGRAM_MODEL = 'syki-diagram';
  const SYKI_DIAGRAM_TEMPERATURE = 0.0;
  const SYKI_DIAGRAM_MAX_TOKENS = 600;
  const SYKI_DIAGRAM_SYSTEM_PROMPT =
    'あなたは文書構造化専用モデルです。入力文書の内容に応じて最適な図・表を1〜4個選び、syki-dsl v1形式(@F/@S/@T/@C/@Q/@E/@M/@G/@B)のみを出力してください。説明文やコードフェンスは不要です。';

  const FLOW_DIRECTIONS = ['auto', 'TD', 'LR'];

  function normalizeFlowDirection(value) {
    const v = String(value || '').trim().toUpperCase();
    if (v === 'TD' || v === 'TB') return 'TD';
    if (v === 'LR') return 'LR';
    return 'auto';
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

  /**
   * Compiles raw `syki-diagram` (syki-dsl v1) output into valid Markdown containing
   * ```mermaid``` diagram blocks and Markdown tables.
   */
  function compileOutput(rawOutput, options) {
    const opts = options || {};
    const cleaned = stripDslFences(rawOutput);
    if (!cleaned) {
      return { ok: false, markdown: '', blocks: [], warnings: ['empty_output'] };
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
        markdown: cleaned,
        blocks: [],
        warnings: ['passthrough_mermaid']
      };
    }

    return {
      ok: false,
      markdown: cleaned,
      blocks: [],
      warnings: ['compile_no_blocks']
    };
  }

  function detectFlowDirection(mermaidSrc) {
    const text = String(mermaidSrc || '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    let inFrontmatter = false;
    for (let i = 0; i < lines.length; i++) {
      const tr = lines[i].trim();
      if (!tr) continue;
      if (i === 0 && tr === '---') {
        inFrontmatter = true;
        continue;
      }
      if (inFrontmatter) {
        if (tr === '---') inFrontmatter = false;
        continue;
      }
      if (tr.startsWith('%%')) continue;
      const m = /^(?:flowchart|graph)\s+(TB|TD|BT|RL|LR)\b/i.exec(tr);
      if (m) {
        const d = m[1].toUpperCase();
        return (d === 'TB' || d === 'TD') ? 'TD' : d;
      }
      if (/^(?:flowchart|graph)\s*$/i.test(tr)) {
        return 'TD';
      }
      return null;
    }
    return null;
  }

  function rewriteFlowDirection(mermaidSrc, direction) {
    const dir = normalizeFlowDirection(direction);
    if (dir === 'auto') return String(mermaidSrc || '');
    const text = String(mermaidSrc || '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    let inFrontmatter = false;
    for (let i = 0; i < lines.length; i++) {
      const tr = lines[i].trim();
      if (!tr) continue;
      if (i === 0 && tr === '---') {
        inFrontmatter = true;
        continue;
      }
      if (inFrontmatter) {
        if (tr === '---') inFrontmatter = false;
        continue;
      }
      if (tr.startsWith('%%')) continue;
      if (/^(flowchart|graph)(\s+(?:TB|TD|BT|RL|LR))?\b/i.test(tr)) {
        lines[i] = lines[i].replace(
          /^([ \t]*)(flowchart|graph)(?:[ \t]+(?:TB|TD|BT|RL|LR))?/i,
          '$1$2 ' + dir
        );
        return lines.join('\n');
      }
      break;
    }
    return text;
  }

  const api = {
    SYKI_DIAGRAM_PROVIDER,
    SYKI_DIAGRAM_BASE_URL,
    SYKI_DIAGRAM_MODEL,
    SYKI_DIAGRAM_TEMPERATURE,
    SYKI_DIAGRAM_MAX_TOKENS,
    SYKI_DIAGRAM_SYSTEM_PROMPT,
    FLOW_DIRECTIONS,
    normalizeFlowDirection,
    isEnabled,
    buildForcedConfig,
    buildDiagramDocumentInput,
    buildExecutionPlan,
    stripDslFences,
    compileOutput,
    detectFlowDirection,
    rewriteFlowDirection
  };

  global.SykiDiagram = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
