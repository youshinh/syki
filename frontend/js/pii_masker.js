// syki::pii_masker: deterministic local PII & sensitive-entity masking before cloud LLM calls.
//
// Replaces custom dictionary terms and built-in PII patterns (emails, Japanese phone numbers,
// postal codes/addresses, 12/16-digit IDs, API keys/tokens) with non-Markdown-colliding
// placeholders such as [[ORG_A]], [[MAIL_A]], [[TEL_A]], etc., and restores them deterministically
// from the returned mapping table.
//
// Cost model: loading this file only defines functions. Nothing runs until maskText/unmaskText
// or dictionary helpers are called.
(function (global) {
  'use strict';

  const STORAGE_KEY = 'syki_pii_dictionary_v1';
  const SETTINGS_STORAGE_KEY = 'syki_pii_mask_settings_v1';

  const CATEGORY_LABELS = {
    org: '組織',
    person: '人物',
    project: '案件',
    email: 'メール',
    phone: '電話',
    address: '住所',
    id: '番号',
    fin: '金額',
    tech: '製造条件',
    key: 'キー',
    custom: 'カスタム',
    entity: '機密'
  };

  const CATEGORY_I18N_KEYS = {
    org: 'piiCatOrg',
    person: 'piiCatPerson',
    project: 'piiCatProject',
    email: 'piiCatEmail',
    phone: 'piiCatPhone',
    address: 'piiCatAddress',
    id: 'piiCatId',
    fin: 'piiCatFin',
    tech: 'piiCatTech',
    key: 'piiCatKey',
    custom: 'piiCatCustom',
    entity: 'piiCatEntity'
  };

  function getCategoryLabel(category, tFn) {
    const cat = normalizeCategory(category);
    const key = CATEGORY_I18N_KEYS[cat];
    const translate = typeof tFn === 'function' ? tFn : (typeof global.t === 'function' ? global.t : null);
    if (key && translate) {
      const translated = translate(key);
      if (translated && translated !== key) return translated;
    }
    return CATEGORY_LABELS[cat] || cat;
  }

  const CATEGORY_TOKENS = {
    org: 'ORG_',
    person: 'PER_',
    project: 'PRJ_',
    email: 'MAIL_',
    phone: 'TEL_',
    address: 'ADDR_',
    id: 'ID_',
    fin: 'FIN_',
    tech: 'TECH_',
    key: 'KEY_',
    custom: 'CUSTOM_',
    entity: 'PII_'
  };

  function inferCategoryFromToken(token) {
    if (typeof token !== 'string' || !token) return 'entity';
    const inner = token.replace(/^\[+/, '').replace(/\]+$/, '').trim().toUpperCase();
    const prefixes = Object.keys(CATEGORY_TOKENS);
    for (let i = 0; i < prefixes.length; i++) {
      const cat = prefixes[i];
      if (inner.startsWith(CATEGORY_TOKENS[cat])) {
        return cat;
      }
    }
    return 'entity';
  }

  function resolveSecretPlaceholder(opts) {
    if (opts && typeof opts.secretPlaceholder === 'string' && opts.secretPlaceholder.trim()) {
      return opts.secretPlaceholder;
    }
    const translate = (opts && typeof opts.t === 'function')
      ? opts.t
      : (typeof global.t === 'function' ? global.t : null);
    if (translate) {
      const translated = translate('piiSecretRemovedToken');
      if (translated && translated !== 'piiSecretRemovedToken') return translated;
    }
    return '[秘密除去]';
  }

  const CATEGORY_ALIASES = {
    per: 'person',
    loc: 'address',
    prj: 'project',
    money: 'fin',
    amount: 'fin',
    mfg: 'tech',
    process: 'tech',
    condition: 'tech',
    unknown: 'entity',
    unk: 'entity',
    misc: 'entity',
    pii: 'entity',
    entity: 'entity',
    other: 'entity'
  };

  const MASK_GROUPS = {
    key: ['key'],
    entities: ['person', 'org', 'project', 'custom', 'entity'],
    contact: ['email', 'phone', 'address'],
    id: ['id'],
    fin: ['fin'],
    tech: ['tech']
  };

  const MASK_PRESETS = {
    minimal: { key: true, entities: false, contact: false, id: false, fin: false, tech: false },
    standard: { key: true, entities: false, contact: true, id: true, fin: false, tech: false },
    strict: { key: true, entities: true, contact: true, id: true, fin: true, tech: true }
  };

  const LABEL_TO_CATEGORY = {};
  Object.keys(CATEGORY_LABELS).forEach((k) => {
    LABEL_TO_CATEGORY[CATEGORY_LABELS[k]] = k;
  });

  const PREFECTURES =
    '北海道|青森県|岩手県|宮城県|秋田県|山形県|福島県|茨城県|栃木県|群馬県|埼玉県|千葉県|東京都|神奈川県|' +
    '新潟県|富山県|石川県|福井県|山梨県|長野県|岐阜県|静岡県|愛知県|三重県|滋賀県|京都府|大阪府|兵庫県|' +
    '奈良県|和歌山県|鳥取県|島根県|岡山県|広島県|山口県|徳島県|香川県|愛媛県|高知県|福岡県|佐賀県|' +
    '長崎県|熊本県|大分県|宮崎県|鹿児島県|沖縄県';

  const BUILTIN_PATTERNS = [
    {
      category: 'key',
      regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?<![A-Za-z0-9_])(?:Bearer[ \t]+[A-Za-z0-9._~+\/=-]{12,}|sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|AIza[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9_]+\/B[A-Za-z0-9_]+\/[A-Za-z0-9_]+)/g
    },
    {
      category: 'key',
      captureGroup: 1,
      regex: /(?:^|[\s,;:{(\["'])(?:[A-Za-z0-9_.\-\u3040-\u30FF\u4E00-\u9FFF]*(?:apikey|api_key|api-key|secret|password|passwd|pwd|token|authorization|private_key|access_key|credential|パスワード|暗証番号)[A-Za-z0-9_.\-\u3040-\u30FF\u4E00-\u9FFF]*)(?:["'])?(?:\s*[:=：]\s*|\s*(?:は|が)\s+)(?:"((?:[^"\\\r\n]|\\.){4,})"|'((?:[^'\\\r\n]|\\.){4,})'|((?:Bearer|Basic|Token)[ \t]+[^\s,;}\]"'\r\n]{4,})|([^\s,;}\]"'\r\n]{4,}))/gi
    },
    {
      category: 'key',
      captureGroup: 1,
      regex: /(?:^|[\s"'`(,;。、])[A-Za-z0-9_.-]{1,64}\/([^\s/@:;"'`(),]{3,64})@(?:\/\/)?[A-Za-z0-9_.-]+(?::\d+)?(?:\/[A-Za-z0-9_.-]+)?/g
    },
    {
      category: 'email',
      regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
    },
    {
      category: 'org',
      regex: /(?:[(（](?:株|有|合|資|特有)[)）]|[カユ][)）]|[㈱㈲])\s*[^\s\r\n、。,.()（）「」『』]{2,30}|[^\s\r\n、。,.()（）「」『』]{2,30}(?:[(（](?:株|有|合|資)[)）]|[㈱㈲])/g
    },
    {
      category: 'fin',
      regex: /(?:[¥￥]\s*[0-9０-９,，]+(?:\.[0-9０-９]+)?(?:万|億|兆)?円?|(?:[0-9０-９,，一二三四五六七八九〇零十百千]+(?:万|億|兆))+[0-9０-９,，一二三四五六七八九〇零十百千]*(?:円|ドル)|(?<![\dA-Za-z])[0-9０-９,，]+(?:\.[0-9０-９]+)?(?:(?:万|億|兆)?円|(?:万|億|兆)?ドル)(?![A-Za-z\d])|[一二三四五六七八九〇零十百千万億兆]+円|[@＠]\s*[0-9０-９,，]+(?:\.[0-9０-９]+)?|(?<![A-Za-z])(?:USD|EUR|JPY)\s*[0-9,]+(?:\.[0-9]+)?(?:\s*(?:万|億|M|K))?|\$\s*[0-9,]+(?:\.[0-9]+)?(?:\s*(?:万|億|M|K))?)/g
    },
    {
      category: 'fin',
      captureGroup: 1,
      regex: /(?:単価|金額|原価|見積額|小計|合計|税込|税抜|price|unit_price|amount|cost|fee|total)(?:["'])?(?:\s*[:=：]\s*|\s*)([0-9０-９]+(?:[,，][0-9０-９]+)*(?:\.[0-9０-９]+)?)/gi
    },
    {
      category: 'tech',
      regex: /(?<![A-Za-z0-9_])[±＋＋\-－]?\d+(?:[.,]\d+)?(?:\s*[〜～~\-－]\s*[±＋\-－]?\d+(?:[.,]\d+)?)?(?:\s*[±＋]\s*\d+(?:[.,]\d+)?)?\s*(?:℃|°C|℉|°F|MPa|kPa|hPa|GPa|Pa|mbar|bar|psi|kgf\/cm[2²]|N\/mm[2²]|mTorr|Torr|atm|rpm|r\/min|min\^-1|kHz|MHz|GHz|Hz|mm\/min|m\/min|mm\/s|m\/s|NL\/min|ml\/min|cc\/min|L\/min|m[3³]\/h|sccm|slm|rad\/s|μm|µm|um|nm|pm|mm|cm|μg|µg|mg|kg|g\/cm[3³]|kg\/m[3³]|g\/mol|g\/L|wt%|vol%|mol%|at%|ppm|ppb|ppt|phr|mPa[·・*]s|Pa[·・*]s|cP|mol\/L|mV|kV|mA|μA|µA|kA|mW|kW|MW|mΩ|kΩ|MΩ|Ω|μF|pF|nF|mH|μH|mT|μT|mJ|kJ|MJ|kcal|cal|mAh|kWh|Wh|W\/m[·・]K|lm|lx|cd|msec|μs|µs|HRC|HRB|HV|HB|N[·・]m|kgf[·・]m|kN|mN|deg|°|ミクロン|マイクロメートル|パスカル|メガパスカル|キロパスカル|ニュートン|ジュール|ワット|ヘルツ|ボルト|アンペア|オーム|重量%|体積%)(?![A-Za-z0-9_])/g
    },
    {
      category: 'tech',
      captureGroup: 1,
      regex: /(?:温度|炉温|金型温度|樹脂温度|加熱温度|焼成温度|乾燥温度|冷却温度|圧力|射出圧|保圧|型締力|真空度|回転数|主軸回転数|送り速度|線速度|流量|供給量|保持時間|加熱時間|焼成時間|硬化時間|乾燥時間|サイクルタイム|タクトタイム|配合比|混合比|添加量|濃度|粘度|比重|硬度|膜厚|板厚|肉厚|公差|クリアランス|ギャップ|電流|電圧|出力|周波数|湿度|露点|pH|temperature|temp|pressure|rpm|feed_rate|flow_rate|cycle_time|tact_time|thickness|tolerance|clearance|viscosity|concentration|ratio|torque|voltage|current|humidity)(?:["'])?(?:\s*[:=：]\s*|\s+)([±＋\-－]?[0-9０-９]+(?:[,，][0-9０-９]+)*(?:\.[0-9０-９]+)?(?:\s*(?:[〜～~\-－:]\s*[±＋\-－]?[0-9０-９]+(?:\.[0-9０-９]+)?)+)?(?:\s*[±＋]\s*[0-9０-９]+(?:\.[0-9０-９]+)?)?(?:\s*(?:℃|°C|MPa|kPa|Pa|rpm|Hz|mm|μm|µm|ms|s|sec|秒|分|時間|hr|hrs|%|wt%|vol%|ppm|V|A|W|N))?)/gi
    },
    {
      category: 'address',
      trimAddressTail: true,
      regex: new RegExp(
        '(?:〒\\s*[0-9０-９]{3}[-ー－−][0-9０-９]{4}(?:[ \\t\\u3000]+(?:' + PREFECTURES + ')[^\\s\\r\\n、。,.()（）「」『』]{2,40})?|' +
        '(?<![0-9０-９])[0-9０-９]{3}[-ー－−][0-9０-９]{4}[ \\t\\u3000]+(?:' + PREFECTURES + ')[^\\s\\r\\n、。,.()（）「」『』]{2,40}|' +
        '(?:' + PREFECTURES + ')[^\\s\\r\\n、。,.()（）「」『』]{1,20}[市区町村郡][^\\s\\r\\n、。,.()（）「」『』]*?[0-9０-９]+(?:[-ー－−][0-9０-９]+)*(?:丁目|番地?|号)?(?:[ \\t\\u3000]*[^\\s\\r\\n、。,.()（）「」『』]{1,18}(?:ビル|マンション|ハイツ|コーポ|タワー|プラザ|アパート|棟|[0-9０-９]+階|[0-9０-９]+F|[0-9０-９]+号室))?)',
        'g'
      )
    },
    {
      category: 'phone',
      regex: /(?<![0-9０-９A-Za-z])(?:(?:[+＋][8８][1１][-ー－−‐‑‒–—―\s.]?|[0０])(?:[789７８９][0０][-ー－−‐‑‒–—―.\s][0-9０-９]{4}[-ー－−‐‑‒–—―.\s][0-9０-９]{4}|[1１][2２][0０][-ー－−‐‑‒–—―.\s][0-9０-９]{3}[-ー－−‐‑‒–—―.\s][0-9０-９]{3}|[8８][0０]{2}[-ー－−‐‑‒–—―.\s][0-9０-９]{3}[-ー－−‐‑‒–—―.\s][0-9０-９]{4}|[1-9１-９][0-9０-９]{0,3}[-ー－−‐‑‒–—―.\s][0-9０-９]{1,4}[-ー－−‐‑‒–—―.\s][0-9０-９]{3,4})|[(（][0０][1-9１-９][0-9０-９]{0,3}[)）]\s*[0-9０-９]{1,4}[-ー－−‐‑‒–—―.\s]?[0-9０-９]{3,4}|[0０][1-9１-９][0-9０-９]{0,3}[(（][0-9０-９]{1,4}[)）][-ー－−‐‑‒–—―.\s]?[0-9０-９]{3,4}|[0０][5789５７８９][0０][0-9０-９]{8}|[0０][1１][2２][0０][0-9０-９]{6}|[0０][1-9１-９][0-9０-９]{8,9}|\+\d{1,3}[-\s]?\(?\d{2,4}\)?[-\s]?\d{3,4}(?:[-\s]?\d{3,4})?|\(\d{3}\)\s*\d{3}-\d{4})(?![0-9０-９A-Za-z-ー－−])/g
    },
    {
      category: 'id',
      regex: /(?<![0-9０-９-ー－−])(?:[0-9０-９]{4}(?:[-ー－−\s]?[0-9０-９]{4}){3}|[0-9０-９]{4}[-ー－−][0-9０-９]{4}[-ー－−][0-9０-９]{4}|[0-9０-９]{12})(?![0-9０-９-ー－−])|(?<![\d.])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![\d.])|(?<![A-Za-z0-9_])[A-Z]{2,6}-\d{3,6}(?:-\d{2,6})?(?![A-Za-z0-9_-])/g
    }
  ];

  function stripBioPrefix(label) {
    return String(label || '').trim().replace(/^[BIES]-/i, '');
  }

  function normalizeCategory(category) {
    if (typeof category !== 'string') return 'custom';
    const trimmed = stripBioPrefix(category);
    if (!trimmed) return 'custom';
    const lower = trimmed.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(CATEGORY_ALIASES, lower)) return CATEGORY_ALIASES[lower];
    if (Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, lower)) return lower;
    if (Object.prototype.hasOwnProperty.call(LABEL_TO_CATEGORY, trimmed)) return LABEL_TO_CATEGORY[trimmed];
    return 'custom';
  }

  function inferCategoryFromSpan(spanText) {
    const s = String(spanText || '').trim();
    if (!s) return 'entity';
    if (/(?:[¥￥]\s*[0-9０-９]|[0-9０-９,，]+(?:万|億|兆)?円|(?:USD|EUR|JPY)\s*[0-9])/i.test(s)) return 'fin';
    if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(s)) return 'email';
    if (/^(?:\+81|0)\d{1,4}[-\s]?\d{1,4}[-\s]?\d{3,4}$/.test(s)) return 'phone';
    if (/〒|丁目|番地|号室|[都道府県].*[市区町村郡]|(?:ビル|タワー|工場|支社|支店|営業所)$/.test(s)) return 'address';
    if (/(?:株式会社|有限会社|合同会社|一般社団法人|公益財団法人|事業部|営業部|開発部|病院|医院|大学|省|庁)$/.test(s)) return 'org';
    if (/^[A-Za-z]{0,4}[-_]?[0-9]{4,}[A-Za-z0-9-]*$/.test(s)) return 'id';
    return 'entity';
  }

  function normalizeExternalCategory(ext, spanText) {
    const raw = (ext && typeof ext.category === 'string' && ext.category) ||
      (ext && typeof ext.label === 'string' && ext.label) || '';
    const stripped = stripBioPrefix(raw);
    if (!stripped) return inferCategoryFromSpan(spanText);
    const lower = stripped.toLowerCase();
    if (lower === 'o' || lower === 'none') return null;
    if (Object.prototype.hasOwnProperty.call(CATEGORY_ALIASES, lower)) {
      const mapped = CATEGORY_ALIASES[lower];
      return mapped === 'entity' ? inferCategoryFromSpan(spanText) : mapped;
    }
    if (Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, lower)) return lower;
    if (Object.prototype.hasOwnProperty.call(LABEL_TO_CATEGORY, stripped)) return LABEL_TO_CATEGORY[stripped];
    return inferCategoryFromSpan(spanText);
  }

  function resolveExternalSpanRange(input, ext) {
    if (!ext || typeof ext !== 'object') return null;
    const hasOffsets = typeof ext.start === 'number' && typeof ext.end === 'number';
    const rawStart = hasOffsets ? Math.max(0, Math.floor(ext.start)) : -1;
    const rawEnd = hasOffsets ? Math.min(input.length, Math.floor(ext.end)) : -1;
    const extText = typeof ext.text === 'string' ? ext.text : '';

    if (hasOffsets && rawEnd > rawStart) {
      if (!extText || input.slice(rawStart, rawEnd) === extText) {
        return { start: rawStart, end: rawEnd };
      }
    }
    if (extText) {
      const searchFrom = hasOffsets && rawStart > 8 ? rawStart - 8 : 0;
      let idx = input.indexOf(extText, searchFrom);
      if (idx === -1 && searchFrom > 0) idx = input.indexOf(extText);
      if (idx !== -1) {
        return { start: idx, end: idx + extText.length };
      }
    }
    return null;
  }

  function detectPreset(groups) {
    const presetNames = Object.keys(MASK_PRESETS);
    for (let i = 0; i < presetNames.length; i++) {
      const name = presetNames[i];
      const p = MASK_PRESETS[name];
      if (
        groups.key === p.key &&
        groups.entities === p.entities &&
        groups.contact === p.contact &&
        groups.id === p.id &&
        groups.fin === p.fin &&
        groups.tech === p.tech
      ) {
        return name;
      }
    }
    return 'custom';
  }

  function normalizeMaskSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const enabled = src.enabled !== false;
    const confirmMode = src.confirmMode === 'auto' ? 'auto' : 'ask';
    if (typeof src.preset === 'string' && Object.prototype.hasOwnProperty.call(MASK_PRESETS, src.preset) && !src.groups) {
      const p = MASK_PRESETS[src.preset];
      return { enabled, preset: src.preset, confirmMode, groups: Object.assign({}, p) };
    }
    const g = src.groups && typeof src.groups === 'object' ? src.groups : src;
    const base = (typeof src.preset === 'string' && MASK_PRESETS[src.preset]) || MASK_PRESETS.standard;
    const groups = {
      key: g.key !== undefined ? Boolean(g.key) : base.key,
      entities: g.entities !== undefined ? Boolean(g.entities) : base.entities,
      contact: g.contact !== undefined ? Boolean(g.contact) : base.contact,
      id: g.id !== undefined ? Boolean(g.id) : base.id,
      fin: g.fin !== undefined ? Boolean(g.fin) : base.fin,
      tech: g.tech !== undefined ? Boolean(g.tech) : base.tech
    };
    return {
      enabled,
      preset: detectPreset(groups),
      confirmMode,
      groups
    };
  }

  function loadMaskSettings(storage) {
    if (!storage || typeof storage.getItem !== 'function') return normalizeMaskSettings(null);
    try {
      const raw = storage.getItem(SETTINGS_STORAGE_KEY);
      if (!raw) return normalizeMaskSettings(null);
      return normalizeMaskSettings(JSON.parse(raw));
    } catch (e) {
      return normalizeMaskSettings(null);
    }
  }

  function saveMaskSettings(storage, settings) {
    const normalized = normalizeMaskSettings(settings);
    if (!storage || typeof storage.setItem !== 'function') return normalized;
    try {
      storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
    } catch (e) {
      // Ignore storage failures.
    }
    return normalized;
  }

  function resolveEnabledCategories(settingsOrGroups) {
    const norm = normalizeMaskSettings(settingsOrGroups);
    const g = norm.groups;
    const masterEnabled = norm.enabled !== false;
    const out = {};
    Object.keys(MASK_GROUPS).forEach((groupName) => {
      const enabled = masterEnabled && Boolean(g[groupName]);
      MASK_GROUPS[groupName].forEach((cat) => {
        out[cat] = enabled;
      });
    });
    // Unknown-genre Layer 2 spans ('entity') stay protected whenever any contextual category is enabled.
    out.entity = masterEnabled && Boolean(g.entities || g.contact || g.id);
    // User-registered custom dictionary terms stay protected whenever PII masking is enabled.
    out.custom = masterEnabled;
    return out;
  }

  function needsLayer2Model(settingsOrEnabled) {
    if (!settingsOrEnabled || typeof settingsOrEnabled !== 'object') return true;
    if (settingsOrEnabled.enabled === false) return false;
    const enabled = Object.prototype.hasOwnProperty.call(settingsOrEnabled, 'groups') ||
      Object.prototype.hasOwnProperty.call(settingsOrEnabled, 'entities')
      ? resolveEnabledCategories(settingsOrEnabled)
      : settingsOrEnabled;
    return Boolean(
      isCategoryEnabled(enabled, 'org') ||
      isCategoryEnabled(enabled, 'person') ||
      isCategoryEnabled(enabled, 'address') ||
      isCategoryEnabled(enabled, 'id') ||
      isCategoryEnabled(enabled, 'entity')
    );
  }

  function indexToLabel(index) {
    const plat = (global && global.SykiPlatform)
      || (typeof require === 'function' && typeof module !== 'undefined' && module.exports ? require('./platform.js') : null);
    return plat && typeof plat.toBase26Label === 'function' ? plat.toBase26Label(index) : '';
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function isCategoryEnabled(enabledCategories, category) {
    if (!enabledCategories || typeof enabledCategories !== 'object') return true;
    if (Object.prototype.hasOwnProperty.call(enabledCategories, category)) {
      return enabledCategories[category] !== false;
    }
    const label = CATEGORY_LABELS[category];
    if (label && Object.prototype.hasOwnProperty.call(enabledCategories, label)) {
      return enabledCategories[label] !== false;
    }
    return true;
  }

  function normalizeDictionary(entries) {
    if (!Array.isArray(entries)) return [];
    const seen = new Set();
    const out = [];
    for (let i = 0; i < entries.length; i++) {
      const item = entries[i];
      let term = '';
      let category = 'custom';
      if (typeof item === 'string') {
        term = item.trim();
      } else if (item && typeof item === 'object') {
        if (typeof item.term === 'string') term = item.term.trim();
        category = normalizeCategory(item.category);
      }
      if (!term || seen.has(term)) continue;
      seen.add(term);
      out.push({ term, category });
    }
    return out;
  }

  function loadDictionary(storage) {
    if (!storage || typeof storage.getItem !== 'function') return [];
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return normalizeDictionary(parsed);
    } catch (e) {
      return [];
    }
  }

  function saveDictionary(storage, entries) {
    const normalized = normalizeDictionary(entries);
    if (!storage || typeof storage.setItem !== 'function') return normalized;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(normalized));
    } catch (e) {
      // Ignore storage failures.
    }
    return normalized;
  }

  function trimAddressTailJs(str) {
    const particles = ['から', 'まで', 'より', 'にて', 'の', 'で', 'に', 'へ', 'を', 'が', 'は', 'と'];
    let end = str.length;
    for (let i = 0; i < particles.length; i++) {
      const idx = str.indexOf(particles[i]);
      if (idx > 0 && /[0-9０-９]/.test(str.slice(0, idx))) {
        if (idx < end) end = idx;
      }
    }
    return end;
  }

  function normalizeVariantKeyJs(category, orig) {
    if (category !== 'person' && category !== 'org' && category !== 'entity') return '';
    let out = String(orig || '').replace(/[\s\u3000]+/g, '');
    out = out.replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
    out = out.toLowerCase();
    if (category === 'person') {
      const honorifics = ['様', 'さん', '氏', '殿', '先生', '部長', '課長', '社長', 'くん', 'ちゃん'];
      for (let i = 0; i < honorifics.length; i++) {
        const h = honorifics[i];
        if (out.endsWith(h) && out.length > h.length) {
          out = out.slice(0, out.length - h.length);
          break;
        }
      }
    }
    return out;
  }

  const FIN_TABLE_HEADERS = [
    '単価', '金額', '原価', '価格', '見積', '小計', '合計', '報酬', '給与', '年俸', '月給', '日当',
    'price', 'unit_price', 'amount', 'cost', 'fee', 'total', 'subtotal', 'salary', 'wage'
  ];

  const TECH_TABLE_HEADERS = [
    '温度', '炉温', '圧力', '回転数', '送り速度', '流量', '保持時間', '焼成時間', '硬化時間',
    '配合比', '混合比', '添加量', '濃度', '粘度', '比重', '硬度', '膜厚', '板厚', '公差',
    '電圧', '電流', '湿度', '露点', 'ph',
    'temperature', 'temp', 'pressure', 'rpm', 'flow_rate', 'thickness', 'tolerance',
    'viscosity', 'concentration', 'ratio', 'torque', 'humidity'
  ];

  function matchesTableHeader(normHeader, headers) {
    for (let i = 0; i < headers.length; i++) {
      const h = headers[i];
      if (normHeader === h || normHeader.includes(h)) return true;
    }
    return false;
  }

  function isNumericTableCell(cell) {
    const t = cell.trim();
    return t.length > 0 && /^[±＋\-－]?[0-9０-９,，.〜～~\s±＋]+(?:[A-Za-z℃°%μµΩ]+)?$/.test(t) && /[0-9０-９]/.test(t);
  }

  function detectTableSpansJs(input, layer1Spans, finEnabled, techEnabled) {
    if (!finEnabled && !techEnabled) return layer1Spans;
    if (input.indexOf('|') === -1 && input.indexOf('\t') === -1 && input.indexOf(',') === -1) {
      return layer1Spans;
    }

    const rawLines = input.split('\n');
    const lines = new Array(rawLines.length);
    let off = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i];
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      lines[i] = { off, line };
      off += raw.length + 1;
    }

    const passSpans = [];
    let i = 0;
    while (i < lines.length) {
      const { line } = lines[i];
      const trimmed = line.trim();
      const delim = (trimmed.startsWith('|') && trimmed.endsWith('|')) ? '|' :
        (line.includes('\t') ? '\t' : (line.includes(',') ? ',' : null));
      if (delim) {
        const cols = delim === '|' ? trimmed.slice(1, -1).split('|') : line.split(delim);
        const colCategories = new Array(cols.length);
        let hasTargetCol = false;
        for (let c = 0; c < cols.length; c++) {
          const normHeader = cols[c].trim().replace(/^["'`]|["'`]$/g, '').toLowerCase();
          // Check financial headers before tech headers so financial keeps precedence on ambiguous headers.
          if (finEnabled && matchesTableHeader(normHeader, FIN_TABLE_HEADERS)) {
            colCategories[c] = 'fin';
            hasTargetCol = true;
          } else if (techEnabled && matchesTableHeader(normHeader, TECH_TABLE_HEADERS)) {
            colCategories[c] = 'tech';
            hasTargetCol = true;
          }
        }
        if (hasTargetCol) {
          let j = i + 1;
          while (j < lines.length) {
            const rowOff = lines[j].off;
            const rowLine = lines[j].line;
            const rowTrim = rowLine.trim();
            if (!rowTrim) break;
            if (delim === '|') {
              if (!rowTrim.startsWith('|') || !rowTrim.endsWith('|')) break;
              if (/^[|:\-\s\t]+$/.test(rowTrim)) { j++; continue; }
            } else if (!rowLine.includes(delim)) {
              break;
            }
            let cellStart = delim === '|' ? rowLine.indexOf('|') + 1 : 0;
            const rowEnd = delim === '|' ? rowLine.lastIndexOf('|') : rowLine.length;
            const cells = rowLine.slice(cellStart, rowEnd).split(delim);
            for (let c = 0; c < cells.length; c++) {
              const cell = cells[c];
              const category = colCategories[c];
              if (category) {
                const ltrim = cell.replace(/^\s+/, '');
                const lead = cell.length - ltrim.length;
                const rtrim = ltrim.replace(/\s+$/, '');
                if (isNumericTableCell(rtrim)) {
                  const s = rowOff + cellStart + lead;
                  const e = s + rtrim.length;
                  const lastPass = passSpans.length > 0 ? passSpans[passSpans.length - 1] : null;
                  if ((!lastPass || s >= lastPass.end) && !overlapsSorted(layer1Spans, s, e)) {
                    passSpans.push({ start: s, end: e, category, layer: 1, priority: 1 });
                  }
                }
              }
              cellStart += cell.length + 1;
            }
            j++;
          }
          i = j;
          continue;
        }
      }
      i++;
    }

    return passSpans.length > 0 ? mergeDisjointSorted(layer1Spans, passSpans) : layer1Spans;
  }

  function overlapsSorted(sortedDisjoint, start, end) {
    let lo = 0;
    let hi = sortedDisjoint.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sortedDisjoint[mid].end <= start) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo < sortedDisjoint.length && sortedDisjoint[lo].start < end;
  }

  function mergeDisjointSorted(a, b) {
    if (b.length === 0) return a;
    if (a.length === 0) return b;
    const out = new Array(a.length + b.length);
    let i = 0;
    let j = 0;
    let k = 0;
    while (i < a.length && j < b.length) {
      if (a[i].start <= b[j].start) {
        out[k++] = a[i++];
      } else {
        out[k++] = b[j++];
      }
    }
    while (i < a.length) out[k++] = a[i++];
    while (j < b.length) out[k++] = b[j++];
    return out;
  }

  function unionSortedIntervals(a, b) {
    if (b.length === 0) return a;
    if (a.length === 0) return b;
    const out = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      let cur;
      if (j >= b.length || (i < a.length && a[i].start <= b[j].start)) {
        cur = a[i++];
      } else {
        cur = b[j++];
      }
      if (out.length === 0 || cur.start > out[out.length - 1].end) {
        out.push({ start: cur.start, end: cur.end });
      } else if (cur.end > out[out.length - 1].end) {
        out[out.length - 1].end = cur.end;
      }
    }
    return out;
  }


  function mergeSpans(input, spans) {
    if (!Array.isArray(spans) || spans.length === 0) return [];
    const valid = [];
    for (let i = 0; i < spans.length; i++) {
      const s = spans[i];
      if (!s || typeof s.start !== 'number' || typeof s.end !== 'number') continue;
      const start = Math.max(0, Math.floor(s.start));
      const end = Math.min(input.length, Math.floor(s.end));
      if (end <= start) continue;
      valid.push({
        start,
        end,
        category: normalizeCategory(s.category),
        layer: typeof s.layer === 'number' ? s.layer : 1,
        irreversible: Boolean(s.irreversible),
        priority: typeof s.priority === 'number' ? s.priority : 0
      });
    }
    if (valid.length === 0) return [];

    // Sort by start ascending, then higher-priority layer (lower layer number), then longer span.
    valid.sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      if (a.layer !== b.layer) return a.layer - b.layer;
      return (b.end - b.start) - (a.end - a.start);
    });

    const merged = [valid[0]];
    for (let i = 1; i < valid.length; i++) {
      const cur = valid[i];
      const prev = merged[merged.length - 1];
      if (cur.start < prev.end) {
        // Union range (max coverage) and keep higher-priority layer metadata (Layer 0 > 1 > 2).
        prev.end = Math.max(prev.end, cur.end);
        const curWins =
          cur.layer < prev.layer ||
          (cur.layer === prev.layer && cur.priority > prev.priority);
        if (curWins) {
          prev.category = cur.category;
          prev.layer = cur.layer;
          prev.irreversible = prev.irreversible || cur.irreversible;
          prev.priority = cur.priority;
        } else {
          prev.irreversible = prev.irreversible || cur.irreversible;
        }
      } else {
        merged.push(cur);
      }
    }

    for (let i = 0; i < merged.length; i++) {
      merged[i].original = input.slice(merged[i].start, merged[i].end);
    }
    return merged;
  }

  function maskText(text, options) {
    if (text === null || text === undefined) {
      return { maskedText: '', mappings: [], hitCount: 0 };
    }
    const input = typeof text === 'string' ? text : String(text);
    if (input.length === 0) {
      return { maskedText: '', mappings: [], hitCount: 0 };
    }

    const opts = options && typeof options === 'object' ? options : {};
    if (opts.enabled === false) {
      return { maskedText: input, mappings: [], hitCount: 0 };
    }
    const enabledCategories = opts.enabledCategories;
    const customEntries = normalizeDictionary(opts.customEntries)
      .filter((entry) => isCategoryEnabled(enabledCategories, 'custom') || isCategoryEnabled(enabledCategories, entry.category))
      .sort((a, b) => b.term.length - a.term.length);

    let layer1Spans = [];

    // 1. Custom dictionary entries (longest-first priority within Layer 1).
    for (let i = 0; i < customEntries.length; i++) {
      const entry = customEntries[i];
      let fromIndex = 0;
      const passSpans = [];
      while (fromIndex < input.length) {
        const idx = input.indexOf(entry.term, fromIndex);
        if (idx === -1) break;
        const end = idx + entry.term.length;
        if (!overlapsSorted(layer1Spans, idx, end)) {
          passSpans.push({ start: idx, end, category: entry.category, layer: 1, priority: 2 });
        }
        fromIndex = end;
      }
      if (passSpans.length > 0) {
        layer1Spans = mergeDisjointSorted(layer1Spans, passSpans);
      }
    }

    // 2. Built-in regex patterns (Layer 1).
    for (let i = 0; i < BUILTIN_PATTERNS.length; i++) {
      const pat = BUILTIN_PATTERNS[i];
      if (!isCategoryEnabled(enabledCategories, pat.category)) continue;
      const re = new RegExp(pat.regex.source, pat.regex.flags);
      const passSpans = [];
      let match;
      while ((match = re.exec(input)) !== null) {
        if (match[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        let start = match.index;
        let matchedStr = match[0];
        if (pat.captureGroup) {
          let grpVal = null;
          for (let g = 1; g < match.length; g++) {
            if (match[g] !== undefined) {
              grpVal = match[g];
              break;
            }
          }
          if (!grpVal) continue;
          const relIdx = match[0].indexOf(grpVal);
          if (relIdx === -1) continue;
          start = match.index + relIdx;
          matchedStr = grpVal;
          if (pat.category === 'key' && /^(?:true|false|null|\d+)$/i.test(matchedStr)) continue;
        }
        let end = start + matchedStr.length;
        if (pat.trimAddressTail) {
          end = start + trimAddressTailJs(matchedStr);
        }
        const lastPass = passSpans.length > 0 ? passSpans[passSpans.length - 1] : null;
        if (end > start && (!lastPass || start >= lastPass.end) && !overlapsSorted(layer1Spans, start, end)) {
          passSpans.push({ start, end, category: pat.category, layer: 1, priority: 1 });
        }
      }
      if (passSpans.length > 0) {
        layer1Spans = mergeDisjointSorted(layer1Spans, passSpans);
      }
    }
    layer1Spans = detectTableSpansJs(
      input,
      layer1Spans,
      isCategoryEnabled(enabledCategories, 'fin'),
      isCategoryEnabled(enabledCategories, 'tech')
    );

    // 3. Merge Layer 1 spans with any external spans (Layer 0 / Layer 2).
    // Layer 2-only post-processing: safe trailing-boundary trim + narrow tech/quant exclusion.
    // Never applied to Layer 0/1 rule results; ORD/SKU-style identifiers are intentionally kept.
    const LAYER2_TECH_TERM_EXCLUDES = new Set([
      'Mermaid', 'Markdown', 'GitHub', 'GitLab', 'Vulkan', 'Metal',
      'tokio', 'ONNX', 'Rust', 'llama.cpp', 'CUDA', 'ROCm',
      'GGUF', 'Safetensors', 'PyTorch', 'TensorFlow',
      'Docker', 'Kubernetes', 'TypeScript', 'JavaScript', 'Python',
      'SQLite', 'PostgreSQL', 'Redis', 'Linux', 'Windows', 'macOS'
    ]);
    const LAYER2_QUANT_EXCLUDE_RE = /^(?:I?Q\d+(?:_[A-Z0-9]+)*|F16|F32|BF16|FP16|FP32|INT8|INT4)$/;
    const LAYER2_TRAILING_SUFFIXES = [
      'の会議室', 'の事務所', 'の本社', 'の支店',
      'の', 'に', 'へ', 'で', 'は', 'が', 'を', '、', '。', '.', ','
    ];
    function postprocessLayer2Span(text, start, end, category) {
      let s = start;
      let e = end;
      let spanStr = text.slice(s, e);
      const lead = spanStr.match(/^\s+/);
      if (lead) { s += lead[0].length; spanStr = spanStr.slice(lead[0].length); }
      const trail = spanStr.match(/\s+$/);
      if (trail) { e -= trail[0].length; spanStr = spanStr.slice(0, -trail[0].length); }
      let changed = true;
      while (changed && spanStr.length > 0) {
        changed = false;
        for (let j = 0; j < LAYER2_TRAILING_SUFFIXES.length; j++) {
          const suf = LAYER2_TRAILING_SUFFIXES[j];
          if (spanStr.length > suf.length && spanStr.endsWith(suf)) {
            e -= suf.length;
            spanStr = spanStr.slice(0, -suf.length);
            changed = true;
            break;
          }
        }
      }
      if (e <= s || !spanStr) return null;
      if (category === 'id' || category === 'org' || category === 'entity') {
        if (LAYER2_TECH_TERM_EXCLUDES.has(spanStr) || LAYER2_QUANT_EXCLUDE_RE.test(spanStr)) {
          return null;
        }
      }
      return { start: s, end: e };
    }

    const allSpans = layer1Spans.slice();
    const minScore = typeof opts.minScore === 'number' ? opts.minScore : null;
    if (Array.isArray(opts.externalSpans)) {
      for (let i = 0; i < opts.externalSpans.length; i++) {
        const ext = opts.externalSpans[i];
        if (!ext) continue;
        if (minScore !== null && typeof ext.score === 'number' && ext.score < minScore) continue;
        const range = resolveExternalSpanRange(input, ext);
        if (!range) continue;
        const rawSpanText = input.slice(range.start, range.end);
        const cat = normalizeExternalCategory(ext, rawSpanText);
        if (!cat) continue;
        const isIrreversible = Boolean(ext.irreversible);
        const layer = typeof ext.layer === 'number' ? ext.layer : 2;
        if (!isIrreversible && !isCategoryEnabled(enabledCategories, cat)) continue;
        let start = range.start;
        let end = range.end;
        if (layer === 2 && !isIrreversible) {
          const refined = postprocessLayer2Span(input, start, end, cat);
          if (!refined) continue;
          start = refined.start;
          end = refined.end;
        }
        allSpans.push({
          start,
          end,
          category: cat,
          layer,
          irreversible: isIrreversible,
          priority: typeof ext.priority === 'number' ? ext.priority : 0
        });
      }
    }

    let selected = mergeSpans(input, allSpans);

    // B5: Optional excludeTerms / excludePatterns filtering (except irreversible Layer 0)
    const exTerms = Array.isArray(opts.excludeTerms) ? opts.excludeTerms : [];
    const exRegexes = Array.isArray(opts.excludePatterns)
      ? opts.excludePatterns.map((p) => new RegExp(p))
      : [];
    if (exTerms.length > 0 || exRegexes.length > 0) {
      const exTermSet = exTerms.length > 0 ? new Set(exTerms) : null;
      selected = selected.filter((sp) => {
        if (sp.layer === 0 || sp.irreversible) return true;
        if (exTermSet !== null && exTermSet.has(sp.original)) return false;
        for (let r = 0; r < exRegexes.length; r++) {
          if (exRegexes[r].test(sp.original)) return false;
        }
        return true;
      });
    }

    if (selected.length === 0) {
      return { maskedText: input, mappings: [], hitCount: 0 };
    }

    const categoryCounters = Object.create(null);
    const tokenByKey = Object.create(null);
    const normTokenByKey = Object.create(null);
    const mappingsByToken = Object.create(null);
    const mappings = [];
    const replacements = new Array(selected.length);

    // Pre-index existing placeholder-shaped literals in O(N) once before token assignment.
    const hasDoubleOpenBracket = input.indexOf('[[') !== -1;
    let existingTokens = null;
    if (hasDoubleOpenBracket) {
      existingTokens = new Set();
      const existingRe = /\[\[[A-Z]+_[A-Z]+\]\]/g;
      let exM;
      while ((exM = existingRe.exec(input)) !== null) {
        existingTokens.add(exM[0]);
      }
    }

    // Assign deterministic tokens in document order, skipping collisions with original text.
    const secretPlaceholder = resolveSecretPlaceholder(opts);
    for (let i = 0; i < selected.length; i++) {
      const span = selected[i];
      if (span.irreversible) {
        replacements[i] = secretPlaceholder;
        continue;
      }

      const key = span.category + '\0' + span.original;
      const normStr = normalizeVariantKeyJs(span.category, span.original);
      const normKey = normStr ? span.category + '\0' + normStr : '';
      let token = tokenByKey[key] || (normKey ? normTokenByKey[normKey] : undefined);
      if (!token) {
        let countForCat = categoryCounters[span.category] || 0;
        const label = CATEGORY_TOKENS[span.category] || CATEGORY_TOKENS.custom;
        let candidate = '';
        do {
          candidate = '[[' + label + indexToLabel(countForCat) + ']]';
          countForCat += 1;
        } while (
          Object.prototype.hasOwnProperty.call(mappingsByToken, candidate) ||
          (existingTokens !== null && existingTokens.has(candidate))
        );
        categoryCounters[span.category] = countForCat;
        token = candidate;
        tokenByKey[key] = token;
        if (normKey) normTokenByKey[normKey] = token;
        const mapping = {
          token,
          original: span.original,
          category: span.category,
          count: 0
        };
        mappingsByToken[token] = mapping;
        mappings.push(mapping);
      } else if (!tokenByKey[key]) {
        tokenByKey[key] = token;
      }
      mappingsByToken[token].count += 1;
      replacements[i] = token;
    }

    // D1: Recall any detected org/person/entity originals across uncovered regions of `input`.
    const finalItems = selected.map((sp, idx) => ({ start: sp.start, end: sp.end, repl: replacements[idx] }));
    const recallEntries = mappings
      .filter((m) => (m.category === 'org' || m.category === 'person' || m.category === 'entity') && m.original.length >= 2)
      .sort((a, b) => b.original.length - a.original.length);
    if (recallEntries.length > 0) {
      let covered = selected;
      if (hasDoubleOpenBracket) {
        const phSpans = [];
        const phRe = /\[\[[^\]]+\]\]/g;
        let phM;
        while ((phM = phRe.exec(input)) !== null) {
          phSpans.push({ start: phM.index, end: phM.index + phM[0].length });
        }
        if (phSpans.length > 0) {
          covered = unionSortedIntervals(selected, phSpans);
        }
      }
      let addedRecall = false;
      for (let r = 0; r < recallEntries.length; r++) {
        const entry = recallEntries[r];
        const isAsciiWord = /^[A-Za-z0-9_-]+$/.test(entry.original);
        const passCovered = [];
        let pos = 0;
        while (pos < input.length) {
          const idx = input.indexOf(entry.original, pos);
          if (idx === -1) break;
          const end = idx + entry.original.length;
          pos = end;
          if (isAsciiWord) {
            const bOk = idx === 0 || !/[A-Za-z0-9_]/.test(input[idx - 1]);
            const aOk = end === input.length || !/[A-Za-z0-9_]/.test(input[end]);
            if (!bOk || !aOk) continue;
          }
          const lastPass = passCovered.length > 0 ? passCovered[passCovered.length - 1] : null;
          if ((!lastPass || idx >= lastPass.end) && !overlapsSorted(covered, idx, end)) {
            passCovered.push({ start: idx, end });
            mappingsByToken[entry.token].count += 1;
            finalItems.push({ start: idx, end, repl: entry.token });
            addedRecall = true;
          }
        }
        if (passCovered.length > 0) {
          covered = mergeDisjointSorted(covered, passCovered);
        }
      }
      if (addedRecall) {
        finalItems.sort((a, b) => a.start - b.start);
      }
    }

    // Apply replacements in a single linear forward pass.
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < finalItems.length; i++) {
      const span = finalItems[i];
      if (span.start > cursor) {
        parts.push(input.slice(cursor, span.start));
      }
      parts.push(span.repl);
      cursor = span.end;
    }
    if (cursor < input.length) {
      parts.push(input.slice(cursor));
    }
    const masked = parts.join('');

    return {
      maskedText: masked,
      mappings,
      hitCount: finalItems.length
    };
  }

  function unmaskTextWithReport(text, mappings) {
    if (text === null || text === undefined) {
      return { restoredText: '', restoredCount: 0, missingTokens: [], corruptedTokens: [] };
    }
    const input = typeof text === 'string' ? text : String(text);
    if (!input || !Array.isArray(mappings) || mappings.length === 0) {
      return { restoredText: input, restoredCount: 0, missingTokens: [], corruptedTokens: [] };
    }

    const tokenToOriginal = Object.create(null);
    const tokens = [];
    for (let i = 0; i < mappings.length; i++) {
      const m = mappings[i];
      if (!m || typeof m.token !== 'string' || !m.token || typeof m.original !== 'string') continue;
      if (!Object.prototype.hasOwnProperty.call(tokenToOriginal, m.token)) {
        tokens.push(m.token);
      }
      tokenToOriginal[m.token] = m.original;
    }

    if (tokens.length === 0) {
      return { restoredText: input, restoredCount: 0, missingTokens: [], corruptedTokens: [] };
    }

    // Longest token first so [[ORG_AA]] is matched before [[ORG_A]].
    tokens.sort((a, b) => b.length - a.length);
    const seenTokens = Object.create(null);
    let restoredCount = 0;

    // Build flexible matchers per token so minor LLM formatting drift (spaces, casing, single/fullwidth brackets, escaped underscores) still restores.
    const innerToToken = Object.create(null);
    const flexPatterns = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const isBracketed = tok.startsWith('[') && tok.endsWith(']');
      const inner = isBracketed ? tok.replace(/^\[+/, '').replace(/\]+$/, '').trim() : '';
      if (inner) {
        innerToToken[inner.toUpperCase()] = tok;
        const innerPattern = escapeRegExp(inner).replace(/_/g, '\\\\?_');
        const isStructuredCode = /^[A-Z]{2,}_[A-Z0-9]+$/i.test(inner);
        const openBracket = isStructuredCode ? '(?:\\[\\[?|［［?|【|（)' : '(?:\\[\\[?|［［?|【)';
        const closeBracket = isStructuredCode ? '(?:\\]\\]?|］］?|】|）)' : '(?:\\]\\]?|］］?|】)';
        flexPatterns.push(openBracket + '\\s*' + innerPattern + '\\s*' + closeBracket);
      } else {
        flexPatterns.push(escapeRegExp(tok));
      }
    }

    const re = new RegExp(flexPatterns.join('|'), 'gi');
    const restoredText = input.replace(re, (matched) => {
      if (Object.prototype.hasOwnProperty.call(tokenToOriginal, matched)) {
        seenTokens[matched] = true;
        restoredCount += 1;
        return tokenToOriginal[matched];
      }
      const normInner = matched
        .replace(/^(?:\[+|［+|【|（)/, '')
        .replace(/(?:\]+|］+|】|）)$/, '')
        .replace(/\\_/g, '_')
        .trim()
        .toUpperCase();
      const canonical = innerToToken[normInner];
      if (canonical && Object.prototype.hasOwnProperty.call(tokenToOriginal, canonical)) {
        seenTokens[canonical] = true;
        restoredCount += 1;
        return tokenToOriginal[canonical];
      }
      return matched;
    });

    const missingTokens = [];
    for (let i = 0; i < tokens.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(seenTokens, tokens[i])) {
        missingTokens.push(tokens[i]);
      }
    }

    // Detect leftover corrupted double-bracket placeholder tokens, ignoring literals legitimately present in restored originals.
    const corruptedTokens = [];
    if (restoredText.indexOf('[[') !== -1) {
      const allowedFromOriginals = new Set();
      const bracketRe = /\[\[[^\[\]\r\n]{1,64}\]\]/g;
      for (let i = 0; i < tokens.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(seenTokens, tokens[i])) continue;
        const orig = tokenToOriginal[tokens[i]];
        if (orig && orig.indexOf('[[') !== -1) {
          bracketRe.lastIndex = 0;
          let om;
          while ((om = bracketRe.exec(orig)) !== null) {
            allowedFromOriginals.add(om[0]);
          }
        }
      }
      const seenCorrupted = new Set();
      bracketRe.lastIndex = 0;
      let cm;
      while ((cm = bracketRe.exec(restoredText)) !== null) {
        const leftover = cm[0];
        if (!allowedFromOriginals.has(leftover) && !seenCorrupted.has(leftover)) {
          seenCorrupted.add(leftover);
          corruptedTokens.push(leftover);
        }
      }
    }

    return { restoredText, restoredCount, missingTokens, corruptedTokens };
  }

  function unmaskText(text, mappings) {
    return unmaskTextWithReport(text, mappings).restoredText;
  }

  const api = {
    STORAGE_KEY,
    SETTINGS_STORAGE_KEY,
    CATEGORY_LABELS,
    CATEGORY_I18N_KEYS,
    getCategoryLabel,
    inferCategoryFromToken,
    MASK_GROUPS,
    MASK_PRESETS,
    maskText,
    mergeSpans,
    unmaskText,
    unmaskTextWithReport,
    normalizeDictionary,
    loadDictionary,
    saveDictionary,
    normalizeMaskSettings,
    loadMaskSettings,
    saveMaskSettings,
    resolveEnabledCategories,
    needsLayer2Model,
    inferCategoryFromSpan
  };

  global.PiiMasker = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
