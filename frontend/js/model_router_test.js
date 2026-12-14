const assert = require('node:assert/strict');
global.window = global;
const MR = require('./model_router.js');

(async function runTests() {
  // 1. Default thresholds when 0 or empty
  assert.deepEqual(MR.resolveThresholds({}), {
    fastMaxInputChars: 300,
    forceThinkingInputChars: 1500
  });
  assert.deepEqual(
    MR.resolveThresholds({ text: { fastMaxInputChars: 0, forceThinkingInputChars: '' } }),
    { fastMaxInputChars: 300, forceThinkingInputChars: 1500 }
  );
  assert.deepEqual(
    MR.resolveThresholds({ text: { fastMaxInputChars: 120, forceThinkingInputChars: 2000 } }),
    { fastMaxInputChars: 120, forceThinkingInputChars: 2000 }
  );

  // 2. Fallback to standard config when fast/thinking slots are empty
  const cfgBase = {
    text: { provider: 'syki-lite', baseUrl: 'syki-lite://local', model: 'syki-lite-v5', apiKey: 'k1', maxOutputChars: 0 },
    textFast: { provider: '', baseUrl: '', model: '', apiKey: '', maxOutputChars: 0 },
    textThinking: { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-3.8-flash', apiKey: 'gkey', maxOutputChars: 0 }
  };
  const fastCfg = MR.resolveTextModelConfig(cfgBase, 'fast');
  assert.equal(fastCfg.model, 'syki-lite-v5');
  assert.equal(fastCfg.maxOutputChars, 300);

  const thinkCfg = MR.resolveTextModelConfig(cfgBase, 'thinking');
  assert.equal(thinkCfg.model, 'gemini-3.8-flash');
  assert.equal(thinkCfg.maxOutputChars, 0); // thinking defaults to unlimited

  // Explicit thinking output limit overrides unlimited default
  const cfgThinkLimit = {
    ...cfgBase,
    textThinking: { ...cfgBase.textThinking, maxOutputChars: 2500 }
  };
  assert.equal(MR.resolveTextModelConfig(cfgThinkLimit, 'thinking').maxOutputChars, 2500);

  // 3. Routing: force thinking on long input even if decision would pick fast
  let decisionCalled = 0;
  const rForce = await MR.selectTextTierAsync({
    inputText: 'a'.repeat(1500),
    instruction: 'fix',
    config: cfgBase,
    decisionFn: async () => { decisionCalled += 1; return 'fast'; }
  });
  assert.equal(rForce.tier, 'thinking');
  assert.equal(rForce.by, 'length_force');
  assert.equal(decisionCalled, 0);

  // 4. Routing: decision preference on short input
  const rDec = await MR.selectTextTierAsync({
    inputText: 'なぜこの設計が良いのか深く考察して',
    instruction: '',
    config: cfgBase,
    decisionFn: async () => 'thinking'
  });
  assert.equal(rDec.tier, 'thinking');
  assert.equal(rDec.by, 'decision');

  // 5. Soft output limit injection (no injection when 0)
  const limited = MR.applySoftOutputLimit(fastCfg, 'hello', true);
  assert.ok(limited.cfg.systemPrompt.includes('300文字以内'));
  const unlimited = MR.applySoftOutputLimit(thinkCfg, 'hello', true);
  assert.equal(unlimited.cfg.systemPrompt, '');

  // 6. Unified resolveRoutePlanAsync: all local models installed
  const allCaps = { decisionInstalled: true, liteInstalled: true, filterInstalled: true };
  let seenChoices = [];
  const pLite = await MR.resolveRoutePlanAsync({
    inputText: '社内メモを要約して',
    instruction: '',
    opKind: 'ask',
    config: cfgBase,
    capabilities: allCaps,
    isCloud: true,
    decisionFn: async (req) => {
      seenChoices = req.choices.map(c => c.id);
      return { choiceId: 'local_lite', ok: true };
    }
  });
  assert.ok(seenChoices.includes('local_lite'));
  assert.ok(seenChoices.includes('standard_pii'));
  assert.equal(pLite.target, 'local_lite');
  assert.equal(pLite.useLocalLite, true);
  assert.equal(pLite.piiMode, 'skip_local');
  assert.equal(MR.resolveLocalLiteConfig(cfgBase).baseUrl, 'syki-lite://local');

  // 7. Unified route: cloud clean vs cloud PII
  const pClean = await MR.resolveRoutePlanAsync({
    inputText: 'Rustの所有権について教えて',
    config: cfgBase,
    capabilities: allCaps,
    isCloud: true,
    decisionFn: async () => ({ choiceId: 'fast', ok: true })
  });
  assert.equal(pClean.target, 'fast');
  assert.equal(pClean.piiMode, 'layer2_filter');

  const pPii = await MR.resolveRoutePlanAsync({
    inputText: '山田太郎様の契約書を修正して',
    config: cfgBase,
    capabilities: allCaps,
    isCloud: true,
    decisionFn: async () => ({ choiceId: 'thinking_pii', ok: true })
  });
  assert.equal(pPii.target, 'thinking');
  assert.equal(pPii.piiMode, 'layer2_filter');

  // 8. Uninstalled syki-lite & syki-filter: fail-closed Layer 2 on cloud, skip_local on local
  const noLiteNoFilter = { decisionInstalled: true, liteInstalled: false, filterInstalled: false };
  let limitedChoices = [];
  const pNoLite = await MR.resolveRoutePlanAsync({
    inputText: 'hello',
    config: cfgBase,
    capabilities: noLiteNoFilter,
    isCloud: true,
    decisionFn: async (req) => {
      limitedChoices = req.choices.map(c => c.id);
      return { choiceId: 'local_lite', ok: true }; // even if returned, must clamp safely
    }
  });
  assert.ok(!limitedChoices.includes('local_lite'));
  assert.ok(!limitedChoices.includes('standard_pii'));
  assert.equal(pNoLite.useLocalLite, false);
  assert.equal(pNoLite.target, 'standard');
  assert.equal(pNoLite.piiMode, 'layer2_filter');

  const pLocalNoFilter = await MR.resolveRoutePlanAsync({
    inputText: 'hello',
    config: cfgBase,
    capabilities: noLiteNoFilter,
    isCloud: false,
    decisionFn: async () => ({ choiceId: 'standard', ok: true })
  });
  assert.equal(pLocalNoFilter.piiMode, 'skip_local');

  // 9. Uninstalled syki-decision (or failure): fail-closed PII when filter is installed
  const pNoDec = await MR.resolveRoutePlanAsync({
    inputText: '短い質問',
    config: cfgBase,
    capabilities: { decisionInstalled: false, liteInstalled: false, filterInstalled: true },
    isCloud: true,
    decisionFn: async () => { throw new Error('should not be called'); }
  });
  assert.equal(pNoDec.target, 'fast');
  assert.equal(pNoDec.piiMode, 'layer2_filter');

  const pDecErr = await MR.resolveRoutePlanAsync({
    inputText: '短い質問',
    config: cfgBase,
    capabilities: allCaps,
    isCloud: true,
    decisionFn: async () => ({ choiceId: 'fast', ok: false })
  });
  assert.equal(pDecErr.piiMode, 'layer2_filter'); // fail-closed on decision failure

  console.log('model_router_test: all assertions passed');
})();
