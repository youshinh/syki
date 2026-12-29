// Unit tests for pii_masker.js: deterministic local PII masking & restoration.
const assert = require('node:assert/strict');

global.window = global;
const PM = require('./pii_masker.js');

// ---- empty / no-hit fast path -----------------------------------------------------------------------
(function testEmptyAndNoHitFastPath() {
  const emptyRes = PM.maskText('');
  assert.deepEqual(emptyRes, { maskedText: '', mappings: [], hitCount: 0 });

  const nullRes = PM.maskText(null);
  assert.deepEqual(nullRes, { maskedText: '', mappings: [], hitCount: 0 });

  const plain = '今日は2026-12-04の議事録を整理します。Markdownの**太字**もそのままです。';
  const noHit = PM.maskText(plain);
  assert.equal(noHit.hitCount, 0);
  assert.equal(noHit.maskedText, plain);
  assert.deepEqual(noHit.mappings, []);

  assert.equal(PM.unmaskText(null, noHit.mappings), '');
  assert.equal(PM.unmaskText('', noHit.mappings), '');
  assert.equal(PM.unmaskText(plain, null), plain);
  assert.equal(PM.unmaskText(plain, []), plain);
})();

// ---- built-in regex PII detection ------------------------------------------------------------------
(function testRegexPiiDetection() {
  const input = [
    '連絡先: tanaka.taro+work@example.co.jp / sub@corp.example.com',
    '携帯: 090-1234-5678 / 固定: 03-1234-5678 / フリーダイヤル: 0120-123-456',
    '住所: 〒100-0001 東京都千代田区千代田1-1',
    '別住所: 大阪府大阪市北区梅田1-2-3',
    'マイナンバー風: 123456789012 / カード風: 4111-2222-3333-4444',
    'APIキー: sk-proj-abcdef1234567890 / ghp_1234567890abcdef1234 / AIzaSyD1234567890abcdefg',
    'ヘッダ: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'
  ].join('\n');

  const res = PM.maskText(input);
  assert.equal(res.hitCount, 13);

  // Ensure no raw PII remains in maskedText.
  [
    'tanaka.taro+work@example.co.jp',
    'sub@corp.example.com',
    '090-1234-5678',
    '03-1234-5678',
    '0120-123-456',
    '100-0001',
    '東京都千代田区千代田1-1',
    '大阪府大阪市北区梅田1-2-3',
    '123456789012',
    '4111-2222-3333-4444',
    'sk-proj-abcdef1234567890',
    'ghp_1234567890abcdef1234',
    'AIzaSyD1234567890abcdefg',
    'eyJhbGciOiJIUzI1NiJ9'
  ].forEach((secret) => {
    assert.ok(!res.maskedText.includes(secret), 'PII survived masking: ' + secret);
  });

  // Check expected non-Markdown-colliding placeholders.
  assert.ok(res.maskedText.includes('[[MAIL_A]]'));
  assert.ok(res.maskedText.includes('[[MAIL_B]]'));
  assert.ok(res.maskedText.includes('[[TEL_A]]'));
  assert.ok(res.maskedText.includes('[[TEL_B]]'));
  assert.ok(res.maskedText.includes('[[TEL_C]]'));
  assert.ok(res.maskedText.includes('[[ADDR_A]]'));
  assert.ok(res.maskedText.includes('[[ADDR_B]]'));
  assert.ok(res.maskedText.includes('[[ID_A]]'));
  assert.ok(res.maskedText.includes('[[ID_B]]'));
  assert.ok(res.maskedText.includes('[[KEY_A]]'));
  assert.ok(res.maskedText.includes('[[KEY_B]]'));
  assert.ok(res.maskedText.includes('[[KEY_C]]'));
  assert.ok(res.maskedText.includes('[[KEY_D]]'));

  // Round-trip restoration.
  assert.equal(PM.unmaskText(res.maskedText, res.mappings), input);
})();

// ---- custom dictionary longest-match priority & repeated-occurrence consistency --------------------
(function testCustomDictionaryPriorityAndConsistency() {
  const text = '株式会社〇〇開発の田中様は株式会社〇〇開発の担当者です。親会社の〇〇とも連携します。案件Xも確認。';
  const res = PM.maskText(text, {
    customEntries: [
      { term: '〇〇', category: 'org' },
      { term: '株式会社〇〇開発', category: 'org' },
      { term: '田中', category: 'person' },
      '案件X'
    ]
  });

  assert.equal(res.hitCount, 5);
  assert.equal(
    res.maskedText,
    '[[ORG_A]]の[[PER_A]]様は[[ORG_A]]の担当者です。親会社の[[ORG_B]]とも連携します。[[CUSTOM_A]]も確認。'
  );

  const orgA = res.mappings.find((m) => m.token === '[[ORG_A]]');
  assert.deepEqual(orgA, {
    token: '[[ORG_A]]',
    original: '株式会社〇〇開発',
    category: 'org',
    count: 2
  });

  assert.equal(PM.unmaskText(res.maskedText, res.mappings), text);
})();

