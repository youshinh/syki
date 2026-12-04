const test = require('node:test');
const assert = require('node:assert/strict');
const EditLedger = require('./edit_ledger.js');

function makeFakeEditor(initialValue) {
  const listeners = {};
  return {
    value: initialValue,
    addEventListener(ev, fn) {
      listeners[ev] = listeners[ev] || new Set();
      listeners[ev].add(fn);
    },
    removeEventListener(ev, fn) {
      if (listeners[ev]) listeners[ev].delete(fn);
    },
    emitInput(nextValue) {
      this.value = nextValue;
      if (listeners.input) {
        for (const fn of Array.from(listeners.input)) fn();
      }
    },
  };
}

test('EditLedger: disabled opt-in emits nothing', () => {
  let called = 0;
  const ed = makeFakeEditor('after');
  const res = EditLedger.trackLanding({
    enabled: false,
    reqId: 'llm_1',
    reqInfo: { originalText: 'before', isRewrite: true, prompt: 'fix' },
    aiOutput: 'after',
    editor: ed,
    sink: () => { called++; },
  });
  assert.equal(res, null);
  assert.equal(called, 0);
});

test('EditLedger: detects accepted, edited, undone, and masks vision prompt', async () => {
  const records = [];
  const sink = (line) => records.push(JSON.parse(line));

  // 1. Accepted (unmodified)
  const ed1 = makeFakeEditor('prefix\nCLEANED_OUT\nsuffix');
  const t1 = EditLedger.trackLanding({
    enabled: true,
    reqId: 'llm_1',
    reqInfo: { originalText: 'MESSY_IN', isRewrite: true, prompt: 'clean up', tabPath: 'C:/scraps/a.md' },
    aiOutput: 'CLEANED_OUT',
    landingIdx: 7,
    modelId: 'syki-lite-v3',
    editor: ed1,
    settleWindowMs: 30,
    sink,
  });
  t1.finalize();

  // 2. Edited by user within settle window
  const ed2 = makeFakeEditor('prefix\nAI_DRAFT\nsuffix');
  const t2 = EditLedger.trackLanding({
    enabled: true,
    reqId: 'llm_2',
    reqInfo: { originalText: 'RAW', isCorrection: true, prompt: 'correct' },
    aiOutput: 'AI_DRAFT',
    landingIdx: 7,
    modelId: 'syki-lite-v3',
    editor: ed2,
    settleWindowMs: 500,
    sink,
  });
  ed2.value = 'prefix\nAI_EDITED_BY_USER\nsuffix';
  t2.finalize();

  // 3. Undone (Ctrl+Z back to originalText)
  const ed3 = makeFakeEditor('prefix\nBAD_AI\nsuffix');
  EditLedger.trackLanding({
    enabled: true,
    reqId: 'llm_3',
    reqInfo: { originalText: 'ORIG_TEXT', isRewrite: true, prompt: 'rewrite' },
    aiOutput: 'BAD_AI',
    landingIdx: 7,
    modelId: 'syki-lite-v3',
    editor: ed3,
    settleWindowMs: 500,
    sink,
  });
  ed3.emitInput('prefix\nORIG_TEXT\nsuffix');

  // 4. Vision/OCR redacts prompt
  const ed4 = makeFakeEditor('OCR_RESULT');
  const t4 = EditLedger.trackLanding({
    enabled: true,
    reqId: 'ocr_1',
    reqInfo: { originalText: '', prompt: 'SECRET_BASE64_IMAGE' },
    aiOutput: 'OCR_RESULT',
    landingIdx: 0,
    editor: ed4,
    settleWindowMs: 500,
    sink,
  });
  t4.finalize();

  assert.equal(records.length, 4);
  assert.equal(records[0].v, 1);
  assert.equal(records[0].op, 'rewrite');
  assert.equal(records[0].tab_kind, 'scrap');
  assert.equal(records[0].outcome, 'accepted');
  assert.equal(records[0].edit_ratio, 0);
  assert.ok(records[0].context_hash.startsWith('fnv1a64:'));

  assert.equal(records[1].op, 'correction');
  assert.equal(records[1].outcome, 'edited');
  assert.equal(records[1].final_text, 'AI_EDITED_BY_USER');
  assert.ok(records[1].edit_ratio > 0 && records[1].edit_ratio < 1);

  assert.equal(records[2].outcome, 'undone');
  assert.equal(records[2].final_text, 'ORIG_TEXT');

  assert.equal(records[3].op, 'ocr');
  assert.equal(records[3].prompt, '[redacted:vision]');
});

test('EditLedger: records normalized injected_nerves, nerve_version, and slot', () => {
  const records = [];
  const sink = (line) => records.push(JSON.parse(line));
  const ed = makeFakeEditor('OUT');
  const t = EditLedger.trackLanding({
    enabled: true,
    reqId: 'rewrite_nerve_1',
    reqInfo: {
      originalText: 'IN',
      isRewrite: true,
      prompt: 'summarize',
      slot: '4',
      nerveVersion: 12,
      injectedNerves: [
        { id: 'n_a10f', kind: 'N', hint: '前置きなし・3項目箇条書き' },
        'n_legacy',
      ],
    },
    aiOutput: 'OUT',
    landingIdx: 0,
    modelId: 'syki-lite-v4',
    editor: ed,
    settleWindowMs: 500,
    sink,
  });
  t.finalize();

  assert.equal(records.length, 1);
  assert.equal(records[0].v, 1);
  assert.equal(records[0].slot, '4');
  assert.equal(records[0].nerve_version, 12);
  assert.deepEqual(records[0].injected_nerves, [
    { id: 'n_a10f', kind: 'N', hint: '前置きなし・3項目箇条書き' },
    { id: 'n_legacy', kind: 'N', hint: '' },
  ]);
});
