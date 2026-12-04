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

  console.log('model_router_test: all assertions passed');
})();