// ---- enabledCategories filtering & AA+ label rollover ----------------------------------------------
(function testEnabledCategoriesAndLabelRollover() {
  const emails = Array.from({ length: 28 }, (_, i) => `user${i}@example.com`).join(' ');
  const res = PM.maskText(emails + ' 090-1111-2222', {
    enabledCategories: { phone: false }
  });

  assert.equal(res.hitCount, 28);
  assert.ok(res.maskedText.includes('[[MAIL_A]]'));
  assert.ok(res.maskedText.includes('[[MAIL_Z]]'));
  assert.ok(res.maskedText.includes('[[MAIL_AA]]'));
  assert.ok(res.maskedText.includes('[[MAIL_AB]]'));
  assert.ok(res.maskedText.includes('090-1111-2222'), 'disabled category must remain unmasked');
  assert.equal(PM.unmaskText(res.maskedText, res.mappings), emails + ' 090-1111-2222');
})();

// ---- round-trip fidelity with $ patterns and nested placeholder-like strings -----------------------
(function testRoundTripFidelityWithDollarAndTokenStrings() {
  const input = '秘密値 $1 $& $$ と [[ORG_B]] を含む文字列と mail@example.com を送信';
  const res = PM.maskText(input, {
    customEntries: [
      { term: '秘密値 $1 $& $$ と [[ORG_B]]', category: 'project' }
    ]
  });

  assert.equal(res.hitCount, 2);
  assert.equal(res.maskedText, '[[PRJ_A]] を含む文字列と [[MAIL_A]] を送信');

  // Simulated cloud LLM response reordering & duplicating placeholders.
  const cloudReply = '確認しました: [[MAIL_A]] 宛てに [[PRJ_A]] を共有してください（再掲: [[PRJ_A]]）。';
  const restored = PM.unmaskText(cloudReply, res.mappings);
  assert.equal(
    restored,
    '確認しました: mail@example.com 宛てに 秘密値 $1 $& $$ と [[ORG_B]] を共有してください（再掲: 秘密値 $1 $& $$ と [[ORG_B]]）。'
  );
})();

