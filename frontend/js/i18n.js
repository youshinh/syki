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

  const LOCALE_DOMAINS = ['core', 'ai', 'voice', 'settings', 'scraps'];

  const LOCALE_SCRIPTS = {
    en: 'js/i18n_en.js?v=1.5.17',
    ja: 'js/i18n_ja.js?v=1.5.17',
  };

  const localeLoadPromises = Object.create(null);

  function normalizeDefaultLang(defaultLang) {
    return defaultLang === 'ja' ? 'ja' : 'en';
  }

  function registerLocale(lang, dict) {
    const norm = normalizeDefaultLang(lang);
    if (!dict || typeof dict !== 'object') return;
    if (!I18N[norm] || typeof I18N[norm] !== 'object') {
      I18N[norm] = {};
    }
    Object.assign(I18N[norm], dict);
    if (global && global.I18N && global.I18N !== I18N) {
      if (!global.I18N[norm] || typeof global.I18N[norm] !== 'object') {
        global.I18N[norm] = {};
      }
      Object.assign(global.I18N[norm], dict);
    }
  }

  function hasLocale(lang) {
    const norm = normalizeDefaultLang(lang);
    return Boolean(I18N && I18N[norm] && typeof I18N[norm] === 'object' && Object.keys(I18N[norm]).length > 0);
  }

  function loadDomainScripts(norm) {
    return LOCALE_DOMAINS.reduce(function (chain, domain) {
      return chain.then(function () {
        return new Promise(function (resolve, reject) {
          const s = document.createElement('script');
          s.src = 'js/i18n/' + domain + '.' + norm + '.js?v=1.5.17';
          s.async = false;
          s.onload = function () { resolve(); };
          s.onerror = function () { reject(new Error('Failed to load locale script: ' + s.src)); };
          document.head.appendChild(s);
        });
      });
    }, Promise.resolve()).then(function () {
      return I18N[norm] || null;
    });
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
      const p = new Promise(function (resolve, reject) {
        const s = document.createElement('script');
        s.src = src;
        s.async = false;
        s.onload = function () {
          resolve(I18N[norm] || null);
        };
        s.onerror = function () {
          loadDomainScripts(norm).then(resolve, function (err) {
            delete localeLoadPromises[norm];
            reject(err);
          });
        };
        document.head.appendChild(s);
      });
      localeLoadPromises[norm] = p;
      return p;
    }
    if (typeof require === 'function') {
      try {
        for (let i = 0; i < LOCALE_DOMAINS.length; i++) {
          const loaded = require('./i18n/' + LOCALE_DOMAINS[i] + '.' + norm + '.js');
          if (loaded && typeof loaded === 'object') {
            registerLocale(norm, loaded);
          }
        }
        return Promise.resolve(I18N[norm] || null);
      } catch (err) {
        try {
          const legacy = require('./i18n_' + norm + '.js');
          if (legacy && typeof legacy === 'object') {
            registerLocale(norm, legacy);
          }
          return Promise.resolve(I18N[norm] || null);
        } catch (_legacyErr) {
          return Promise.reject(err);
        }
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
    hasLocale: hasLocale,
    ensureLocale: ensureLocale,
    LOCALE_SCRIPTS: LOCALE_SCRIPTS
  };
  if (global) global.SykiI18n = api;
  if (typeof module !== 'undefined' && module.exports) {
    if (typeof require === 'function') {
      for (const lang of ['en', 'ja']) {
        if (!hasLocale(lang)) {
          let loadedAny = false;
          for (let i = 0; i < LOCALE_DOMAINS.length; i++) {
            try {
              registerLocale(lang, require('./i18n/' + LOCALE_DOMAINS[i] + '.' + lang + '.js'));
              loadedAny = true;
            } catch (_) {}
          }
          if (!loadedAny) {
            try { registerLocale(lang, require('./i18n_' + lang + '.js')); } catch (_) {}
          }
        }
      }
    }
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
