'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const IntentRouter = require('./intent_router.js');

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v))
  };
}

test('matchFastRule: 0ms deterministic short-circuits and slash bypass', () => {
  assert.equal(IntentRouter.matchFastRule('/summarize'), null);
  assert.equal(IntentRouter.matchFastRule('@skill do something'), null);

  const grepRes = IntentRouter.matchFastRule('grep rpc_dispatch');
  assert.equal(grepRes.route, 'search_grep');
  assert.equal(grepRes.by, 'rule');
  assert.equal(grepRes.query, 'rpc_dispatch');

  const semRes = IntentRouter.matchFastRule('昨日のタイムアウトの件を意味検索して');
  assert.equal(semRes.route, 'search_semantic');
  assert.equal(semRes.query, '昨日のタイムアウトの件');

  const diagRes = IntentRouter.matchFastRule('認証フローを図にして');
  assert.equal(diagRes.route, 'diagram');

  const agentRes = IntentRouter.matchFastRule('エージェントにテスト修正を依頼');
  assert.equal(agentRes.route, 'send_agent');

  const editSel = IntentRouter.matchFastRule('議事録にして', { hasSelection: true });
  assert.equal(editSel.route, 'edit_note');
  assert.equal(editSel.by, 'rule');

  assert.equal(IntentRouter.matchFastRule('議事録にして', { hasSelection: false }), null);

  const bulletSel = IntentRouter.matchFastRule('箇条書きにまとめて', { hasSelection: true });
  assert.equal(bulletSel.route, 'edit_note');

  const cliRes = IntentRouter.matchFastRule('ping確認して、疎通状態整理して', { hasSelection: true });
  assert.equal(cliRes.route, 'run_cli');
  assert.equal(cliRes.by, 'rule');

  const infoRes = IntentRouter.matchFastRule('この構成をインフォグラフィックにして', { hasSelection: true });
  assert.equal(infoRes.route, 'infographic');
  assert.equal(infoRes.by, 'rule');

  assert.equal(IntentRouter.INTENT_CHOICES.length, 8);
});

test('extractSearchQuery strips Japanese and English search wrappers', () => {
  assert.equal(IntentRouter.extractSearchQuery('grep foo_bar'), 'foo_bar');
  assert.equal(IntentRouter.extractSearchQuery('起動速度のメモを探して'), '起動速度');
  assert.equal(IntentRouter.extractSearchQuery('search for auth middleware'), 'auth middleware');
  assert.equal(IntentRouter.extractSearchQuery('検索して'), '検索して');
});

test('IntentHistory: lazy load, cap at 16, and formatHistoryHint', () => {
  const storage = makeMemoryStorage();
  for (let i = 0; i < 20; i++) {
    const entry = { id: `id_${i}`, text: `item ${i}`, route: 'ask_ai', by: 'decision' };
    if (i === 19) entry.correctedTo = 'diagram';
    IntentRouter.recordIntent(entry, storage);
  }
  const list = IntentRouter.loadHistory(storage);
  assert.equal(list.length, 16);
  assert.equal(list[0].id, 'id_4');

  const hint = IntentRouter.formatHistoryHint(list, 5);
  assert.match(hint, /diagram \(corrected from ask_ai\)/);
});

test('buildDecisionPayload includes UI state and recent history', () => {
  const payload = IntentRouter.buildDecisionPayload(
    'これを短くまとめて',
    {
      source: 'bar_voice',
      hasSelection: true,
      selectionChars: 42,
      selectionPreview: '長い文章のサンプルテキスト',
      activeFile: 'notes.md',
      hasEditorContent: true,
      rightPane: 'agent',
      agentRunning: true
    },
    [{ text: '箇条書きにして', route: 'ask_ai', correctedTo: 'edit_note' }]
  );
  assert.match(payload, /source=bar_voice/);
  assert.match(payload, /hasSelection=true\(42ch\)/);
  assert.match(payload, /agentRunning=true/);
  assert.match(payload, /edit_note \(corrected from ask_ai\)/);
  assert.match(payload, /これを短くまとめて/);
});