// ---- dictionary load / save / normalize with mock storage ------------------------------------------
(function testDictionaryStorageHelpers() {
  const map = Object.create(null);
  const mockStorage = {
    getItem(k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
    setItem(k, v) { map[k] = String(v); }
  };

  assert.deepEqual(PM.loadDictionary(mockStorage), []);

  const normalized = PM.normalizeDictionary([
    '  株式会社テスト  ',
    { term: '株式会社テスト', category: 'org' },
    { term: '佐藤太郎', category: 'person' },
    { term: '  ', category: 'org' },
    null,
    { term: '極秘プロジェクト', category: '案件' }
  ]);
  assert.deepEqual(normalized, [
    { term: '株式会社テスト', category: 'custom' },
    { term: '佐藤太郎', category: 'person' },
    { term: '極秘プロジェクト', category: 'project' }
  ]);

  mockStorage.setItem(PM.STORAGE_KEY, JSON.stringify(normalized));
  assert.deepEqual(PM.loadDictionary(mockStorage), normalized);

  // Corrupt JSON in storage must not throw.
  mockStorage.setItem(PM.STORAGE_KEY, '{not-valid-json');
  assert.deepEqual(PM.loadDictionary(mockStorage), []);

  // Null storage must not throw.
  assert.deepEqual(PM.loadDictionary(null), []);
})();

// ---- fin regex, placeholder collision skip, Span Merger, and missing-token report -------------
(function testFinCollisionMergeAndReport() {
  const input = '予算は1,200万円（税込¥1,320万）です。[[ORG_A]]と株式会社山田商事とSECRET_KEY_123を確認。';
  const res = PM.maskText(input, {
    customEntries: [{ term: '山田', category: 'person' }],
    externalSpans: [
      // Layer 0 irreversible secret
      {
        start: input.indexOf('SECRET_KEY_123'),
        end: input.indexOf('SECRET_KEY_123') + 'SECRET_KEY_123'.length,
        category: 'key',
        layer: 0,
        irreversible: true
      },
      // Layer 2 wider ORG span overlapping Layer 1 custom '山田' -> Union coverage, Layer 1 label wins unless Layer 2 is kept?
      // Spec §3.2: Union range (株式会社山田商事), higher-priority layer label (person from Layer 1 here, or org if Layer 1 wasn't there).
      {
        start: input.indexOf('株式会社山田商事'),
        end: input.indexOf('株式会社山田商事') + '株式会社山田商事'.length,
        category: 'ORG',
        layer: 2
      }
    ]
  });

  assert.ok(res.maskedText.includes('[[FIN_A]]'));
  assert.ok(res.maskedText.includes('[[FIN_B]]'));
  assert.ok(res.maskedText.includes('[秘密除去]'));
  assert.ok(!res.maskedText.includes('SECRET_KEY_123'));
  assert.ok(!res.maskedText.includes('株式会社山田商事'));
  // Original text already contains [[ORG_A]], so if an org token were generated it must skip [[ORG_A]].
  assert.ok(!res.mappings.some((m) => m.token === '[秘密除去]'));

  // Test collision skip explicitly with ORG span when [[ORG_A]] is in input.
  const colInput = '既出[[ORG_A]]と株式会社テストの件';
  const colRes = PM.maskText(colInput, {
    externalSpans: [
      {
        start: colInput.indexOf('株式会社テスト'),
        end: colInput.indexOf('株式会社テスト') + '株式会社テスト'.length,
        category: 'ORG',
        layer: 2
      }
    ]
  });
  assert.equal(colRes.maskedText, '既出[[ORG_A]]と[[ORG_B]]の件');
  assert.equal(PM.unmaskText(colRes.maskedText, colRes.mappings), colInput);

  // Test missing token detection in unmaskTextWithReport.
  const report = PM.unmaskTextWithReport('要約: 既出[[ORG_A]]のみ言及。', colRes.mappings);
  assert.deepEqual(report.missingTokens, ['[[ORG_B]]']);
  assert.equal(report.restoredCount, 0);

  // Test English international phone, USD amount, and alphanumeric order ID.
  const enInput = 'Invoice $12,500 for ORD-2026-551, call +1-555-0199 or (555) 123-4567.';
  const enRes = PM.maskText(enInput);
  assert.equal(enRes.hitCount, 4);
  assert.ok(enRes.maskedText.includes('[[FIN_A]]'));
  assert.ok(enRes.maskedText.includes('[[ID_A]]'));
  assert.ok(enRes.maskedText.includes('[[TEL_A]]'));
  assert.ok(enRes.maskedText.includes('[[TEL_B]]'));
  assert.equal(PM.unmaskText(enRes.maskedText, enRes.mappings), enInput);
})();

// 8. Layer 2 model outputs: BIO labels, unknown-genre fallback, offset recovery, minScore, and presets
{
  const text = '株式会社アルファの佐藤様（顧客ID: C-998812）と謎のプロジェクトXについて東京都港区芝公園1-2-3で打ち合わせ。';
  const externalSpans = [
    // BIO prefix label
    { start: 0, end: 8, text: '株式会社アルファ', label: 'B-ORG', score: 0.95 },
    // Standard PER without honorific
    { start: 9, end: 11, text: '佐藤', label: 'PER', score: 0.92 },
    // Unknown label but heuristic rescues as id
    { start: 18, end: 26, text: 'C-998812', label: 'UNKNOWN', score: 0.88 },
    // Unknown label and no heuristic match -> falls back to [[PII_A]]
    { start: 28, end: 36, text: 'プロジェクトX', label: 'MISC', score: 0.80 },
    // Missing/shifted offsets recovered via ext.text
    { start: 0, end: 0, text: '東京都港区芝公園1-2-3', label: 'LOC', score: 0.90 },
    // Low confidence filtered out when minScore is set
    { start: 39, end: 43, text: '打ち合わせ', label: 'ORG', score: 0.30 }
  ];

  const masked = PiiMasker.maskText(text, { externalSpans, minScore: 0.5 });
  assert.ok(masked.maskedText.includes('[[ORG_A]]の[[PER_A]]様'));
  assert.ok(masked.maskedText.includes('顧客ID: [[ID_A]]'));
  assert.ok(masked.maskedText.includes('[[PII_A]]'));
  assert.ok(masked.maskedText.includes('[[ADDR_A]]'));
  assert.ok(masked.maskedText.includes('打ち合わせ'), 'low score span must be skipped');

  const restored = PiiMasker.unmaskText(masked.maskedText, masked.mappings);
  assert.equal(restored, text);
}

// 9. 5-group toggles, 3 presets, persistence, and Layer 2 skip optimization
{
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v))
  };

  // Default is standard (key, contact, id ON; entities, fin, tech OFF) with confirmMode 'ask'
  const def = PiiMasker.loadMaskSettings(mockStorage);
  assert.equal(def.preset, 'standard');
  assert.equal(def.confirmMode, 'ask');
  assert.equal(def.groups.key, true);
  assert.equal(def.groups.contact, true);
  assert.equal(def.groups.id, true);
  assert.equal(def.groups.entities, false);
  assert.equal(def.groups.fin, false);
  assert.equal(def.groups.tech, false);
  assert.equal(PiiMasker.needsLayer2Model(def), true);

  // Everyday measurements produce zero hits under default standard settings, while emails & keys are still masked
  const defCats = PiiMasker.resolveEnabledCategories(def);
  const routineRes = PiiMasker.maskText('Latency is 120 ms and margin is 5 mm.', { enabledCategories: defCats });
  assert.equal(routineRes.hitCount, 0);
  const contactRes = PiiMasker.maskText('Latency is 120 ms. Contact alice@example.com with sk-test1234567890abcdef.', { enabledCategories: defCats });
  assert.equal(contactRes.hitCount, 2);
  assert.ok(contactRes.maskedText.includes('120 ms'));
  assert.ok(!contactRes.maskedText.includes('alice@example.com'));
  assert.ok(!contactRes.maskedText.includes('sk-test1234567890abcdef'));

  // confirmMode persistence ('auto' vs 'ask') and invalid fallback
  const savedAuto = PiiMasker.saveMaskSettings(mockStorage, { preset: 'standard', confirmMode: 'auto' });
  assert.equal(savedAuto.confirmMode, 'auto');
  assert.equal(PiiMasker.loadMaskSettings(mockStorage).confirmMode, 'auto');
  const savedInvalidMode = PiiMasker.saveMaskSettings(mockStorage, { preset: 'standard', confirmMode: 'invalid' });
  assert.equal(savedInvalidMode.confirmMode, 'ask');

  // Existing saved strict configuration is preserved across loads
  mockStorage.setItem(PiiMasker.SETTINGS_STORAGE_KEY, JSON.stringify({
    enabled: true,
    preset: 'strict',
    groups: { key: true, entities: true, contact: true, id: true, fin: true, tech: true }
  }));
  const legacyStrict = PiiMasker.loadMaskSettings(mockStorage);
  assert.equal(legacyStrict.preset, 'strict');
  assert.equal(legacyStrict.confirmMode, 'ask');
  assert.equal(legacyStrict.groups.tech, true);

  // Minimal: only key ON -> Layer 2 skipped
  const savedMin = PiiMasker.saveMaskSettings(mockStorage, { preset: 'minimal' });
  assert.equal(savedMin.preset, 'minimal');
  const minEnabled = PiiMasker.resolveEnabledCategories(savedMin);
  assert.equal(minEnabled.key, true);
  assert.equal(minEnabled.org, false);
  assert.equal(minEnabled.fin, false);
  assert.equal(PiiMasker.needsLayer2Model(minEnabled), false);

  // Standard: contact + id ON, entities + fin OFF -> Layer 2 needed (address/id)
  const savedStd = PiiMasker.saveMaskSettings(mockStorage, { preset: 'standard' });
  const stdEnabled = PiiMasker.resolveEnabledCategories(savedStd);
  assert.equal(stdEnabled.email, true);
  assert.equal(stdEnabled.id, true);
  assert.equal(stdEnabled.org, false);
  assert.equal(stdEnabled.fin, false);
  assert.equal(PiiMasker.needsLayer2Model(stdEnabled), true);

  // Custom: only key + fin ON -> Layer 2 skipped (0ms regex only)
  const savedFinOnly = PiiMasker.saveMaskSettings(mockStorage, {
    groups: { key: true, entities: false, contact: false, id: false, fin: true }
  });
  assert.equal(savedFinOnly.preset, 'custom');
  assert.equal(PiiMasker.needsLayer2Model(savedFinOnly), false);

  // Master enabled: false disables all categories while preserving preset & groups
  const savedDisabled = PiiMasker.saveMaskSettings(mockStorage, {
    enabled: false,
    preset: 'strict'
  });
  assert.equal(savedDisabled.enabled, false);
  assert.equal(savedDisabled.preset, 'strict');
  assert.equal(savedDisabled.groups.key, true);
  const disabledCats = PiiMasker.resolveEnabledCategories(savedDisabled);
  assert.equal(disabledCats.key, false);
  assert.equal(disabledCats.org, false);
  assert.equal(disabledCats.entity, false);
  assert.equal(PiiMasker.needsLayer2Model(savedDisabled), false);

  const reEnabled = PiiMasker.saveMaskSettings(mockStorage, {
    enabled: true,
    groups: savedDisabled.groups
  });
  assert.equal(reEnabled.enabled, true);
  assert.equal(reEnabled.preset, 'strict');
  assert.equal(PiiMasker.needsLayer2Model(reEnabled), true);

  const bypassed = PiiMasker.maskText('sk-test1234567890abcdef email@example.com', { enabled: false });
  assert.equal(bypassed.hitCount, 0);
  assert.equal(bypassed.maskedText, 'sk-test1234567890abcdef email@example.com');
}

