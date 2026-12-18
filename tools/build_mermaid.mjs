#!/usr/bin/env node
/**
 * Reproducible builder for Syki's trimmed offline Mermaid bundle (`frontend/vendor/mermaid.min.js`).
 *
 * Usage:
 *   # Option A: point to a directory where mermaid@10.9.0 and esbuild are installed:
 *   node tools/build_mermaid.mjs --deps-dir /tmp/mermaid-build
 *
 *   # Option B: auto-install mermaid@10.9.0 + esbuild in a temporary directory and build:
 *   node tools/build_mermaid.mjs --install
 *
 * Kept diagram engines (100% offline):
 *   - flowchart / graph (v1 & v2, dagre layout)
 *   - sequenceDiagram
 *   - classDiagram (v1 & v2)
 *   - stateDiagram / stateDiagram-v2
 *   - erDiagram
 *   - pie
 *   - timeline
 *   - mindmap (using a lightweight deterministic radial/tree layout shim instead of cytoscape)
 *
 * Trimmed engines (replaced with clear unsupported-diagram error stubs):
 *   - cytoscape & cytoscape-cose-bilkent (replaced by lightweight tree layout shim)
 *   - embedded katex (delegated to Syki's own window.katex)
 *   - flowchart-elk, sankey-beta, quadrantChart, xychart-beta, block-beta,
 *     gitGraph, gantt, C4, requirementDiagram, journey, info
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MERMAID_VERSION = '10.9.0';
export const DOMPURIFY_VERSION = '3.0.9';
export const ESBUILD_VERSION = '0.24.2';

export const TRIMMED_DIAGRAMS = {
  sankeyDiagram: 'sankey-beta',
  quadrantDiagram: 'quadrantChart',
  xychartDiagram: 'xychart-beta',
  blockDiagram: 'block-beta',
  gitGraphDiagram: 'gitGraph',
  ganttDiagram: 'gantt',
  c4Diagram: 'C4',
  requirementDiagram: 'requirementDiagram',
  journeyDiagram: 'journey',
  infoDiagram: 'info',
  'flowchart-elk-definition': 'flowchart-elk',
};

const CYTOSCAPE_SHIM_SOURCE = `
function makeCy() {
  const nodeList = [];
  const nodeMap = new Map();
  const edgeList = [];
  return {
    add(el) {
      if (el.group === 'nodes') {
        const pos = { x: 0, y: 0 };
        const n = {
          _data: el.data || {},
          _pos: pos,
          data(k) { return k === undefined ? this._data : this._data[k]; },
          position() { return this._pos; },
        };
        nodeList.push(n);
        nodeMap.set(String(n._data.id), n);
      } else if (el.group === 'edges') {
        const e = {
          _data: el.data || {},
          data(k) { return k === undefined ? this._data : this._data[k]; },
          0: { _private: { bodyBounds: true, rscratch: { startX: 0, startY: 0, midX: 0, midY: 0, endX: 0, endY: 0 } } },
        };
        edgeList.push(e);
      }
    },
    nodes() { return nodeList; },
    edges() { return edgeList; },
    layout() {
      return {
        run() {
          const children = new Map();
          const hasParent = new Set();
          for (const e of edgeList) {
            const s = String(e._data.source);
            const t = String(e._data.target);
            if (!children.has(s)) children.set(s, []);
            children.get(s).push(t);
            hasParent.add(t);
          }
          const roots = nodeList.filter((n) => !hasParent.has(String(n._data.id)));
          const root = roots[0] || nodeList[0];
          if (!root) return;
          const vGap = 24;
          const hGap = 56;
          const dims = (id) => {
            const n = nodeMap.get(id);
            if (!n) return { w: 100, h: 40 };
            const d = typeof n.layoutDimensions === 'function'
              ? n.layoutDimensions()
              : { w: n._data.width || 100, h: n._data.height || 40 };
            return { w: Math.max(40, d.w || 100), h: Math.max(28, d.h || 40) };
          };
          const subH = new Map();
          const measure = (id) => {
            const d = dims(id);
            const ch = children.get(id) || [];
            if (!ch.length) {
              subH.set(id, d.h);
              return d.h;
            }
            let total = 0;
            for (let i = 0; i < ch.length; i++) {
              if (i > 0) total += vGap;
              total += measure(ch[i]);
            }
            const h = Math.max(d.h, total);
            subH.set(id, h);
            return h;
          };
          const place = (id, x, yCenter, dir) => {
            const n = nodeMap.get(id);
            if (!n) return;
            const d = dims(id);
            n._pos.x = x;
            n._pos.y = yCenter;
            const ch = children.get(id) || [];
            if (!ch.length) return;
            const total = ch.reduce((acc, c, i) => acc + (i ? vGap : 0) + (subH.get(c) || 40), 0);
            let curY = yCenter - total / 2;
            for (const c of ch) {
              const cd = dims(c);
              const chH = subH.get(c) || cd.h;
              const cx = x + dir * (d.w / 2 + hGap + cd.w / 2);
              place(c, cx, curY + chH / 2, dir);
              curY += chH + vGap;
            }
          };
          const rootId = String(root._data.id);
          const rootKids = children.get(rootId) || [];
          const rightKids = [];
          const leftKids = [];
          rootKids.forEach((c, idx) => {
            if (idx % 2 === 0 || rootKids.length <= 2) rightKids.push(c);
            else leftKids.push(c);
          });
          for (const c of rootKids) measure(c);
          const rd = dims(rootId);
          root._pos.x = 0;
          root._pos.y = 0;
          const layoutSide = (kids, dir) => {
            if (!kids.length) return;
            const total = kids.reduce((acc, c, i) => acc + (i ? vGap : 0) + (subH.get(c) || 40), 0);
            let curY = -total / 2;
            for (const c of kids) {
              const cd = dims(c);
              const chH = subH.get(c) || cd.h;
              const cx = dir * (rd.w / 2 + hGap + cd.w / 2);
              place(c, cx, curY + chH / 2, dir);
              curY += chH + vGap;
            }
          };
          layoutSide(rightKids, 1);
          layoutSide(leftKids, -1);
          for (const e of edgeList) {
            const sn = nodeMap.get(String(e._data.source));
            const tn = nodeMap.get(String(e._data.target));
            if (sn && tn) {
              const sx = sn._pos.x;
              const sy = sn._pos.y;
              const tx = tn._pos.x;
              const ty = tn._pos.y;
              e[0]._private.rscratch = {
                startX: sx,
                startY: sy,
                midX: (sx + tx) / 2,
                midY: (sy + ty) / 2,
                endX: tx,
                endY: ty,
              };
            }
          }
        },
      };
    },
    ready(fn) {
      if (typeof fn === 'function') fn({ cy: this });
    },
  };
}
makeCy.use = function () {};
export default makeCy;
`;

const KATEX_SHIM_SOURCE = `
const katexShim = {
  renderToString(expr, opts) {
    if (typeof window !== 'undefined' && window.katex && typeof window.katex.renderToString === 'function') {
      return window.katex.renderToString(expr, opts);
    }
    return expr;
  },
};
export default katexShim;
`;

function createTrimMermaidPlugin() {
  const trimmedRegex = new RegExp(
    `^\\.\\/(${Object.keys(TRIMMED_DIAGRAMS).join('|')})-.*\\.js$`,
  );
  return {
    name: 'syki-trim-mermaid',
    setup(build) {
      build.onResolve({ filter: trimmedRegex }, (args) => {
        const key = Object.keys(TRIMMED_DIAGRAMS).find((k) => args.path.includes(k)) || args.path;
        return { path: key, namespace: 'syki-trimmed-diagram' };
      });
      build.onLoad({ filter: /.*/, namespace: 'syki-trimmed-diagram' }, (args) => {
        const label = TRIMMED_DIAGRAMS[args.path] || args.path;
        return {
          contents: `
            const msg = "Unsupported Mermaid diagram type '${label}': not included in Syki's offline bundle.";
            function fail() {
              const err = new Error(msg);
              err.sykiUnsupportedDiagram = ${JSON.stringify(label)};
              throw err;
            }
            export const diagram = {
              parser: { parser: { yy: {} }, parse: fail },
              db: { clear() {} },
              renderer: { draw: fail },
              styles: () => "",
              init: () => {},
            };
          `,
          loader: 'js',
        };
      });

      build.onResolve({ filter: /^cytoscape(-cose-bilkent)?$/ }, (args) => ({
        path: args.path,
        namespace: 'syki-cytoscape-shim',
      }));
      build.onLoad({ filter: /.*/, namespace: 'syki-cytoscape-shim' }, (args) => {
        if (args.path === 'cytoscape-cose-bilkent') {
          return { contents: 'export default function coseBilkent() {}', loader: 'js' };
        }
        return { contents: CYTOSCAPE_SHIM_SOURCE, loader: 'js' };
      });

      build.onResolve({ filter: /^katex$/ }, () => ({
        path: 'katex',
        namespace: 'syki-katex-shim',
      }));
      build.onLoad({ filter: /.*/, namespace: 'syki-katex-shim' }, () => ({
        contents: KATEX_SHIM_SOURCE,
        loader: 'js',
      }));
    },
  };
}