test('routeIntent: calls queryDecision for ambiguous input and falls back safely', async () => {
  const storage = makeMemoryStorage();
  let called = 0;
  const res = await IntentRouter.routeIntent({
    input: '先週の会議メモどこだっけ',
    uiState: { source: 'bar_text', hasSelection: false, rightPane: 'closed', agentRunning: false },
    enabled: true,
    storage,
    queryDecision: async () => {
      called++;
      return { choiceId: 'search_semantic', by: 'decision', ok: true };
    }
  });
  assert.equal(called, 1);
  assert.equal(res.route, 'search_semantic');
  assert.equal(res.by, 'decision');
  assert.ok(res.historyId);

  const disabledRes = await IntentRouter.routeIntent({
    input: '何でもいい',
    enabled: false,
    queryDecision: async () => { throw new Error('should not be called'); }
  });
  assert.equal(disabledRes.route, 'ask_ai');
  assert.equal(disabledRes.by, 'bypass');

  const errRes = await IntentRouter.routeIntent({
    input: '曖昧な入力',
    enabled: true,
    storage,
    queryDecision: async () => { throw new Error('network timeout'); }
  });
  assert.equal(errRes.route, 'ask_ai');
  assert.equal(errRes.by, 'fallback');
});

test('matchFastRule: identifier/dotfile grep and non-selected ask_ai shortcuts', () => {
  const symGrep = IntentRouter.matchFastRule('VPN_TIMEOUT_SEC が書かれている過去メモを探して', { hasSelection: false });
  assert.equal(symGrep.route, 'search_grep');
  assert.equal(symGrep.by, 'rule');

  const dotGrep = IntentRouter.matchFastRule('.env.production が書かれたメモを探して', { hasSelection: false });
  assert.equal(dotGrep.route, 'search_grep');

  const draftAsk = IntentRouter.matchFastRule('リモートワーク導入の社内規定案のたたき台を作って', { hasSelection: false });
  assert.equal(draftAsk.route, 'ask_ai');
  assert.equal(draftAsk.by, 'rule');

  const checklistAsk = IntentRouter.matchFastRule('これの監査チェック観点を洗い出して', { hasSelection: false });
  assert.equal(checklistAsk.route, 'ask_ai');

  // S3.2: explanation/question with selection should not be hijacked by "わかりやすく" -> edit_note
  assert.equal(
    IntentRouter.matchFastRule('このコードが何をしているか初心者向けにわかりやすく説明して', { hasSelection: true }),
    null
  );
  const explicitRewrite = IntentRouter.matchFastRule('初心者向けにわかりやすく書き換えて', { hasSelection: true });
  assert.equal(explicitRewrite.route, 'edit_note');
});

test('routeIntent: low-confidence search_semantic without search hints falls back to ask_ai', async () => {
  const storage = makeMemoryStorage();
  const lowRes = await IntentRouter.routeIntent({
    input: '新しい認証設計案について整理しよう',
    uiState: { source: 'bar_text', hasSelection: false, rightPane: 'closed', agentRunning: false },
    enabled: true,
    storage,
    queryDecision: async () => ({ choiceId: 'search_semantic', by: 'model', ok: true, topProb: 0.42 })
  });
  assert.equal(lowRes.route, 'ask_ai');
  assert.equal(lowRes.by, 'decision_guard');

  const highRes = await IntentRouter.routeIntent({
    input: '認証設計の件を確認したい',
    uiState: { source: 'bar_text', hasSelection: false, rightPane: 'closed', agentRunning: false },
    enabled: true,
    storage,
    queryDecision: async () => ({ choiceId: 'search_semantic', by: 'model', ok: true, topProb: 0.86 })
  });
  assert.equal(highRes.route, 'search_semantic');
  assert.equal(highRes.by, 'model');
});