console.log('pii_masker_test: all assertions passed');

// drift-tolerant unmasking for translated outputs
(() => {
  const r = PM.maskText('株式会社テストの田中太郎に100万円支払う', { customEntries: [{ term: '株式会社テスト', category: 'org' }, { term: '田中太郎', category: 'person' }] });
  const translated = 'Pay [[ fin_a ]] to [per_a] at [[ ORG_A ]].';
  const u = PM.unmaskTextWithReport(translated, r.mappings);
  assert.equal(u.restoredText, 'Pay 100万円 to 田中太郎 at 株式会社テスト.');
  assert.equal(u.missingTokens.length, 0);
})();

// B1, B10, B11, B3, B6, D1, B16, B5 checks
(() => {
  const sk = 'sk_' + 'live_' + 'AbCdEfGhIjKlMnOpQrStUvWx';
  const r1 = PiiMasker.maskText(
    `Pwd=Pass1234; 初期パスワードは Wood!2026 です。app_user/Ow3#nB7q@//dbhost:1521/ORCL key=${sk}`
  );
  assert.ok(!r1.maskedText.includes('Pass1234'));
  assert.ok(!r1.maskedText.includes('Wood!2026'));
  assert.ok(!r1.maskedText.includes('Ow3#nB7q'));
  assert.ok(!r1.maskedText.includes(sk));

  // B10 phones
  const r2 = PiiMasker.maskText('TEL (03)1234-5678 / 03(1234)5678 / 0312345678 / 090.1234.5678 / 080\u20101234\u20105678');
  assert.equal(r2.hitCount, 5);

  // B11 fin + CSV column + B3 address boundary + B6 org abbrev
  const r3 = PiiMasker.maskText(
    '東京都渋谷区神南1-2-3の新築現場で1億2千万円、単価1200、カ）ヤマブキケンソウ\n品名,単価\nA,128000'
  );
  assert.ok(r3.maskedText.includes('の新築現場で'));
  assert.ok(!r3.maskedText.includes('1億2千万円'));
  assert.ok(!r3.maskedText.includes('1200'));
  assert.ok(!r3.maskedText.includes('128000'));
  assert.ok(!r3.maskedText.includes('ヤマブキケンソウ'));

  // D1 recall + B16 variant unification + B5 excludeTerms
  const r4 = PiiMasker.maskText('佐野真由美と佐野 真由美とEMILY CLARKEとWF-1820A', {
    externalSpans: [
      { start: 0, end: 5, label: 'PER', layer: 2, score: 0.99 },
      { start: 6, end: 12, label: 'PER', layer: 2, score: 0.99 },
      { start: 13, end: 25, label: 'PER', layer: 2, score: 0.99 },
      { start: 26, end: 34, label: 'ID', layer: 2, score: 0.99 }
    ],
    excludeTerms: ['WF-1820A']
  });
  assert.ok(r4.maskedText.includes('WF-1820A'));
  assert.equal(r4.mappings.filter((m) => m.category === 'person').length, 2);

  // Manufacturing & process conditions (tech category) + non-false-positive guards
  const mfgDoc = [
    '2026-12-07 v1.2.3 会議は5分で開始。',
    '焼成条件: 180〜200℃、圧力 0.45 MPa、主軸回転数 1200 rpm、公差 ±0.05 mm、膜厚 15.2 μm。',
    '添加量 2.5 wt%、不純物 500 ppm、粘度 120 mPa·s、pH 6.8、焼成時間: 30分、配合比: 100:25:5。',
    'ロット,温度,圧力\nL1,215,0.62'
  ].join('\n');
  const rTechOn = PiiMasker.maskText(mfgDoc);
  assert.ok(rTechOn.maskedText.includes('2026-12-07'), 'date must not be masked');
  assert.ok(rTechOn.maskedText.includes('v1.2.3'), 'version must not be masked');
  assert.ok(rTechOn.maskedText.includes('5分で開始'), 'casual time must not be masked');
  assert.ok(rTechOn.maskedText.includes('ロット,温度,圧力'), 'CSV header must stay intact');
  ['180〜200℃', '0.45 MPa', '1200 rpm', '±0.05 mm', '15.2 μm', '2.5 wt%', '500 ppm', '120 mPa·s', '6.8', '30分', '100:25:5', '215', '0.62'].forEach((val) => {
    assert.ok(!rTechOn.maskedText.includes(val), `expected masked tech value: ${val} in ${rTechOn.maskedText}`);
  });
  assert.ok(rTechOn.maskedText.includes('[[TECH_A]]'));

  const rTechOff = PiiMasker.maskText('焼成温度: 180℃ 圧力 0.45 MPa', {
    enabledCategories: { tech: false }
  });
  assert.ok(rTechOff.maskedText.includes('180℃'));
  assert.ok(rTechOff.maskedText.includes('0.45 MPa'));
})();

