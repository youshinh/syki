// Layer 1 static contract & compatibility fixture verification checks for syki.
// Run standalone: node evals/checks/static_contract.mjs [--json]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWorkflowHardeningChecks } from './workflow_hardening.mjs';
import {
  UNUSED_CSS_TOKEN_ALLOWLIST,
  checkAppJsPrunedCalls,
  checkCssPrunedSelectors,
  checkDeletedJsFiles,
  checkHtmlPrunedIds,
  checkImeGuardianPrunedSymbols,
  checkUnusedCssTokens,
  findPrunedCssSelectors,
} from './rules/prune.mjs';
import {
  checkCssDuplicateSelectors,
  checkModalTokenContract,
  checkZIndexTokenContract,
  collectDefinedCssCustomProperties,
  evaluateZIndexValue,
  findDuplicateCssSelectors,
  findModalButtonCursorViolations,
  findRadiusFallbackViolations,
  findUndefinedCssVarsInCss,
  findZIndexViolationsInCss,
  findZIndexViolationsInJs,
  parseRadiusTokens,
  parseZIndexTokens,
} from './rules/css.mjs';
import {
  checkBackendProxyPresent,
  checkFrontendAssetManifest,
  checkFrontendJsReferences,
  checkFrontendTestHelperContract,
  checkHtmlAssetsResolve,
  checkHtmlDivBalance,
  checkJsSyntax,
  checkPluginJsSyntax,
  checkScriptsJsSyntax,
  findDisallowedTestHelperBoilerplate,
} from './rules/frontend.mjs';
import { checkI18nContract } from './rules/i18n.mjs';
import {
  checkFixturesValid,
  checkRustStaticPattern,
  checkRustWorkspace,
} from './rules/rust.mjs';
import {
  FILE_SIZE_LIMITS,
  checkFileSizeGuardrails,
} from './rules/file_size_guardrails.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..', '..');

export {
  FILE_SIZE_LIMITS,
  UNUSED_CSS_TOKEN_ALLOWLIST,
  checkAppJsPrunedCalls,
  checkCssDuplicateSelectors,
  checkCssPrunedSelectors,
  checkFileSizeGuardrails,
  checkFrontendAssetManifest,
  checkFrontendJsReferences,
  checkFrontendTestHelperContract,
  checkI18nContract,
  checkImeGuardianPrunedSymbols,
  checkModalTokenContract,
  checkPluginJsSyntax,
  checkScriptsJsSyntax,
  checkUnusedCssTokens,
  checkZIndexTokenContract,
  collectDefinedCssCustomProperties,
  evaluateZIndexValue,
  findDisallowedTestHelperBoilerplate,
  findDuplicateCssSelectors,
  findModalButtonCursorViolations,
  findPrunedCssSelectors,
  findRadiusFallbackViolations,
  findUndefinedCssVarsInCss,
  findZIndexViolationsInCss,
  findZIndexViolationsInJs,
  parseRadiusTokens,
  parseZIndexTokens,
};

export function runStaticChecks(repoRoot = DEFAULT_ROOT) {
  const checks = {
    'prune.deleted_js_files': checkDeletedJsFiles(repoRoot),
    'prune.html_pruned_ids': checkHtmlPrunedIds(repoRoot),
    'prune.app_js_pruned_calls': checkAppJsPrunedCalls(repoRoot),
    'prune.ime_guardian_pruned_symbols': checkImeGuardianPrunedSymbols(repoRoot),
    'prune.css_pruned_selectors': checkCssPrunedSelectors(repoRoot),
    'frontend.css_duplicate_selectors': checkCssDuplicateSelectors(repoRoot),
    'prune.unused_css_tokens': checkUnusedCssTokens(repoRoot),
    'frontend.z_index_tokens': checkZIndexTokenContract(repoRoot),
    'frontend.modal_tokens': checkModalTokenContract(repoRoot),
    'frontend.html_assets_resolve': checkHtmlAssetsResolve(repoRoot),
    'frontend.js_referenced': checkFrontendJsReferences(repoRoot),
    'frontend.asset_manifest': checkFrontendAssetManifest(repoRoot),
    'frontend.html_div_balance': checkHtmlDivBalance(repoRoot),
    'frontend.js_syntax': checkJsSyntax(repoRoot),
    'frontend.test_helper_contract': checkFrontendTestHelperContract(repoRoot),
    'plugins.js_syntax': checkPluginJsSyntax(repoRoot),
    'scripts.js_syntax': checkScriptsJsSyntax(repoRoot),
    'frontend.i18n_contract': checkI18nContract(repoRoot),
    'seam.backend_proxy_present': checkBackendProxyPresent(repoRoot),
    'fixtures.v1_valid': checkFixturesValid(repoRoot),
    'rust.workspace_present': checkRustWorkspace(repoRoot),
    'rust.zero_powershell_static': checkRustStaticPattern(repoRoot, /powershell(?:\.exe)?/i, 'powershell'),
    'rust.zero_macos_static': checkRustStaticPattern(repoRoot, /target_os\s*=\s*"macos"|\b(?:objc|cocoa|core_foundation)\b/i, 'macOS/objc'),
    'guardrails.file_size_limits': checkFileSizeGuardrails(repoRoot),
    ...runWorkflowHardeningChecks(repoRoot),
  };
  const keys = Object.keys(checks);
  const passed = keys.filter((k) => checks[k].ok).length;
  return { checks, passed, total: keys.length };
}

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