test('recordCorrection updates history entry and subsequent routeIntent payload includes correction hint', async () => {
  const storage = makeMemoryStorage();
  const first = await IntentRouter.routeIntent({
    input: 'Explain what this paragraph implies about our rollout plan',
    uiState: { source: 'bar_text', hasSelection: true, selectionChars: 50, rightPane: 'closed', agentRunning: false },
    enabled: true,
    storage,
    queryDecision: async () => ({ choiceId: 'edit_note', by: 'decision', ok: true, topProb: 0.8 })
  });
  assert.equal(first.route, 'edit_note');
  assert.ok(first.historyId);

  // Reject invalid routes
  assert.equal(IntentRouter.recordCorrection(first.historyId, 'nonexistent_route', storage), false);

  // Record user override to ask_ai
  assert.equal(IntentRouter.recordCorrection(first.historyId, 'ask_ai', storage), true);
  const history = IntentRouter.loadHistory(storage);
  const entry = history.find((h) => h.id === first.historyId);
  assert.ok(entry);
  assert.equal(entry.correctedTo, 'ask_ai');
  assert.ok(typeof entry.correctedAt === 'number');

  // Subsequent routing payload must include the recorded correction hint
  let capturedPayload = '';
  await IntentRouter.routeIntent({
    input: 'What are the risks in this paragraph?',
    uiState: { source: 'bar_text', hasSelection: true, selectionChars: 40, rightPane: 'closed', agentRunning: false },
    enabled: true,
    storage,
    queryDecision: async (req) => {
      capturedPayload = req.input;
      return { choiceId: 'ask_ai', by: 'decision', ok: true, topProb: 0.92 };
    }
  });
  assert.match(capturedPayload, /\[Recent History\]/);
  assert.match(capturedPayload, /ask_ai \(corrected from edit_note\)/);

  // Fallback creation when historyId is not found in storage
  assert.equal(
    IntentRouter.recordCorrection('missing_id', 'ask_ai', {
      storage,
      text: 'Summarize our discussion',
      route: 'run_cli'
    }),
    true
  );
  const updated = IntentRouter.loadHistory(storage);
  assert.ok(updated.some((h) => h.id === 'missing_id' && h.correctedTo === 'ask_ai' && h.route === 'run_cli'));
});

test('routeIntent checks saved corrections before matchFastRule and bypasses queryDecision', async () => {
  const storage = makeMemoryStorage();
  let decisionCalls = 0;

  // Initial submission matches fast rule (run_cli via "curl")
  const first = await IntentRouter.routeIntent({
    input: 'Explain how curl handles HTTP/2 redirects',
    uiState: { source: 'bar_text', hasSelection: false, rightPane: 'closed', agentRunning: false },
    enabled: true,
    storage,
    queryDecision: async () => {
      decisionCalls++;
      return { choiceId: 'run_cli', by: 'decision', ok: true };
    }
  });
  assert.equal(first.route, 'run_cli');
  assert.equal(first.by, 'rule');
  assert.ok(first.historyId);
  assert.equal(decisionCalls, 0);

  // User clicks "Ask AI instead"
  assert.equal(IntentRouter.recordCorrection(first.historyId, 'ask_ai', storage), true);

  // Repeating the same prompt (even with extra whitespace / different casing) honors saved correction
  const repeated = await IntentRouter.routeIntent({
    input: '  explain how   CURL handles HTTP/2 redirects ',
    uiState: { source: 'bar_text', hasSelection: false, rightPane: 'closed', agentRunning: false },
    enabled: true,
    storage,
    queryDecision: async () => {
      decisionCalls++;
      throw new Error('queryDecision must not be called when a saved correction matches');
    }
  });
  assert.equal(repeated.route, 'ask_ai');
  assert.equal(repeated.by, 'correction');
  assert.equal(repeated.historyId, first.historyId);
  assert.equal(decisionCalls, 0);

  // Most recent correction wins if the user overrides again
  IntentRouter.recordIntent({
    id: 'ih_newer',
    text: 'Explain how curl handles HTTP/2 redirects',
    route: 'ask_ai',
    by: 'correction',
    correctedTo: 'diagram'
  }, storage);
  const newest = await IntentRouter.routeIntent({
    input: 'Explain how curl handles HTTP/2 redirects',
    uiState: { source: 'bar_text', hasSelection: false, rightPane: 'closed', agentRunning: false },
    enabled: true,
    storage
  });
  assert.equal(newest.route, 'diagram');
  assert.equal(newest.by, 'correction');
  assert.equal(newest.historyId, 'ih_newer');

  // Slash and @ commands must still bypass intent routing even if history exists
  IntentRouter.recordIntent({
    id: 'ih_slash',
    text: '/summarize',
    route: 'ask_ai',
    by: 'correction',
    correctedTo: 'diagram'
  }, storage);
  const slashRes = await IntentRouter.routeIntent({
    input: '/summarize',
    enabled: true,
    storage
  });
  assert.equal(slashRes.route, 'ask_ai');
  assert.equal(slashRes.by, 'bypass');

  const atRes = await IntentRouter.routeIntent({
    input: '@skill check curl',
    enabled: true,
    storage
  });
  assert.equal(atRes.route, 'ask_ai');
  assert.equal(atRes.by, 'bypass');
});
