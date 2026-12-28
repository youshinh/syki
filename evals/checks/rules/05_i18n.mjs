import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { collectFrontendHtmlFiles, walkNonBinaryFiles } from './_lib.mjs';

const DYNAMIC_I18N_KEY_ALLOWLIST = new Set([
  // frontend/js/app.js (__onMeetingAudioCheck): t(key + 'Ok') / t(key + 'Fail')
  // called with 'voiceMeetingMic' and 'voiceMeetingSys'
  'voiceMeetingMicOk',
  'voiceMeetingMicFail',
  'voiceMeetingSysOk',
  'voiceMeetingSysFail',
]);

// Explicit allowlist for non-translatable technical HTML placeholders (by exact placeholder text or element id)
export const HTML_PLACEHOLDER_ALLOWLIST = new Set([]);
export const HTML_ARIA_LABEL_ALLOWLIST = new Set([]);

// Keys that intentionally keep raw Ctrl+/Alt+ in i18n dictionaries:
// - agentLoopStopImmediateTitle: terminal SIGINT is Ctrl+C on all platforms including macOS
// - editorPlaceholder: dynamically formatted by updateShortcutLabels()
export const RAW_SHORTCUT_I18N_KEY_ALLOWLIST = new Set([
  'agentLoopStopImmediateTitle',
  'editorPlaceholder',
]);

const I18N_SCAN_DIRS = ['frontend', 'crates', 'examples', 'tools'];

