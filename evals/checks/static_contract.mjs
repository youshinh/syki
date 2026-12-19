// Layer 1 static contract & compatibility fixture verification checks for syki.
// Run standalone: node evals/checks/static_contract.mjs [--json]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWorkflowHardeningChecks } from './workflow_hardening.mjs';
import {
  checkDeletedJsFiles,
  checkHtmlPrunedIds,
  checkAppJsPrunedCalls,
  checkImeGuardianPrunedSymbols,
  findPrunedCssSelectors,
  checkCssPrunedSelectors,
} from './rules/prune.mjs';
import {
  findDuplicateCssSelectors,
  findCrossFileShadowedCssProperties,
  checkCssDuplicateSelectors,
  UNUSED_CSS_TOKEN_ALLOWLIST,
  checkUnusedCssTokens,
  parseZIndexTokens,
  evaluateZIndexValue,
  findZIndexViolationsInCss,
  findZIndexViolationsInJs,
  checkZIndexTokenContract,
  parseRadiusTokens,
  collectDefinedCssCustomProperties,
  findModalButtonCursorViolations,
  findRadiusFallbackViolations,
  findUndefinedCssVarsInCss,
  checkModalTokenContract,
} from './rules/css.mjs';
import {
  checkHtmlAssetsResolve,
  checkHtmlDivBalance,
  checkFrontendJsReferences,
  checkFrontendAssetManifest,
  checkJsSyntax,
  checkPluginJsSyntax,
  checkScriptsJsSyntax,
  checkBackendProxyPresent,
  findDisallowedTestHelperBoilerplate,
  checkFrontendTestHelperContract,
} from './rules/frontend.mjs';
import { checkI18nContract } from './rules/i18n.mjs';
import {
  checkFixturesValid,
  checkRustWorkspace,
  checkRustStaticPattern,
} from './rules/rust_and_fixtures.mjs';
import {
  FILE_SIZE_GUARDRAILS,
  countFileLines,
  checkFileSizeGuardrails,
} from './rules/file_size_guardrails.mjs';

export {
  checkHtmlPrunedIds,
  checkAppJsPrunedCalls,
  checkImeGuardianPrunedSymbols,
  findPrunedCssSelectors,
  checkCssPrunedSelectors,
  findDuplicateCssSelectors,
  findCrossFileShadowedCssProperties,
  checkCssDuplicateSelectors,
  UNUSED_CSS_TOKEN_ALLOWLIST,
  checkUnusedCssTokens,
  parseZIndexTokens,
  evaluateZIndexValue,
  findZIndexViolationsInCss,
  findZIndexViolationsInJs,
  checkZIndexTokenContract,
  parseRadiusTokens,
  collectDefinedCssCustomProperties,
  findModalButtonCursorViolations,
  findRadiusFallbackViolations,
  findUndefinedCssVarsInCss,
  checkModalTokenContract,
  checkHtmlDivBalance,
  checkFrontendJsReferences,
  checkFrontendAssetManifest,
  checkPluginJsSyntax,
  checkScriptsJsSyntax,
  checkI18nContract,
  findDisallowedTestHelperBoilerplate,
  checkFrontendTestHelperContract,
  FILE_SIZE_GUARDRAILS,
  countFileLines,
  checkFileSizeGuardrails,
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..', '..');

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
    'repo.file_size_guardrails': checkFileSizeGuardrails(repoRoot),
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