// ---- Regression tests for linear-pass masking optimizations ----------------------------------------
(function testLinearPassMaskingRegressions() {
  // 1. Layer 1 overlap drops (higher-priority Layer 1 span drops overlapping lower-priority span, no union)
  {
    const text = '連絡先: tanaka.taro@example.com と 090-1234-5678';
    const res = PM.maskText(text, {
      customEntries: [
        { term: 'tanaka.taro', category: 'person' },
        { term: '1234-5678', category: 'custom' }
      ]
    });
    // Custom entries win in Layer 1; overlapping built-in email/phone spans must be dropped, not unioned.
    assert.equal(res.maskedText, '連絡先: [[PER_A]]@example.com と 090-[[CUSTOM_A]]');
    assert.equal(res.hitCount, 2);
    assert.equal(PM.unmaskText(res.maskedText, res.mappings), text);
  }

  // 2. Triple-bracket and adjacent placeholder collision skipping
  {
    const text = '注記: [[[ORG_A]]] と [[[ORG_B]] と [[ORG_C]][[ORG_D]] の後に 株式会社サンプル を記載。';
    const res = PM.maskText(text, {
      customEntries: [{ term: '株式会社サンプル', category: 'org' }]
    });
    assert.equal(
      res.maskedText,
      '注記: [[[ORG_A]]] と [[[ORG_B]] と [[ORG_C]][[ORG_D]] の後に [[ORG_E]] を記載。'
    );
    assert.equal(res.mappings.length, 1);
    assert.equal(res.mappings[0].token, '[[ORG_E]]');
    assert.equal(PM.unmaskText(res.maskedText, res.mappings), text);
  }

  // 3. Mixed financial + tech tables (CSV, TSV, Markdown) and ambiguous header precedence (fin > tech)
  {
    const mixedCsv = [
      'ロット,単価,温度,単価_温度補正',
      'L1,12000,195,8800',
      'L2,15000,205,9100'
    ].join('\n');
    const resCsv = PM.maskText(mixedCsv);
    assert.equal(
      resCsv.maskedText,
      [
        'ロット,単価,温度,単価_温度補正',
        'L1,[[FIN_A]],[[TECH_A]],[[FIN_B]]',
        'L2,[[FIN_C]],[[TECH_B]],[[FIN_D]]'
      ].join('\n')
    );
    assert.equal(PM.unmaskText(resCsv.maskedText, resCsv.mappings), mixedCsv);

    const mixedMd = [
      '| ロット | price | temp | price_temp |',
      '| --- | ---: | ---: | ---: |',
      '| A | 500 | 180 | 750 |'
    ].join('\n');
    const resMd = PM.maskText(mixedMd);
    assert.equal(
      resMd.maskedText,
      [
        '| ロット | price | temp | price_temp |',
        '| --- | ---: | ---: | ---: |',
        '| A | [[FIN_A]] | [[TECH_A]] | [[FIN_B]] |'
      ].join('\n')
    );
    assert.equal(PM.unmaskText(resMd.maskedText, resMd.mappings), mixedMd);

    // Disabling tech keeps fin column masked and leaves tech column unmasked.
    const resFinOnly = PM.maskText(mixedCsv, { enabledCategories: { tech: false } });
    assert.ok(resFinOnly.maskedText.includes('[[FIN_A]]'));
    assert.ok(resFinOnly.maskedText.includes(',195,'));
    assert.ok(!resFinOnly.maskedText.includes('[[TECH_A]]'));
    assert.equal(PM.unmaskText(resFinOnly.maskedText, resFinOnly.mappings), mixedCsv);

    // Disabling fin lets ambiguous header fall back to tech.
    const resTechOnly = PM.maskText(mixedCsv, { enabledCategories: { fin: false } });
    assert.ok(resTechOnly.maskedText.includes(',12000,'));
    assert.ok(resTechOnly.maskedText.includes('[[TECH_A]]'));
    assert.ok(resTechOnly.maskedText.includes('[[TECH_B]]'));
    assert.ok(!resTechOnly.maskedText.includes('[[FIN_A]]'));
    assert.equal(PM.unmaskText(resTechOnly.maskedText, resTechOnly.mappings), mixedCsv);
  }

  // 4. D1 recall over placeholders and custom terms containing placeholder text
  {
    const text = '極秘[[ORG_X]]案件 と [[株式会社アルファ]] と 株式会社アルファ と 極秘[[ORG_X]]案件。';
    const res = PM.maskText(text, {
      customEntries: [{ term: '極秘[[ORG_X]]案件', category: 'org' }],
      externalSpans: [
        {
          start: text.lastIndexOf('株式会社アルファ'),
          end: text.lastIndexOf('株式会社アルファ') + '株式会社アルファ'.length,
          category: 'org',
          layer: 2
        }
      ]
    });
    // Existing placeholder [[株式会社アルファ]] must NOT be corrupted by D1 recall.
    assert.equal(res.maskedText, '[[ORG_A]] と [[株式会社アルファ]] と [[ORG_B]] と [[ORG_A]]。');
    assert.equal(PM.unmaskText(res.maskedText, res.mappings), text);

    // Uncovered second occurrence of an externalSpan entity IS recalled while placeholder copy stays untouched.
    const text2 = '株式会社ベータ と [[株式会社ベータ]] と 株式会社ベータ';
    const res2 = PM.maskText(text2, {
      externalSpans: [
        { start: 0, end: '株式会社ベータ'.length, category: 'org', layer: 2 }
      ]
    });
    assert.equal(res2.maskedText, '[[ORG_A]] と [[株式会社ベータ]] と [[ORG_A]]');
    assert.equal(res2.mappings[0].count, 2);
    assert.equal(PM.unmaskText(res2.maskedText, res2.mappings), text2);
  }
})();