export function checkI18nContract(repoRoot) {
  const i18nPath = path.join(repoRoot, 'frontend', 'js', 'i18n.js');
  const i18nEnPath = path.join(repoRoot, 'frontend', 'js', 'i18n_en.js');
  const i18nJaPath = path.join(repoRoot, 'frontend', 'js', 'i18n_ja.js');
  if (!fs.existsSync(i18nPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/js/i18n.js missing' };
  }
  const issues = [];
  let enKeys;
  let jaKeys;
  let parsedI18N;
  try {
    const parts = [fs.readFileSync(i18nPath, 'utf8')];
    if (fs.existsSync(i18nEnPath)) parts.push(fs.readFileSync(i18nEnPath, 'utf8'));
    if (fs.existsSync(i18nJaPath)) parts.push(fs.readFileSync(i18nJaPath, 'utf8'));
    const src = parts.join('\n');
    const I18N = vm.runInNewContext(`${src}\n;I18N;`, {});
    if (!I18N || !I18N.en || !I18N.ja) {
      return { ok: false, status: 'fail', detail: 'I18N.en or I18N.ja missing' };
    }
    parsedI18N = I18N;
    enKeys = new Set(Object.keys(I18N.en));
    jaKeys = new Set(Object.keys(I18N.ja));
    const modularI18nDir = path.join(repoRoot, 'frontend', 'i18n');
    if (fs.existsSync(modularI18nDir)) {
      const jsonFiles = fs
        .readdirSync(modularI18nDir, { withFileTypes: true })
        .filter((ent) => ent.isFile() && !ent.name.startsWith('.') && ent.name.endsWith('.json'))
        .map((ent) => ent.name)
        .sort();
      for (const jf of jsonFiles) {
        const bundle = JSON.parse(fs.readFileSync(path.join(modularI18nDir, jf), 'utf8'));
        if (bundle && typeof bundle.en === 'object') {
          for (const k of Object.keys(bundle.en)) enKeys.add(k);
        }
        if (bundle && typeof bundle.ja === 'object') {
          for (const k of Object.keys(bundle.ja)) jaKeys.add(k);
        }
      }
    }
    const onlyEn = [...enKeys].filter((k) => !jaKeys.has(k));
    const onlyJa = [...jaKeys].filter((k) => !enKeys.has(k));
    if (onlyEn.length > 0) issues.push(`missing in ja (${onlyEn.length}): ${onlyEn.slice(0, 8).join(', ')}`);
    if (onlyJa.length > 0) issues.push(`missing in en (${onlyJa.length}): ${onlyJa.slice(0, 8).join(', ')}`);
  } catch (err) {
    return { ok: false, status: 'fail', detail: `failed to parse i18n.js: ${err.message}` };
  }

  // 1. Validate all data-i18n* attributes in index.html and partials/*.html
  const htmlFiles = collectFrontendHtmlFiles(repoRoot);

  const missingHtmlRefs = [];
  const i18nAttrRe = /\bdata-i18n(?:-(?:title|placeholder|aria-label|label))?\s*=\s*["']([^"']+)["']/g;
  for (const p of htmlFiles) {
    const html = fs.readFileSync(p, 'utf8');
    let m;
    while ((m = i18nAttrRe.exec(html))) {
      const key = m[1];
      if (!enKeys.has(key) || !jaKeys.has(key)) {
        missingHtmlRefs.push(`${path.relative(repoRoot, p)}:${key}`);
      }
    }
  }
  if (missingHtmlRefs.length > 0) {
    issues.push(`unresolved data-i18n* (${missingHtmlRefs.length}): ${missingHtmlRefs.slice(0, 8).join(', ')}`);
  }

  // 2. Validate all static t('key') / t("key") calls in frontend/js/*.js (non-test)
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  const missingJsRefs = [];
  if (fs.existsSync(jsDir)) {
    const jsFiles = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js') && !f.endsWith('_test.js')).sort();
    const featuresDir = path.join(jsDir, 'features');
    if (fs.existsSync(featuresDir)) {
      for (const f of fs.readdirSync(featuresDir).filter((n) => n.endsWith('.js') && !n.startsWith('.') && !n.endsWith('_test.js')).sort()) {
        jsFiles.push(path.join('features', f));
      }
    }
    const staticCallRe = /(?:^|[^\w$.])t\(\s*['"]([A-Za-z0-9_]+)['"]/gm;
    for (const f of jsFiles) {
      const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
      let m;
      while ((m = staticCallRe.exec(src))) {
        const key = m[1];
        if (!enKeys.has(key) || !jaKeys.has(key)) {
          missingJsRefs.push(`${f}:${key}`);
        }
      }
    }
  }
  if (missingJsRefs.length > 0) {
    issues.push(`unresolved t() keys (${missingJsRefs.length}): ${missingJsRefs.slice(0, 8).join(', ')}`);
  }

  // 3. Flag unlocalized Japanese text/attributes, unlocalized HTML placeholders, and legacy syki::sok UI strings
  const jpRe = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
  const legacyBrandRe = /syki::sok/i;
  const unlocalizedHtml = [];
  const unlocalizedPlaceholders = [];
  const unlocalizedAriaLabels = [];
  const legacyBrandRefs = [];
  for (const p of htmlFiles) {
    const rel = path.relative(repoRoot, p);
    const stripped = fs.readFileSync(p, 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

    if (legacyBrandRe.test(stripped)) {
      legacyBrandRefs.push(rel);
    }

    const tagRe = /<([a-zA-Z0-9-]+)([^>]*)>/g;
    let m;
    while ((m = tagRe.exec(stripped))) {
      const tag = m[1].toLowerCase();
      const attrs = m[2];
      for (const [attr, i18nAttr] of [
        ['placeholder', 'data-i18n-placeholder'],
        ['title', 'data-i18n-title'],
        ['aria-label', 'data-i18n-aria-label'],
      ]) {
        const am = new RegExp(`\\b${attr}\\s*=\\s*["']([^"']*)["']`, 'i').exec(attrs);
        if (am && jpRe.test(am[1]) && !new RegExp(`\\b${i18nAttr}\\s*=`, 'i').test(attrs)) {
          unlocalizedHtml.push(`${rel} <${tag} ${attr}="${am[1]}">`);
        }
      }
      const phMatch = /\bplaceholder\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (phMatch && !/\bdata-i18n-placeholder\s*=/i.test(attrs)) {
        const idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs);
        const id = idMatch ? idMatch[1] : '';
        const phVal = phMatch[1].trim();
        if (phVal && !HTML_PLACEHOLDER_ALLOWLIST.has(phVal) && (!id || !HTML_PLACEHOLDER_ALLOWLIST.has(id))) {
          unlocalizedPlaceholders.push(`${rel} <${tag}${id ? ` id="${id}"` : ''} placeholder="${phVal.slice(0, 40)}">`);
        }
      }
      const ariaMatch = /\baria-label\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (ariaMatch && !/\bdata-i18n-aria-label\s*=/i.test(attrs)) {
        const idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs);
        const id = idMatch ? idMatch[1] : '';
        const ariaVal = ariaMatch[1].trim();
        if (ariaVal && !HTML_ARIA_LABEL_ALLOWLIST.has(ariaVal) && (!id || !HTML_ARIA_LABEL_ALLOWLIST.has(id))) {
          unlocalizedAriaLabels.push(`${rel} <${tag}${id ? ` id="${id}"` : ''} aria-label="${ariaVal.slice(0, 40)}">`);
        }
      }
    }

    const elemRe = /<([a-zA-Z0-9-]+)([^>]*)>([^<]+)<\/\1>/g;
    while ((m = elemRe.exec(stripped))) {
      const tag = m[1].toLowerCase();
      const attrs = m[2];
      const text = m[3].trim();
      if (!text || !jpRe.test(text)) continue;
      // Allow language autonym option (e.g. <option value="ja">日本語 (Japanese)</option>)
      if (tag === 'option' && /\bvalue\s*=\s*["']ja["']/i.test(attrs)) continue;
      if (!/\bdata-i18n\s*=/i.test(attrs)) {
        unlocalizedHtml.push(`${rel} <${tag}>"${text.slice(0, 32)}"`);
      }
    }
  }
  if (unlocalizedHtml.length > 0) {
    issues.push(`unlocalized HTML strings (${unlocalizedHtml.length}): ${unlocalizedHtml.slice(0, 8).join(', ')}`);
  }
  if (unlocalizedPlaceholders.length > 0) {
    issues.push(`unlocalized HTML placeholders (${unlocalizedPlaceholders.length}): ${unlocalizedPlaceholders.slice(0, 8).join(', ')}`);
  }
  if (unlocalizedAriaLabels.length > 0) {
    issues.push(`unlocalized HTML aria-labels (${unlocalizedAriaLabels.length}): ${unlocalizedAriaLabels.slice(0, 8).join(', ')}`);
  }

  // 3a. Flag hardcoded Ctrl+/Alt+ shortcuts and legacy syki::sok literals in i18n dictionaries & frontend JS
  const hardcodedShortcuts = [];
  const rawShortcutRe = /(?:^|[^\w])(?:Ctrl|Alt)\+/;
  for (const locale of ['en', 'ja']) {
    for (const [key, val] of Object.entries(parsedI18N[locale])) {
      if (typeof val !== 'string') continue;
      if (legacyBrandRe.test(val)) {
        legacyBrandRefs.push(`i18n_${locale}.${key}`);
      }
      if (RAW_SHORTCUT_I18N_KEY_ALLOWLIST.has(key)) continue;
      const withoutTokens = val.replace(/\{key:[^}]+\}/g, '');
      if (rawShortcutRe.test(withoutTokens)) {
        hardcodedShortcuts.push(`${locale}.${key}`);
      }
    }
  }
  if (hardcodedShortcuts.length > 0) {
    issues.push(`hardcoded Ctrl+/Alt+ in i18n (${hardcodedShortcuts.length}): ${hardcodedShortcuts.slice(0, 8).join(', ')}`);
  }
  if (fs.existsSync(jsDir)) {
    const jsFilesForBrand = fs.readdirSync(jsDir).filter((f) => (
      f.endsWith('.js') && !f.endsWith('_test.js') && f !== 'i18n.js' && f !== 'i18n_en.js' && f !== 'i18n_ja.js'
    )).sort();
    const featuresDirForBrand = path.join(jsDir, 'features');
    if (fs.existsSync(featuresDirForBrand)) {
      for (const f of fs.readdirSync(featuresDirForBrand).filter((n) => n.endsWith('.js') && !n.startsWith('.') && !n.endsWith('_test.js')).sort()) {
        jsFilesForBrand.push(path.join('features', f));
      }
    }
    for (const f of jsFilesForBrand) {
      const strippedJs = fs.readFileSync(path.join(jsDir, f), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\n]*/gm, '$1');
      if (legacyBrandRe.test(strippedJs)) {
        legacyBrandRefs.push(`frontend/js/${f.replace(/\\/g, '/')}`);
      }
    }
  }
  if (legacyBrandRefs.length > 0) {
    issues.push(`legacy syki::sok UI strings (${legacyBrandRefs.length}): ${legacyBrandRefs.slice(0, 8).join(', ')}`);
  }

  // 3b. Targeted checks for hardcoded Japanese UI literals in frontend/js/app.js
  const appJsPath = path.join(repoRoot, 'frontend', 'js', 'app.js');
  const unlocalizedAppJs = [];
  if (fs.existsSync(appJsPath)) {
    const appSrc = fs.readFileSync(appJsPath, 'utf8');
    const presetsMatch = appSrc.match(/const\s+INLINE_REWRITE_PRESETS\s*=\s*\[([\s\S]*?)\];/);
    if (presetsMatch) {
      const labelRe = /\blabel\s*:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
      let lm;
      while ((lm = labelRe.exec(presetsMatch[1]))) {
        if (jpRe.test(lm[2])) {
          unlocalizedAppJs.push(`INLINE_REWRITE_PRESETS.label:"${lm[2].slice(0, 24)}"`);
        }
      }
    }

    const extractJsFunction = (src, fnHeaderRe) => {
      const hm = fnHeaderRe.exec(src);
      if (!hm) return '';
      const openIdx = src.indexOf('{', hm.index);
      if (openIdx < 0) return '';
      let depth = 0;
      for (let i = openIdx; i < src.length; i++) {
        const ch = src[i];
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) return src.slice(openIdx, i + 1);
        }
      }
      return '';
    };

    for (const [fnName, re] of [
      ['refreshInlinePromptSuggestions', /async\s+function\s+refreshInlinePromptSuggestions\s*\(/],
      ['renderStatusOverflowMenu', /function\s+renderStatusOverflowMenu\s*\(/],
    ]) {
      const body = extractJsFunction(appSrc, re);
      if (!body) continue;
      const strippedBody = body
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      const strRe = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
      let sm;
      while ((sm = strRe.exec(strippedBody))) {
        if (jpRe.test(sm[2])) {
          unlocalizedAppJs.push(`${fnName}:"${sm[2].slice(0, 24)}"`);
        }
      }
    }
  }
  if (unlocalizedAppJs.length > 0) {
    issues.push(`unlocalized app.js UI literals (${unlocalizedAppJs.length}): ${unlocalizedAppJs.slice(0, 8).join(', ')}`);
  }

  // 3b-2. Flag raw Japanese string literals in showMessage(...) calls across production frontend JS
  const unlocalizedShowMessages = [];
  if (fs.existsSync(jsDir)) {
    const jsFilesForShowMsg = fs.readdirSync(jsDir).filter((f) => (
      f.endsWith('.js') && !f.endsWith('_test.js') && f !== 'i18n.js' && f !== 'i18n_en.js' && f !== 'i18n_ja.js'
    )).sort();
    const featuresDirForShowMsg = path.join(jsDir, 'features');
    if (fs.existsSync(featuresDirForShowMsg)) {
      for (const f of fs.readdirSync(featuresDirForShowMsg).filter((n) => n.endsWith('.js') && !n.startsWith('.') && !n.endsWith('_test.js')).sort()) {
        jsFilesForShowMsg.push(path.join('features', f));
      }
    }
    const showMsgCallRe = /(?:^|[^\w$.])showMessage\s*\(/gm;
    const strLitRe = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
    for (const f of jsFilesForShowMsg) {
      const strippedJs = fs.readFileSync(path.join(jsDir, f), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\n]*/gm, '$1');
      showMsgCallRe.lastIndex = 0;
      let cm;
      while ((cm = showMsgCallRe.exec(strippedJs))) {
        const openParen = cm.index + cm[0].length - 1;
        let depth = 1;
        let i = openParen + 1;
        let quote = '';
        while (i < strippedJs.length && depth > 0) {
          const ch = strippedJs[i];
          if (quote) {
            if (ch === '\\') { i += 2; continue; }
            if (ch === quote) quote = '';
          } else if (ch === '\'' || ch === '"' || ch === '`') {
            quote = ch;
          } else if (ch === '(') {
            depth++;
          } else if (ch === ')') {
            depth--;
          }
          i++;
        }
        const argsSrc = strippedJs.slice(openParen + 1, Math.max(openParen + 1, i - 1));
        strLitRe.lastIndex = 0;
        let sm;
        while ((sm = strLitRe.exec(argsSrc))) {
          if (jpRe.test(sm[2])) {
            unlocalizedShowMessages.push(`${f.replace(/\\/g, '/')}:"${sm[2].slice(0, 24)}"`);
          }
        }
      }
    }
  }
  if (unlocalizedShowMessages.length > 0) {
    issues.push(`unlocalized showMessage literals (${unlocalizedShowMessages.length}): ${unlocalizedShowMessages.slice(0, 8).join(', ')}`);
  }

  // 3c. Targeted check for hardcoded Japanese UI literals outside UiLocale::Ja arms in quick_capture.rs
  const qcPath = path.join(repoRoot, 'crates', 'syki-win', 'src', 'quick_capture.rs');
  const unlocalizedQc = [];
  if (fs.existsSync(qcPath)) {
    const qcLines = fs.readFileSync(qcPath, 'utf8').split(/\r?\n/);
    let inTest = false;
    let jaArmDepth = 0;
    for (let i = 0; i < qcLines.length; i++) {
      const raw = qcLines[i];
      const trimmed = raw.trim();
      if (/^#\[cfg\(test\)\]/.test(trimmed)) {
        inTest = true;
        break;
      }
      if (trimmed.startsWith('//')) continue;
      const code = raw.replace(/\/\/.*$/, '');
      const isJaArmStart = /\bUiLocale::Ja\b/.test(code) && code.includes('=>');
      if (isJaArmStart) {
        const opens = (code.match(/\{/g) || []).length;
        const closes = (code.match(/\}/g) || []).length;
        if (opens > closes) {
          jaArmDepth += opens - closes;
        }
        continue;
      }
      if (jaArmDepth > 0) {
        const opens = (code.match(/\{/g) || []).length;
        const closes = (code.match(/\}/g) || []).length;
        jaArmDepth = Math.max(0, jaArmDepth + opens - closes);
        continue;
      }
      if (jpRe.test(code)) {
        unlocalizedQc.push(`quick_capture.rs:L${i + 1}`);
      }
    }
    void inTest;
  }
  if (unlocalizedQc.length > 0) {
    issues.push(`unlocalized quick_capture.rs strings (${unlocalizedQc.length}): ${unlocalizedQc.slice(0, 8).join(', ')}`);
  }

  // 4. Reject unreferenced I18N keys across production sources (exclude *_test.js, tests/, evals/)
  const excludePaths = new Set([
    path.resolve(i18nPath),
    path.resolve(i18nEnPath),
    path.resolve(i18nJaPath),
    path.resolve(repoRoot, 'frontend', 'asset_manifest.json'),
    path.resolve(repoRoot, 'evals', 'checks', 'static_contract.mjs'),
  ]);
  const modularI18nDirForExclude = path.join(repoRoot, 'frontend', 'i18n');
  if (fs.existsSync(modularI18nDirForExclude)) {
    for (const ent of fs.readdirSync(modularI18nDirForExclude, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.json')) {
        excludePaths.add(path.resolve(modularI18nDirForExclude, ent.name));
      }
    }
  }
  const i18nWalkOptions = {
    skipDirs: new Set(['tests', 'evals']),
    skipFile: (name) => name.endsWith('_test.js'),
  };
  const referencedTokens = new Set();
  const identRe = /[A-Za-z0-9_]+/g;
  for (const dirName of I18N_SCAN_DIRS) {
    const files = walkNonBinaryFiles(path.join(repoRoot, dirName), excludePaths, i18nWalkOptions);
    for (const f of files) {
      const buf = fs.readFileSync(f);
      if (buf.includes(0)) continue;
      const text = buf.toString('utf8');
      let m;
      while ((m = identRe.exec(text))) {
        referencedTokens.add(m[0]);
      }
    }
  }
  const allKeys = [...new Set([...enKeys, ...jaKeys])];
  const unreferencedKeys = allKeys.filter(
    (k) => !referencedTokens.has(k) && !DYNAMIC_I18N_KEY_ALLOWLIST.has(k)
  );
  if (unreferencedKeys.length > 0) {
    issues.push(`unreferenced I18N keys (${unreferencedKeys.length}): ${unreferencedKeys.slice(0, 12).join(', ')}`);
  }

  return {
    ok: issues.length === 0,
    status: issues.length === 0 ? 'pass' : 'fail',
    detail: issues.length === 0
      ? `${enKeys.size} en/ja keys in parity, all static t() & data-i18n* refs resolve, 0 unlocalized HTML/UI strings, 0 unreferenced keys`
      : issues.join('; '),
  };
}

export function run(repoRoot) {
  return {
    'frontend.i18n_contract': checkI18nContract(repoRoot),
  };
}
