// i18n parity, static key resolution, and unlocalized-string contract checks.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { walkFiles, walkNonBinaryFiles } from './shared.mjs';

// Dynamically constructed translation keys verified in runtime callers.
// Keep this allowlist minimal and cite the caller for every entry.
const DYNAMIC_I18N_KEY_ALLOWLIST = new Set([
  // frontend/js/app.js (__onMeetingAudioCheck): t(key + 'Ok') / t(key + 'Fail')
  // called with 'voiceMeetingMic' and 'voiceMeetingSys'
  'voiceMeetingMicOk',
  'voiceMeetingMicFail',
  'voiceMeetingSysOk',
  'voiceMeetingSysFail',
]);

const I18N_SCAN_DIRS = ['frontend', 'crates', 'examples', 'tools'];


export function checkI18nContract(repoRoot) {
  const i18nPath = path.join(repoRoot, 'frontend', 'js', 'i18n.js');
  const i18nDir = path.join(repoRoot, 'frontend', 'js', 'i18n');
  const i18nEnPath = path.join(repoRoot, 'frontend', 'js', 'i18n_en.js');
  const i18nJaPath = path.join(repoRoot, 'frontend', 'js', 'i18n_ja.js');
  if (!fs.existsSync(i18nPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/js/i18n.js missing' };
  }
  const issues = [];
  let enKeys;
  let jaKeys;
  let domainPairCount = 0;
  try {
    const runtimeSrc = fs.readFileSync(i18nPath, 'utf8');
    const parts = [runtimeSrc];
    if (fs.existsSync(i18nDir) && fs.statSync(i18nDir).isDirectory()) {
      const files = fs.readdirSync(i18nDir).filter((f) => f.endsWith('.js')).sort();
      const enDomains = new Map();
      const jaDomains = new Map();
      for (const f of files) {
        if (f.endsWith('.en.js')) enDomains.set(f.slice(0, -'.en.js'.length), path.join(i18nDir, f));
        else if (f.endsWith('.ja.js')) jaDomains.set(f.slice(0, -'.ja.js'.length), path.join(i18nDir, f));
      }
      const allDomains = [...new Set([...enDomains.keys(), ...jaDomains.keys()])].sort();
      domainPairCount = allDomains.length;
      const seenEn = new Set();
      const seenJa = new Set();
      for (const domain of allDomains) {
        const enFile = enDomains.get(domain);
        const jaFile = jaDomains.get(domain);
        if (!enFile) {
          issues.push(`missing en pair for domain '${domain}'`);
          continue;
        }
        if (!jaFile) {
          issues.push(`missing ja pair for domain '${domain}'`);
          continue;
        }
        const enDomainSrc = fs.readFileSync(enFile, 'utf8');
        const jaDomainSrc = fs.readFileSync(jaFile, 'utf8');
        parts.push(enDomainSrc, jaDomainSrc);
        const pairI18N = vm.runInNewContext(`${runtimeSrc}\n${enDomainSrc}\n${jaDomainSrc}\n;I18N;`, {});
        const dEn = new Set(Object.keys((pairI18N && pairI18N.en) || {}));
        const dJa = new Set(Object.keys((pairI18N && pairI18N.ja) || {}));
        const dOnlyEn = [...dEn].filter((k) => !dJa.has(k));
        const dOnlyJa = [...dJa].filter((k) => !dEn.has(k));
        if (dOnlyEn.length > 0) issues.push(`domain '${domain}' missing in ja (${dOnlyEn.length}): ${dOnlyEn.slice(0, 6).join(', ')}`);
        if (dOnlyJa.length > 0) issues.push(`domain '${domain}' missing in en (${dOnlyJa.length}): ${dOnlyJa.slice(0, 6).join(', ')}`);
        for (const k of dEn) {
          if (seenEn.has(k)) issues.push(`duplicate en key across domains: ${k}`);
          seenEn.add(k);
        }
        for (const k of dJa) {
          if (seenJa.has(k)) issues.push(`duplicate ja key across domains: ${k}`);
          seenJa.add(k);
        }
      }
    } else {
      if (fs.existsSync(i18nEnPath)) parts.push(fs.readFileSync(i18nEnPath, 'utf8'));
      if (fs.existsSync(i18nJaPath)) parts.push(fs.readFileSync(i18nJaPath, 'utf8'));
    }
    const src = parts.join('\n');
    const I18N = vm.runInNewContext(`${src}\n;I18N;`, {});
    if (!I18N || !I18N.en || !I18N.ja) {
      return { ok: false, status: 'fail', detail: 'I18N.en or I18N.ja missing' };
    }
    enKeys = new Set(Object.keys(I18N.en));
    jaKeys = new Set(Object.keys(I18N.ja));
    const onlyEn = [...enKeys].filter((k) => !jaKeys.has(k));
    const onlyJa = [...jaKeys].filter((k) => !enKeys.has(k));
    if (onlyEn.length > 0) issues.push(`missing in ja (${onlyEn.length}): ${onlyEn.slice(0, 8).join(', ')}`);
    if (onlyJa.length > 0) issues.push(`missing in en (${onlyJa.length}): ${onlyJa.slice(0, 8).join(', ')}`);
  } catch (err) {
    return { ok: false, status: 'fail', detail: `failed to parse i18n.js: ${err.message}` };
  }

  // 1. Validate all data-i18n* attributes in index.html and partials/*.html
  const htmlFiles = [];
  const indexHtml = path.join(repoRoot, 'frontend', 'index.html');
  if (fs.existsSync(indexHtml)) htmlFiles.push(indexHtml);
  const partialsDir = path.join(repoRoot, 'frontend', 'partials');
  const partialFiles = fs.existsSync(partialsDir)
    ? fs.readdirSync(partialsDir).filter((f) => f.endsWith('.html')).sort().map((f) => path.join(partialsDir, f))
    : [];
  htmlFiles.push(...partialFiles);

  const missingHtmlRefs = [];
  const i18nAttrRe = /\bdata-i18n(?:-(?:title|placeholder|aria-label))?\s*=\s*["']([^"']+)["']/g;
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

  // 2. Validate all static t('key') / t("key") calls in frontend/js/**/*.js (non-test, non-i18n-locale)
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  const missingJsRefs = [];
  if (fs.existsSync(jsDir)) {
    const jsFiles = walkFiles(jsDir, (n) => n.endsWith('.js') && !n.endsWith('_test.js'))
      .filter((p) => !p.startsWith(i18nDir + path.sep))
      .sort();
    const staticCallRe = /(?:^|[^\w$.])t\(\s*['"]([A-Za-z0-9_]+)['"]/gm;
    for (const fullPath of jsFiles) {
      const f = path.relative(jsDir, fullPath).replace(/\\/g, '/');
      const src = fs.readFileSync(fullPath, 'utf8');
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

  // 3. Flag unlocalized Japanese text/attributes in frontend/index.html and frontend/partials/*.html
  const jpRe = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
  const unlocalizedHtml = [];
  for (const p of htmlFiles) {
    const rel = path.relative(repoRoot, p);
    const stripped = fs.readFileSync(p, 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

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

  // 3b. Targeted checks for hardcoded Japanese UI literals in frontend/js/app.js + features/*.js
  const appJsPath = path.join(repoRoot, 'frontend', 'js', 'app.js');
  const featuresJsDir = path.join(repoRoot, 'frontend', 'js', 'features');
  const unlocalizedAppJs = [];
  if (fs.existsSync(appJsPath)) {
    const appSources = [fs.readFileSync(appJsPath, 'utf8')];
    if (fs.existsSync(featuresJsDir) && fs.statSync(featuresJsDir).isDirectory()) {
      for (const f of fs.readdirSync(featuresJsDir).filter((n) => n.endsWith('.js')).sort()) {
        appSources.push(fs.readFileSync(path.join(featuresJsDir, f), 'utf8'));
      }
    }
    const appSrc = appSources.join('\n');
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
    path.resolve(repoRoot, 'frontend', 'asset_manifest.json'),
    path.resolve(repoRoot, 'evals', 'checks', 'static_contract.mjs'),
    path.resolve(repoRoot, 'evals', 'checks', 'rules', 'i18n.mjs'),
  ]);
  if (fs.existsSync(i18nDir) && fs.statSync(i18nDir).isDirectory()) {
    for (const f of fs.readdirSync(i18nDir)) {
      excludePaths.add(path.resolve(i18nDir, f));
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

