// syki Japanese (ja) locale loader shim.
// In native builds, crates/syki-win/build.rs assembles frontend/js/i18n/*.ja.js directly into /js/i18n_ja.js.
(function (global) {
  'use strict';
  const DOMAINS = ['core', 'menus_shortcuts', 'ai_models', 'voice_general', 'search_files', 'tasks_plugins'];
  if (typeof require === 'function' && typeof module !== 'undefined' && module.exports) {
    const merged = {};
    for (let i = 0; i < DOMAINS.length; i++) {
      Object.assign(merged, require('./i18n/' + DOMAINS[i] + '.ja.js'));
    }
    if (global && global.SykiI18n && typeof global.SykiI18n.registerLocale === 'function') {
      global.SykiI18n.registerLocale('ja', merged);
    }
    module.exports = merged;
  }
})(typeof window !== 'undefined' ? window : globalThis);
