// MD-Notepad Zero-Overhead Lightweight i18n Runtime Helper & Lazy Locale Loader
const I18N = (typeof window !== 'undefined' && window.I18N && typeof window.I18N === 'object')
  ? window.I18N
  : ((typeof globalThis !== 'undefined' && globalThis.I18N && typeof globalThis.I18N === 'object')
    ? globalThis.I18N
    : {});

(function (global) {
  'use strict';

  if (global && !global.I18N) {
    global.I18N = I18N;
  }

  const LOCALE_DOMAINS = [
    'core',
    'menus_shortcuts',
    'ai_models',
    'voice_general',
    'search_files',
    'tasks_plugins',
  ];

  const LOCALE_SCRIPTS = {
    en: 'js/i18n/core.en.js?v=1.5.17',
    ja: 'js/i18n_ja.js?v=1.5.17',
  };

  const localeLoadPromises = Object.create(null);

  function normalizeDefaultLang(defaultLang) {
    return defaultLang === 'ja' ? 'ja' : 'en';
  }

  function registerLocale(lang, dict) {
    const norm = normalizeDefaultLang(lang);
    if (!dict || typeof dict !== 'object') return;
    I18N[norm] = dict;
    if (global && global.I18N && global.I18N !== I18N) {
      global.I18N[norm] = dict;
    }
  }

  function registerLocalePart(lang, part) {
    const norm = normalizeDefaultLang(lang);
    if (!part || typeof part !== 'object') return;
    const base = (I18N[norm] && typeof I18N[norm] === 'object') ? I18N[norm] : {};
    Object.assign(base, part);
    I18N[norm] = base;
    if (global && global.I18N && global.I18N !== I18N) {
      global.I18N[norm] = base;
    }
  }

  function hasLocale(lang) {
    const norm = normalizeDefaultLang(lang);
    return Boolean(I18N && I18N[norm] && typeof I18N[norm] === 'object');
  }

  function ensureLocale(lang) {
    const norm = normalizeDefaultLang(lang);
    if (hasLocale(norm)) {
      return Promise.resolve(I18N[norm]);
    }
    if (localeLoadPromises[norm]) {
      return localeLoadPromises[norm];
    }
    const src = LOCALE_SCRIPTS[norm];
    if (!src) {
      return Promise.resolve(null);
    }
    if (typeof document !== 'undefined' && document.head) {
      const loadScript = function (scriptSrc) {
        return new Promise(function (resolve, reject) {
          const s = document.createElement('script');
          s.src = scriptSrc;
          s.async = false;
          s.onload = function () { resolve(); };
          s.onerror = function () { reject(new Error('Failed to load locale script: ' + scriptSrc)); };
          document.head.appendChild(s);
        });
      };
      const p = loadScript(src).then(function () {
        if (hasLocale(norm)) return I18N[norm];
        // Direct browser dev serving (without build.rs bundle): load paired domain files under js/i18n/
        let chain = Promise.resolve();
        for (let i = 0; i < LOCALE_DOMAINS.length; i++) {
          const domainSrc = 'js/i18n/' + LOCALE_DOMAINS[i] + '.' + norm + '.js?v=1.5.17';
          chain = chain.then(function () { return loadScript(domainSrc); });
        }
        return chain.then(function () { return I18N[norm] || null; });
      }).catch(function (err) {
        delete localeLoadPromises[norm];
        throw err;
      });
      localeLoadPromises[norm] = p;
      return p;
    }
    if (typeof require === 'function') {
      try {
        for (let i = 0; i < LOCALE_DOMAINS.length; i++) {
          const loaded = require('./i18n/' + LOCALE_DOMAINS[i] + '.' + norm + '.js');
          if (loaded && typeof loaded === 'object') {
            registerLocalePart(norm, loaded);
          }
        }
        return Promise.resolve(I18N[norm] || null);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return Promise.resolve(null);
  }

  function getUILang(options) {
    const opts = options || {};
    const fallbackLang = normalizeDefaultLang(opts.defaultLang);
    try {
      const doc = opts.doc || (typeof document !== 'undefined' ? document : (global && global.document)) || null;
      const raw = doc && doc.documentElement && doc.documentElement.lang;
      const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      if (norm === 'ja' || norm.indexOf('ja-') === 0) return 'ja';
      if (norm === 'en' || norm.indexOf('en-') === 0) return 'en';
    } catch (e) { /* ignore */ }
    return fallbackLang;
  }

  function interpolate(text, params) {
    let out = String(text == null ? '' : text);
    if (!params || typeof params !== 'object') return out;
    const keys = Object.keys(params);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (params[k] === undefined) continue;
      out = out.split('{' + k + '}').join(String(params[k]));
    }
    return out;
  }

  function lookupFallbackTable(table, lang, defaultLang, key) {
    if (!table || typeof table !== 'object') return undefined;
    if (table[lang] && typeof table[lang] === 'object' && table[lang][key] !== undefined) {
      return table[lang][key];
    }
    if (defaultLang && table[defaultLang] && typeof table[defaultLang] === 'object' && table[defaultLang][key] !== undefined) {
      return table[defaultLang][key];
    }
    if (typeof table[key] === 'string') {
      return table[key];
    }
    return undefined;
  }

  function translate(key, options) {
    const opts = options || {};
    if (opts.bridge && typeof opts.bridge.t === 'function') {
      try {
        const bridged = opts.bridge.t(key, opts.params);
        if (bridged && bridged !== key) return bridged;
      } catch (e) { /* ignore, fall back below */ }
    }
    const defaultLang = normalizeDefaultLang(opts.defaultLang);
    const lang = opts.lang || getUILang({ doc: opts.doc, defaultLang: defaultLang });
    let text;
    try {
      const dict = opts.dict || (global && global.I18N) || (typeof globalThis !== 'undefined' && globalThis.I18N) || (typeof I18N !== 'undefined' ? I18N : null);
      if (dict && dict[lang] && dict[lang][key] !== undefined) {
        text = dict[lang][key];
      }
    } catch (e) { /* ignore */ }
    if (text === undefined && opts.fallbackTable) {
      text = lookupFallbackTable(opts.fallbackTable, lang, defaultLang, key);
    }
    if (text === undefined) {
      text = opts.fallback !== undefined ? opts.fallback : key;
    }
    return opts.params ? interpolate(text, opts.params) : text;
  }

  const api = {
    getUILang: getUILang,
    interpolate: interpolate,
    translate: translate,
    registerLocale: registerLocale,
    registerLocalePart: registerLocalePart,
    hasLocale: hasLocale,
    ensureLocale: ensureLocale,
    LOCALE_DOMAINS: LOCALE_DOMAINS,
    LOCALE_SCRIPTS: LOCALE_SCRIPTS
  };
  if (global) global.SykiI18n = api;
  if (typeof module !== 'undefined' && module.exports) {
    if (typeof require === 'function') {
      if (!hasLocale('en')) {
        for (let i = 0; i < LOCALE_DOMAINS.length; i++) {
          try { registerLocalePart('en', require('./i18n/' + LOCALE_DOMAINS[i] + '.en.js')); } catch (_) {}
        }
      }
      if (!hasLocale('ja')) {
        for (let i = 0; i < LOCALE_DOMAINS.length; i++) {
          try { registerLocalePart('ja', require('./i18n/' + LOCALE_DOMAINS[i] + '.ja.js')); } catch (_) {}
        }
      }
    }
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
