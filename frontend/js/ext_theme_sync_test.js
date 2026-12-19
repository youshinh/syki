'use strict';

const assert = require('assert');
const {
  normalizeCssColorToHex,
  extractQcThemeSnapshot,
  syncQcThemeIfNeeded,
} = require('./ext_theme_sync.js');

function makeStyle(vars) {
  return {
    getPropertyValue(name) {
      return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : '';
    },
  };
}

function makeWindow({ hasUserCss = true, safeMode = false, isPaper = false, vars = {} } = {}) {
  const classes = new Set(isPaper ? ['look-paper'] : ['dark-theme']);
  const body = {
    classList: {
      contains(cls) {
        return classes.has(cls);
      },
    },
  };
  return {
    __sykiPreload: { ext: { hasUserCss, safeMode } },
    document: { body, documentElement: body },
    getComputedStyle() {
      return makeStyle(vars);
    },
  };
}

// 1. normalizeCssColorToHex: rgb(), rgba(), #rgb, #rrggbb, invalid
assert.strictEqual(normalizeCssColorToHex('rgb(25, 26, 24)'), '#191a18');
assert.strictEqual(normalizeCssColorToHex('rgba(85, 107, 47, 0.9)'), '#556b2f');
assert.strictEqual(normalizeCssColorToHex('rgb(255 255 255 / 1)'), '#ffffff');
assert.strictEqual(normalizeCssColorToHex(' #AbC '), '#aabbcc');
assert.strictEqual(normalizeCssColorToHex('#112233'), '#112233');
assert.strictEqual(normalizeCssColorToHex('#112233cc'), '#112233');
assert.strictEqual(normalizeCssColorToHex('transparent'), null);
assert.strictEqual(normalizeCssColorToHex(''), null);

// 2. extractQcThemeSnapshot: normalizes all 8 CSS custom properties
{
  const style = makeStyle({
    '--bg-modal': 'rgb(24, 26, 25)',
    '--bg-field': ' #212320 ',
    '--border-color': 'rgb(54, 57, 52)',
    '--bg-btn': '#282A26',
    '--accent-color': 'rgb(85, 107, 47)',
    '--text-main': '#ebeeec',
    '--text-on-accent': '#fff',
    '--text-muted': 'rgba(144, 149, 142, 0.85)',
  });
  const snap = extractQcThemeSnapshot(style, true);
  assert.deepStrictEqual(snap, {
    isDark: true,
    bg: '#181a19',
    field: '#212320',
    border: '#363934',
    btn: '#282a26',
    btnSave: '#556b2f',
    text: '#ebeeec',
    textOnSave: '#ffffff',
    hint: '#90958e',
  });
}

// 3. syncQcThemeIfNeeded: skips when hasUserCss is false or safeMode is true
{
  let called = 0;
  const winFalse = makeWindow({ hasUserCss: false, vars: { '--bg-modal': '#111111' } });
  assert.strictEqual(syncQcThemeIfNeeded(winFalse, () => { called++; }), false);
  assert.strictEqual(called, 0);

  const winSafe = makeWindow({ hasUserCss: true, safeMode: true, vars: { '--bg-modal': '#111111' } });
  assert.strictEqual(syncQcThemeIfNeeded(winSafe, () => { called++; }), false);
  assert.strictEqual(called, 0);
}

// 4. syncQcThemeIfNeeded: calls saveFn on first sync, skips unchanged, calls again on change
{
  const vars = {
    '--bg-modal': 'rgb(30, 30, 30)',
    '--accent-color': '#556b2f',
  };
  const win = makeWindow({ hasUserCss: true, isPaper: false, vars });
  const saved = [];

  assert.strictEqual(syncQcThemeIfNeeded(win, (s) => saved.push(s)), true);
  assert.strictEqual(saved.length, 1);
  assert.deepStrictEqual(saved[0], {
    isDark: true,
    bg: '#1e1e1e',
    btnSave: '#556b2f',
  });

  // Unchanged -> skipped
  assert.strictEqual(syncQcThemeIfNeeded(win, (s) => saved.push(s)), false);
  assert.strictEqual(saved.length, 1);

  // Changed -> synced again
  vars['--accent-color'] = 'rgb(0, 116, 194)';
  assert.strictEqual(syncQcThemeIfNeeded(win, (s) => saved.push(s)), true);
  assert.strictEqual(saved.length, 2);
  assert.strictEqual(saved[1].btnSave, '#0074c2');
}

// 5. Preview -> Cancel leaves saved Quick Capture cache intact; Preview -> Save writes updated palette
{
  const fs = require('fs');
  const path = require('path');
  const appJs = require('../../tests/helpers/source_extract.js').readAppSource(__dirname);
  const applyAppearanceMatch = /function\s+applyAppearance\s*\([^)]*\)\s*\{([\s\S]*?)\n  \}/.exec(appJs);
  assert.ok(applyAppearanceMatch, 'app.js must define applyAppearance()');
  assert.match(
    applyAppearanceMatch[1],
    /if\s*\(\s*!appearancePreviewing\s*&&\s*\(\s*changed\.look\s*\|\|\s*changed\.accent\s*\|\|\s*changed\.highContrast\s*\)\s*\)\s*\{[\s\S]*?syncQcThemeCacheIfNeeded\(\)[\s\S]*?agentController\.syncTheme\(\)/,
    'applyAppearance must sync Quick Capture cache and terminal theme on committed look/accent/highContrast changes and skip during preview'
  );
  const applyThemeMatch = /function\s+applyTheme\s*\([^)]*\)\s*\{([\s\S]*?)\n  \}/.exec(appJs);
  assert.ok(applyThemeMatch, 'app.js must define applyTheme()');
  assert.match(
    applyThemeMatch[1],
    /wasPreviewing[\s\S]*?syncQcThemeCacheIfNeeded\(\)/,
    'applyTheme must sync Quick Capture cache after committing a previewed appearance change'
  );

  // Runtime check: canceling a preview back to initial Ink tokens writes nothing; committing Paper writes once
  const vars = { '--bg-modal': '#252526', '--accent-color': '#556b2f', '--text-main': '#dcdde3' };
  const classes = new Set(['dark-theme']);
  const win = {
    __sykiPreload: { ext: { hasUserCss: true, safeMode: false } },
    document: {
      body: { classList: { contains: (c) => classes.has(c) } },
      documentElement: { classList: { contains: (c) => classes.has(c) } },
    },
    getComputedStyle: () => makeStyle(vars),
  };
  const saved = [];
  // Startup sync establishes initial Ink snapshot
  assert.strictEqual(syncQcThemeIfNeeded(win, (s) => saved.push(s)), true);
  assert.strictEqual(saved.length, 1);
  assert.strictEqual(saved[0].isDark, true);
  // Cancel restores Ink -> diff detects no change, zero writes
  assert.strictEqual(syncQcThemeIfNeeded(win, (s) => saved.push(s)), false);
  assert.strictEqual(saved.length, 1);
  // Save Paper -> writes updated light snapshot immediately
  classes.add('look-paper');
  vars['--bg-modal'] = '#ffffff';
  vars['--text-main'] = '#16171b';
  assert.strictEqual(syncQcThemeIfNeeded(win, (s) => saved.push(s)), true);
  assert.strictEqual(saved.length, 2);
  assert.strictEqual(saved[1].isDark, false);
  assert.strictEqual(saved[1].bg, '#ffffff');
}

console.log('ext_theme_sync_test.js: all assertions passed');
