// Layer 1 static contract & compatibility fixture verification checks for syki.
// Auto-discovers rule modules from evals/checks/rules/*.mjs by directory scan.
// Run standalone: node evals/checks/static_contract.mjs [--json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..', '..');
const DEFAULT_RULES_DIR = path.join(HERE, 'rules');

export function listRuleModuleFiles(rulesDir = DEFAULT_RULES_DIR) {
  if (!fs.existsSync(rulesDir)) return [];
  return fs
    .readdirSync(rulesDir, { withFileTypes: true })
    .filter(
      (ent) =>
        ent.isFile() &&
        ent.name.endsWith('.mjs') &&
        !ent.name.startsWith('.') &&
        !ent.name.startsWith('_') &&
        !ent.name.endsWith('_test.mjs')
    )
    .map((ent) => path.join(rulesDir, ent.name))
    .sort();
}

export async function loadRuleModules(rulesDir = DEFAULT_RULES_DIR) {
  const files = listRuleModuleFiles(rulesDir);
  const loaded = [];
  for (const filePath of files) {
    const mod = await import(pathToFileURL(filePath).href);
    if (typeof mod.run === 'function') {
      loaded.push({ filePath, run: mod.run });
    }
  }
  return loaded;
}

const DISCOVERED_RULES = await loadRuleModules(DEFAULT_RULES_DIR);

export function runStaticChecksFromModules(repoRoot, ruleModules) {
  const checks = {};
  for (const mod of ruleModules) {
    const out = mod.run(repoRoot);
    if (out && typeof out === 'object') {
      Object.assign(checks, out);
    }
  }
  const keys = Object.keys(checks);
  const passed = keys.filter((k) => checks[k].ok).length;
  return { checks, passed, total: keys.length };
}

export function runStaticChecks(repoRoot = DEFAULT_ROOT) {
  return runStaticChecksFromModules(repoRoot, DISCOVERED_RULES);
}

// Re-export rule functions for existing contract unit tests under tests/*_test.mjs.
export {
  UNUSED_CSS_TOKEN_ALLOWLIST,
  checkAppJsPrunedCalls,
  checkCssPrunedSelectors,
  checkHtmlPrunedIds,
  checkImeGuardianPrunedSymbols,
  checkUnusedCssTokens,
  findPrunedCssSelectors,
} from './rules/01_prune.mjs';
export {
  checkBootCssInitialHidingContract,
  checkCssDuplicateSelectors,
  checkModalTokenContract,
  checkZIndexTokenContract,
  collectDefinedCssCustomProperties,
  evaluateZIndexValue,
  findCrossFileShadowedCssProperties,
  findDuplicateCssSelectors,
  findModalButtonCursorViolations,
  findRadiusFallbackViolations,
  findUndefinedCssVarsInCss,
  findZIndexViolationsInCss,
  findZIndexViolationsInJs,
  parseRadiusTokens,
  parseZIndexTokens,
  splitCssSelectorList,
} from './rules/02_css_tokens.mjs';
export {
  checkFrontendAssetManifest,
  checkFrontendJsReferences,
  checkHtmlDivBalance,
} from './rules/03_frontend_assets.mjs';
export {
  checkFrontendTestHelperContract,
  checkScriptsJsSyntax,
  findDisallowedTestHelperBoilerplate,
} from './rules/04_syntax_and_tests.mjs';
export { checkI18nContract } from './rules/05_i18n.mjs';
export { checkBackendProxyRpcParity } from './rules/06_seam_and_fixtures.mjs';
export {
  RUST_DEAD_PUB_ALLOWLIST,
  checkNextestFilterContract,
  checkRustDeadPubFunctions,
} from './rules/07_rust_workspace.mjs';
export {
  DEFERRED_HOST_META_KEYS,
  checkDeferredBridgeContract,
} from './rules/09_deferred_bridge.mjs';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = runStaticChecks(DEFAULT_ROOT);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    for (const [id, c] of Object.entries(res.checks)) {
      console.log(`${c.ok ? 'PASS' : c.status.toUpperCase()}  ${id}: ${c.detail}`);
    }
    console.log(`\n${res.passed}/${res.total} static contract check(s) passed.`);
  }
  process.exit(res.passed === res.total ? 0 : 1);
}
