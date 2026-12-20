// Static HTTP server for syki headless-Edge smoke & acceptance evaluations.
// Serves frontend/ untouched and injects window.__DOCSHOT_BOOT + /__eval/mock.js into "/" in memory.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBoot } from './demo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '..', '..');
const FRONTEND = path.join(REPO, 'frontend');
const MOCK_JS = path.join(HERE, 'mock_backend.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
};

function demoDiagramSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270">
<rect width="480" height="270" fill="#f4f3ef"/>
<rect x="24" y="96" width="120" height="78" rx="10" fill="#fff" stroke="#556b2f" stroke-width="3"/>
<rect x="180" y="96" width="120" height="78" rx="10" fill="#fff" stroke="#556b2f" stroke-width="3"/>
<rect x="336" y="96" width="120" height="78" rx="10" fill="#fff" stroke="#556b2f" stroke-width="3"/>
<path d="M144 135h36M300 135h36" stroke="#556b2f" stroke-width="3" fill="none"/>
<path d="M172 127l8 8-8 8M328 127l8 8-8 8" stroke="#556b2f" stroke-width="3" fill="none"/>
<text x="84" y="141" font-family="Segoe UI, sans-serif" font-size="18" text-anchor="middle" fill="#2b2a26">Editor</text>
<text x="240" y="141" font-family="Segoe UI, sans-serif" font-size="18" text-anchor="middle" fill="#2b2a26">Rust Core</text>
<text x="396" y="141" font-family="Segoe UI, sans-serif" font-size="18" text-anchor="middle" fill="#2b2a26">Note</text>
<text x="240" y="40" font-family="Segoe UI, sans-serif" font-size="20" font-weight="bold" text-anchor="middle" fill="#2b2a26">syki</text>
</svg>`;
}

const MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'ascii',
);

function send(res, status, type, body, cacheControl = 'no-store') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cacheControl });
  res.end(body);
}

const STATIC_CACHE_CONTROL = 'public, max-age=3600';

function escapeHtml(text) {
  return String(text).replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
}

function loadPerfParams() {
  const p = process.env.SYKI_PERF_PARAMS_FILE || path.join(REPO, 'config', 'perf_params.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return parsed && parsed.params ? parsed.params : parsed;
  } catch {
    return null;
  }
}

function discoverFrontendSubdir(subdir, ext) {
  const dir = path.join(FRONTEND, subdir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (ent) =>
        ent.isFile() &&
        !ent.name.startsWith('.') &&
        !ent.name.endsWith('_test.js') &&
        ent.name.endsWith(ext)
    )
    .map((ent) => `${subdir}/${ent.name}`)
    .sort();
}

function buildAutoDiscoveredHtmlTags() {
  const cssTags = discoverFrontendSubdir('css/components', '.css')
    .map((rel) => `  <link rel="stylesheet" href="${rel}">\n`)
    .join('');
  const i18nTags = discoverFrontendSubdir('i18n', '.json')
    .map((rel) => {
      const raw = fs.readFileSync(path.join(FRONTEND, rel), 'utf8').trim();
      if (!raw) return '';
      return `  <script>window.SykiI18n&&window.SykiI18n.mergeTranslations(${raw.replace(/<\/script>/gi, '<\\/script>')});</script>\n`;
    })
    .join('');
  const featureTags = discoverFrontendSubdir('js/features', '.js')
    .map((rel) => `  <script defer src="${rel}"></script>\n`)
    .join('');
  return { cssTags, bodyTags: i18nTags + featureTags };
}

export function startServer({ title = 'syki' } = {}) {
  const indexPath = path.join(FRONTEND, 'index.html');
  let indexTemplateCache = null;
  const getIndexTemplate = () => {
    if (indexTemplateCache === null) indexTemplateCache = fs.readFileSync(indexPath, 'utf8');
    return indexTemplateCache;
  };
  let mockJsCache = null;
  const getMockJs = () => {
    if (mockJsCache === null) mockJsCache = fs.readFileSync(MOCK_JS);
    return mockJsCache;
  };
  const assetCache = new Map();
  const getStaticAsset = (file) => {
    if (assetCache.has(file)) return assetCache.get(file);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return null;
    const entry = {
      type: MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      body: fs.readFileSync(file),
    };
    assetCache.set(file, entry);
    return entry;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === '/' || pathname === '/index.html') {
      const pageTitle = url.searchParams.get('title') || title;
      const boot = buildBoot(Object.fromEntries(url.searchParams), pageTitle);
      const perfParams = loadPerfParams();
      const perfScript = perfParams
        ? '<script>window.__sykiPreload = Object.assign(window.__sykiPreload || {}, { perf: ' +
          JSON.stringify(perfParams).replace(/</g, '\\u003c') +
          ' });</script>\n'
        : '';
      const inject =
        perfScript +
        '<script>window.__DOCSHOT_BOOT = ' + JSON.stringify(boot).replace(/</g, '\\u003c') + ';</script>\n' +
        '<script src="/__eval/mock.js"></script>\n';
      let html = getIndexTemplate();
      html = html.replace(/<title>[^<]*<\/title>/, '<title>' + escapeHtml(pageTitle) + '</title>');
      html = html.replace('<head>', '<head>\n' + inject);
      const discovered = buildAutoDiscoveredHtmlTags();
      if (discovered.cssTags) html = html.replace('</head>', discovered.cssTags + '</head>');
      if (discovered.bodyTags) html = html.replace('</body>', discovered.bodyTags + '</body>');
      return send(res, 200, MIME['.html'], html, 'no-store');
    }

    if (pathname === '/__eval/mock.js') {
      return send(res, 200, MIME['.js'], getMockJs(), STATIC_CACHE_CONTROL);
    }

    if (pathname === '/api/image' || pathname === '/api/local-asset') {
      return send(res, 200, 'image/svg+xml', demoDiagramSvg(), STATIC_CACHE_CONTROL);
    }

    if (pathname === '/api/print/preview.pdf') {
      return send(res, 200, MIME['.pdf'], MINIMAL_PDF, STATIC_CACHE_CONTROL);
    }

    if (pathname.startsWith('/__eval/')) return send(res, 404, 'text/plain', 'not found', 'no-store');

    const rel = pathname.replace(/^\/+/, '');
    const file = path.resolve(FRONTEND, rel);
    if (!file.startsWith(FRONTEND + path.sep)) {
      return send(res, 404, 'text/plain', 'not found', 'no-store');
    }
    const asset = getStaticAsset(file);
    if (!asset) {
      return send(res, 404, 'text/plain', 'not found', 'no-store');
    }
    return send(res, 200, asset.type, asset.body, STATIC_CACHE_CONTROL);
  });

  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = new Promise((resolve) => {
      server.closeAllConnections?.();
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    return closePromise;
  };

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, close }));
  });
}