export async function buildTrimmedMermaid({ depsDir, outFile }) {
  const req = createRequire(path.join(depsDir, 'package.json'));
  const esbuild = req('esbuild');

  await esbuild.build({
    stdin: {
      contents: `
        import mermaid from 'mermaid/dist/mermaid.core.mjs';
        const g = typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this);
        if (g) g.mermaid = mermaid;
        if (typeof module === 'object' && module && module.exports) module.exports = mermaid;
      `,
      resolveDir: depsDir,
      loader: 'js',
    },
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2020'],
    legalComments: 'none',
    plugins: [createTrimMermaidPlugin()],
    outfile: outFile,
  });
}

function parseArgs(argv) {
  const opts = {
    depsDir: '',
    install: false,
    outFile: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--deps-dir' && argv[i + 1]) {
      opts.depsDir = path.resolve(argv[++i]);
    } else if (a === '--install') {
      opts.install = true;
    } else if (a === '--out' && argv[i + 1]) {
      opts.outFile = path.resolve(argv[++i]);
    }
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, '..');
  const opts = parseArgs(process.argv.slice(2));
  const outFile = opts.outFile || path.join(repoRoot, 'frontend', 'vendor', 'mermaid.min.js');

  let depsDir = opts.depsDir;
  let cleanupDir = '';
  if (!depsDir && opts.install) {
    cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-mermaid-build-'));
    depsDir = cleanupDir;
    fs.writeFileSync(
      path.join(depsDir, 'package.json'),
      JSON.stringify({ name: 'syki-mermaid-build', private: true }, null, 2),
    );
    execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--no-audit', '--no-fund', `mermaid@${MERMAID_VERSION}`, `dompurify@${DOMPURIFY_VERSION}`, `esbuild@${ESBUILD_VERSION}`],
      { cwd: depsDir, stdio: 'inherit' },
    );
  }
  if (!depsDir) {
    console.error('Usage: node tools/build_mermaid.mjs --deps-dir <dir> | --install [--out <file>]');
    process.exit(2);
  }
  try {
    await buildTrimmedMermaid({ depsDir, outFile });
    const size = fs.statSync(outFile).size;
    console.log(`Built trimmed Mermaid ${MERMAID_VERSION} bundle -> ${outFile} (${size} bytes)`);
  } finally {
    if (cleanupDir) {
      fs.rmSync(cleanupDir, { recursive: true, force: true });
    }
  }
}
