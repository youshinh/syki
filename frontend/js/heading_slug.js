// Shared deterministic Markdown heading slugger for syki.
// Loaded lazily on demand before doc_outline.js and preview_markdown.js (zero startup parse cost).
(function (global) {
  'use strict';

  function slugifyHeading(text) {
    let s = String(text || '');
    if (typeof s.normalize === 'function') s = s.normalize('NFKC');
    s = s
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\s_-]+/gu, '')
      .replace(/[\s]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    return s || 'section';
  }

  function createSlugger() {
    const used = new Set();
    const counts = new Map();
    return function slug(text) {
      const base = slugifyHeading(text);
      if (!used.has(base)) {
        used.add(base);
        counts.set(base, 1);
        return base;
      }
      let n = counts.get(base) || 1;
      let candidate = base + '-' + n;
      while (used.has(candidate)) {
        n++;
        candidate = base + '-' + n;
      }
      counts.set(base, n + 1);
      used.add(candidate);
      return candidate;
    };
  }

  const api = {
    slugifyHeading: slugifyHeading,
    createSlugger: createSlugger
  };

  global.HeadingSlug = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