// ---- Layer 2 post-processing: safe boundary trim & narrow tech/quant exclusion --------------------
(function testLayer2SpanPostprocessing() {
  const input = 'Mermaid で Q4_K_M と IQ3_XXS を検証し、ORD-2026-12345 と 株式会社ABCの会議室、株式会社DEF東京本社 を確認。連絡先 user@example.com';
  const span = (text, label, layer = 2, extra = {}) => {
    const start = input.indexOf(text);
    assert.ok(start >= 0, `missing fixture text: ${text}`);
    return { start, end: start + text.length, label, layer, score: 0.99, ...extra };
  };

  const res = PM.maskText(input, {
    externalSpans: [
      span('Mermaid', 'ID'),
      span('Q4_K_M', 'ID'),
      span('IQ3_XXS', 'ID'),
      span('ORD-2026-12345', 'ID'),
      span(' 株式会社ABCの会議室、', 'ORG'),
      span('株式会社DEF東京本社', 'ORG')
    ]
  });

  // Narrow tech/quant terms dropped for Layer 2
  assert.ok(res.maskedText.includes('Mermaid'), 'Mermaid should not be masked');
  assert.ok(res.maskedText.includes('Q4_K_M'), 'Q4_K_M should not be masked');
  assert.ok(res.maskedText.includes('IQ3_XXS'), 'IQ3_XXS should not be masked');

  // ORD-style IDs must remain masked
  assert.ok(!res.maskedText.includes('ORD-2026-12345'), 'ORD ID must stay masked');

  // Trailing "の会議室、" and leading space trimmed; bare "本社" preserved
  const orgs = res.mappings.filter((m) => m.category === 'org').map((m) => m.original);
  assert.deepEqual(orgs, ['株式会社ABC', '株式会社DEF東京本社']);
  assert.ok(res.maskedText.includes('の会議室、'));

  // Layer 1 email rule unaffected
  assert.ok(!res.maskedText.includes('user@example.com'));

  // Round-trip lossless restoration
  assert.equal(PM.unmaskText(res.maskedText, res.mappings), input);

  // Layer 0/1 custom/irreversible spans must NOT be excluded by Layer 2 tech list
  const customInput = 'Mermaid Q4_K_M';
  const customRes = PM.maskText(customInput, {
    customEntries: [{ term: 'Mermaid', category: 'custom' }],
    externalSpans: [{ start: 8, end: 14, label: 'ID', layer: 0, irreversible: true }]
  });
  assert.ok(!customRes.maskedText.includes('Mermaid'));
  assert.ok(!customRes.maskedText.includes('Q4_K_M'));
})();

// ---- localized category label lookup & legacy CATEGORY_LABELS compatibility ------------------------
(function testLocalizedCategoryLabels() {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const I18N = vm.runInNewContext(
    ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n') + '\n;I18N;',
    {}
  );

  // Legacy CATEGORY_LABELS must stay intact for LABEL_TO_CATEGORY / saved dictionary compatibility.
  assert.equal(PM.CATEGORY_LABELS.org, '組織');
  assert.equal(PM.CATEGORY_LABELS.person, '人物');
  assert.equal(PM.CATEGORY_LABELS.email, 'メール');

  const tEn = (k) => (I18N.en[k] !== undefined ? I18N.en[k] : k);
  const tJa = (k) => (I18N.ja[k] !== undefined ? I18N.ja[k] : k);

  for (const cat of Object.keys(PM.CATEGORY_LABELS)) {
    assert.ok(PM.CATEGORY_I18N_KEYS[cat], `Missing CATEGORY_I18N_KEYS entry for ${cat}`);
    assert.equal(PM.getCategoryLabel(cat, tEn), I18N.en[PM.CATEGORY_I18N_KEYS[cat]]);
    assert.equal(PM.getCategoryLabel(cat, tJa), I18N.ja[PM.CATEGORY_I18N_KEYS[cat]]);
  }

  // Alias and legacy Japanese label normalization
  assert.equal(PM.getCategoryLabel('per', tEn), 'Person');
  assert.equal(PM.getCategoryLabel('組織', tEn), 'Organization');

  // Fallback to CATEGORY_LABELS when no translator is provided or key is unresolved
  assert.equal(PM.getCategoryLabel('org', null), '組織');
  assert.equal(PM.getCategoryLabel('org', (k) => k), '組織');
})();

// ---- locale-aware secretPlaceholder & corrupted token detection in unmaskTextWithReport -----------
(function testSecretPlaceholderAndCorruptedTokenReport() {
  const input = 'Token: SUPER_SECRET_999 for Acme Corp';
  const spans = [
    { start: input.indexOf('SUPER_SECRET_999'), end: input.indexOf('SUPER_SECRET_999') + 'SUPER_SECRET_999'.length, category: 'key', layer: 0, irreversible: true },
    { start: input.indexOf('Acme Corp'), end: input.indexOf('Acme Corp') + 'Acme Corp'.length, category: 'org', layer: 2 }
  ];

  // Explicit English secretPlaceholder
  const enRes = PM.maskText(input, { externalSpans: spans, secretPlaceholder: '[Secret removed]' });
  assert.ok(enRes.maskedText.includes('[Secret removed]'));
  assert.ok(!enRes.maskedText.includes('[秘密除去]'));
  assert.ok(!enRes.maskedText.includes('SUPER_SECRET_999'));

  // Explicit Japanese secretPlaceholder via translator option
  const jaRes = PM.maskText(input, { externalSpans: spans, t: (k) => (k === 'piiSecretRemovedToken' ? '[秘密除去]' : k) });
  assert.ok(jaRes.maskedText.includes('[秘密除去]'));

  // inferCategoryFromToken
  assert.equal(PM.inferCategoryFromToken('[[ORG_X]]'), 'org');
  assert.equal(PM.inferCategoryFromToken('[[MAIL_1]]'), 'email');
  assert.equal(PM.inferCategoryFromToken('[[PER_99]]'), 'person');
  assert.equal(PM.inferCategoryFromToken('[[UNKNOWN_TOKEN]]'), 'entity');

  // unmaskTextWithReport detects missing and corrupted bracket tokens
  const mappings = [
    { token: '[[ORG_A]]', original: 'Acme Corp', category: 'org', count: 1 },
    { token: '[[MAIL_A]]', original: 'sarah@acme.com', category: 'email', count: 1 }
  ];

  const cleanReport = PM.unmaskTextWithReport('Sent to [[ORG_A]] at [[MAIL_A]].', mappings);
  assert.equal(cleanReport.restoredText, 'Sent to Acme Corp at sarah@acme.com.');
  assert.deepEqual(cleanReport.missingTokens, []);
  assert.deepEqual(cleanReport.corruptedTokens, []);

  // Mutated token [[MAIL_1]] -> missing [[MAIL_A]] + corrupted [[MAIL_1]]
  const mutatedReport = PM.unmaskTextWithReport('Sent to [[ORG_A]] at [[MAIL_1]].', mappings);
  assert.equal(mutatedReport.restoredText, 'Sent to Acme Corp at [[MAIL_1]].');
  assert.deepEqual(mutatedReport.missingTokens, ['[[MAIL_A]]']);
  assert.deepEqual(mutatedReport.corruptedTokens, ['[[MAIL_1]]']);

  // Corrupted extra token while known tokens are all restored
  const extraCorruptReport = PM.unmaskTextWithReport('[[ORG_A]] / [[MAIL_A]] / [[PER_9]]', mappings);
  assert.deepEqual(extraCorruptReport.missingTokens, []);
  assert.deepEqual(extraCorruptReport.corruptedTokens, ['[[PER_9]]']);

  // Legitimate [[ORG_B]] inside a restored original must NOT be flagged as corrupted
  const literalMappings = [
    { token: '[[PRJ_A]]', original: 'Spec [[ORG_B]]', category: 'project', count: 1 }
  ];
  const literalReport = PM.unmaskTextWithReport('Check [[PRJ_A]] now.', literalMappings);
  assert.equal(literalReport.restoredText, 'Check Spec [[ORG_B]] now.');
  assert.deepEqual(literalReport.missingTokens, []);
  assert.deepEqual(literalReport.corruptedTokens, []);
})();

// Mermaid-induced bracket drift (fullwidth brackets, escaped underscores, and non-bracketed custom tokens)
(() => {
  const r = PM.maskText('株式会社テストの田中太郎が担当', {
    customEntries: [
      { term: '株式会社テスト', category: 'org' },
      { term: '田中太郎', category: 'person' }
    ]
  });
  const mappings = r.mappings.concat([{ token: 'CUST_PERSON_1', original: '鈴木一郎' }]);
  const mermaidOut = [
    'flowchart TD',
    '  A["【ORG_A】"] --> B["［［PER_A］］"]',
    '  B --> C["[[PER\\_A]] / （ORG_A）"]',
    '  C --> D["CUST_PERSON_1"]'
  ].join('\n');
  const u = PM.unmaskTextWithReport(mermaidOut, mappings);
  assert.equal(
    u.restoredText,
    [
      'flowchart TD',
      '  A["株式会社テスト"] --> B["田中太郎"]',
      '  B --> C["田中太郎 / 株式会社テスト"]',
      '  C --> D["鈴木一郎"]'
    ].join('\n')
  );
  assert.equal(u.missingTokens.length, 0);
})();

// ---- saveDictionary persistence & custom dictionary masking under default standard preset ----------
(function testSaveDictionaryAndStandardPresetMasking() {
  const map = Object.create(null);
  const mockStorage = {
    getItem(k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
    setItem(k, v) { map[k] = String(v); }
  };

  assert.equal(typeof PM.saveDictionary, 'function', 'PiiMasker.saveDictionary must be exported');
  const saved = PM.saveDictionary(mockStorage, [
    { term: '  Project Apollo  ', category: 'project' },
    { term: 'Project Apollo', category: 'org' },
    { term: 'Acme Secret', category: 'org' },
    { term: 'Codename X', category: 'custom' },
    { term: '   ', category: 'custom' }
  ]);
  assert.deepEqual(saved, [
    { term: 'Project Apollo', category: 'project' },
    { term: 'Acme Secret', category: 'org' },
    { term: 'Codename X', category: 'custom' }
  ]);
  assert.deepEqual(PM.loadDictionary(mockStorage), saved, 'loadDictionary must return normalized saved entries');

  // Under default standard preset (groups.entities === false), custom dictionary entries MUST still mask.
  const standardSettings = PM.normalizeMaskSettings(null);
  assert.equal(standardSettings.preset, 'standard');
  assert.equal(standardSettings.groups.entities, false);
  const standardEnabled = PM.resolveEnabledCategories(standardSettings);
  assert.equal(standardEnabled.custom, true, 'custom dictionary category must stay enabled under standard preset');

  const input = 'Discuss Project Apollo with Acme Secret about Codename X.';
  const masked = PM.maskText(input, {
    customEntries: PM.loadDictionary(mockStorage),
    enabledCategories: standardEnabled
  });
  assert.equal(masked.hitCount, 3);
  assert.ok(!masked.maskedText.includes('Project Apollo'), 'project custom term must be masked under standard preset');
  assert.ok(!masked.maskedText.includes('Acme Secret'), 'org custom term must be masked under standard preset');
  assert.ok(!masked.maskedText.includes('Codename X'), 'custom term must be masked under standard preset');
  assert.equal(PM.unmaskText(masked.maskedText, masked.mappings), input);

  // When master PII masking is disabled, custom entries must NOT be masked.
  const disabledEnabled = PM.resolveEnabledCategories({ enabled: false });
  const unmasked = PM.maskText(input, {
    customEntries: PM.loadDictionary(mockStorage),
    enabledCategories: disabledEnabled
  });
  assert.equal(unmasked.hitCount, 0);
  assert.equal(unmasked.maskedText, input);

  // Null storage must not throw.
  assert.deepEqual(PM.saveDictionary(null, [{ term: 'SafeTerm', category: 'custom' }]), [
    { term: 'SafeTerm', category: 'custom' }
  ]);
})();
