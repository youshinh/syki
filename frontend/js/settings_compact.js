// syki::sok Settings dialog, compact & smart view. The dialog lists every option syki::sok has (about 80 fields and 50 lines of
// explanation) and a first-time user only needs a handful of them. This module makes it approachable without removing
// anything:
//   * every section that a beginner does not need is folded into a <details> that starts closed (the sections marked
//     data-basic on their header stay open; data-plain leaves a section as it is). The "Show advanced" switch in the
//     dialog header opens them all and is remembered;
//   * the explanatory <small> under a field is hidden behind a small "?" button next to that field. Status and warning
//     lines are never hidden: a <small> that has an id (the code writes to it), starts hidden, or says data-keep stays;
//   * each section header shows a live ON/OFF/model status badge, AI connection overrides fold neatly when inherited,
//     and the cross-tab search bar filters & auto-expands matching fields across every tab.
//
// It only moves and hides nodes that already exist (no node is cloned or rebuilt), so every id, listener and
// data-i18n keeps working, and a value is read or saved the same whether its section is open or closed.
(function (global) {
  'use strict';

  const STORE_KEY = 'syki_settings_show_advanced';
  const SEARCH_ANNOUNCE_DEBOUNCE_MS = 300;

  const SECTION_TOGGLES = {
    sectionAutocomplete: 'cfg-auto-enabled',
    sectionSemantic: 'cfg-semantic-enabled'
  };

  const DEFAULT_OVERRIDE_VALUES = new Set([
    'http://localhost:11434',
    'https://generativelanguage.googleapis.com',
    'https://openrouter.ai/api/v1',
    'bge-m3',
    'gemini-flash-lite-latest',
    'gemini-3.1-flash-lite-image'
  ]);

  // ---- pure helpers (exported for Node tests) -----------------------------------------------

  // nodes: the children of a pane, as { header, basic, plain, hidden }. Returns one entry per section header:
  // { start, end (exclusive), basic, plain, hidden } - the nodes after a header, up to the next one, belong to its section.
  // Nodes before the first header (the fields that need no heading) belong to no section and are left alone.
  function planSections(nodes) {
    const heads = [];
    nodes.forEach(function (n, i) { if (n.header) heads.push(i); });
    return heads.map(function (start, k) {
      return {
        start: start,
        end: k + 1 < heads.length ? heads[k + 1] : nodes.length,
        basic: !!nodes[start].basic,
        plain: !!nodes[start].plain,
        hidden: !!nodes[start].hidden
      };
    });
  }

  // True for an explanation that goes behind the "?" button. info: { id, startsHidden, keep, dataHint, text }.
  function isHelpHint(info) {
    if (!info || !String(info.text || '').trim()) return false;
    if (info.dataHint) return true;                 // marked as a plain hint even though it has an id
    if (info.keep || info.startsHidden) return false; // meant to be seen, or shown by code when it applies
    return !info.id;                                // an id means the code writes a status into it
  }

  function matchesTerms(haystack, terms) {
    if (!terms || terms.length === 0) return true;
    const lower = String(haystack || '').toLowerCase();
    return terms.every(function (term) { return lower.indexOf(term) !== -1; });
  }

  function resolveI18n() {
    if (global.SykiI18n) return global.SykiI18n;
    try { return typeof require === 'function' ? require('./i18n.js') : null; } catch (e) { return null; }
  }

  function tLabel(doc, key, fallback, params) {
    const i18n = resolveI18n();
    if (i18n && typeof i18n.translate === 'function') {
      return i18n.translate(key, {
        doc: doc || global.document,
        defaultLang: 'en',
        fallback: fallback,
        params: params
      });
    }
    return fallback !== undefined ? fallback : key;
  }

  function formatSearchAnnouncement(totalMatches, switchedTabName, switchedTierName, doc) {
    const count = Number(totalMatches) || 0;
    if (count <= 0) return '';
    doc = doc || global.document;
    const countKey = count === 1 ? 'settingsSearchMatchesOne' : 'settingsSearchMatchesMany';
    const countFallback = count === 1 ? '{count} setting matched' : '{count} settings matched';
    const parts = [tLabel(doc, countKey, countFallback, { count: count })];

    const tabLabel = String(switchedTabName || '').trim();
    if (tabLabel) {
      parts.push(tLabel(doc, 'settingsSearchSwitchedTab', 'Switched to {tab} tab', { tab: tabLabel }));
    }

    const tierLabel = String(switchedTierName || '').trim();
    if (tierLabel) {
      parts.push(tLabel(doc, 'settingsSearchSwitchedTier', 'Switched to {tier} tier', { tier: tierLabel }));
    }

    const i18n = resolveI18n();
    const lang = i18n && typeof i18n.getUILang === 'function'
      ? i18n.getUILang({ doc: doc, defaultLang: 'en' })
      : 'en';
    const sep = lang === 'ja' ? '。' : '. ';
    return parts.join(sep);
  }

  // ---- DOM ----------------------------------------------------------------------------------

  function wrapSections(pane, doc) {
    const kids = Array.prototype.slice.call(pane.children);
    const plan = planSections(kids.map(function (k) {
      return {
        header: k.classList.contains('settings-section-header'),
        basic: k.hasAttribute('data-basic'),
        plain: k.hasAttribute('data-plain'),
        hidden: k.classList.contains('hidden')
      };
    }));
    plan.forEach(function (g) {
      if (g.plain || g.hidden) return;
      const header = kids[g.start];
      const details = doc.createElement('details');
      details.className = 'settings-section' + (g.basic ? ' is-basic' : '');
      details.open = g.basic;
      const summary = doc.createElement('summary');
      pane.insertBefore(details, header);
      summary.appendChild(header);
      details.appendChild(summary);
      const body = doc.createElement('div');
      body.className = 'settings-section-body';
      for (let i = g.start + 1; i < g.end; i++) body.appendChild(kids[i]);
      details.appendChild(body);
    });
  }

  function collapseHints(pane, doc) {
    const groups = [];
    pane.querySelectorAll('small').forEach(function (small) {
      const info = {
        id: small.id,
        startsHidden: small.classList.contains('hidden'),
        keep: small.hasAttribute('data-keep'),
        dataHint: small.hasAttribute('data-hint'),
        text: small.textContent
      };
      if (!isHelpHint(info)) return;
      const group = small.closest('.form-group') || small.parentElement;
      if (!group) return;
      small.classList.add('hint-collapsed');
      if (groups.indexOf(group) === -1) groups.push(group);
    });
    groups.forEach(function (group) {
      group.classList.add('has-hint');
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'hint-toggle';
      btn.setAttribute('aria-expanded', 'false');
      const mark = doc.createElement('span');
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = '?';
      const sr = doc.createElement('span');
      sr.className = 'visually-hidden';
      sr.setAttribute('data-i18n', 'settingsHelpToggle');
      sr.textContent = 'Show help';
      btn.appendChild(mark);
      btn.appendChild(sr);
      btn.addEventListener('click', function () {
        const open = group.classList.toggle('hint-open');
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      group.appendChild(btn);
    });
  }

  const TIER_OVERRIDE_BOX_PROVIDER_SELECT = {
    'cfg-fast-override-box': 'cfg-fast-provider',
    'cfg-thinking-override-box': 'cfg-thinking-provider'
  };

  function isOverrideCustomized(box, doc) {
    if (!box) return false;
    const providerSelectId = box.id && TIER_OVERRIDE_BOX_PROVIDER_SELECT[box.id];
    if (providerSelectId) {
      const lookupDoc = doc || box.ownerDocument || global.document;
      const providerSel = (lookupDoc && typeof lookupDoc.getElementById === 'function' && lookupDoc.getElementById(providerSelectId))
        || (box.parentElement && typeof box.parentElement.querySelector === 'function' && box.parentElement.querySelector('#' + providerSelectId));
      const providerVal = providerSel ? String(providerSel.value || '').trim() : '';
      if (providerVal && providerVal !== 'inherit') return true;
      const tierInputs = box.querySelectorAll('input[type="text"], input[type="password"]');
      for (let i = 0; i < tierInputs.length; i++) {
        if (String(tierInputs[i].value || '').trim()) return true;
      }
      return false;
    }
    const inputs = box.querySelectorAll('input[type="text"], input[type="password"]');
    for (let i = 0; i < inputs.length; i++) {
      const el = inputs[i];
      const val = String(el.value || '').trim();
      if (!val) continue;
      if (el.type === 'password') return true;
      if (!DEFAULT_OVERRIDE_VALUES.has(val)) return true;
    }
    return false;
  }

  function refreshOverrideBoxes(root, doc, syncOpen) {
    root.querySelectorAll('details.ai-override-box').forEach(function (box) {
      const customized = isOverrideCustomized(box, doc);
      const badge = box.querySelector('.ai-override-badge');
      if (badge) {
        badge.textContent = customized ? tLabel(doc, 'badgeCustom', 'Custom') : tLabel(doc, 'badgeInherited', 'Inherited');
        badge.classList.toggle('is-custom', customized);
      }
      if (syncOpen) {
        box.open = customized;
      }
    });
  }

  function refreshSectionBadges(root, doc) {
    root.querySelectorAll('details.settings-section').forEach(function (sec) {
      const header = sec.querySelector('.settings-section-header');
      const heading = header && header.querySelector('h3[data-i18n], h4[data-i18n]');
      if (!header || !heading) return;
      const key = heading.getAttribute('data-i18n');
      let badge = header.querySelector('.section-status-badge');
      if (!badge) {
        badge = doc.createElement('span');
        badge.className = 'section-status-badge';
        header.appendChild(badge);
      }
      const toggleId = SECTION_TOGGLES[key];
      if (toggleId) {
        const cb = doc.getElementById(toggleId);
        if (cb) {
          const on = !!cb.checked;
          badge.textContent = on ? tLabel(doc, 'badgeOn', 'ON') : tLabel(doc, 'badgeOff', 'OFF');
          badge.classList.toggle('is-on', on);
          badge.classList.toggle('is-off', !on);
          badge.classList.remove('hidden');
          return;
        }
      }
      if (key === 'sectionPiiMask') {
        const cb = doc.getElementById('cfg-pii-enabled');
        const presetEl = doc.getElementById('cfg-pii-preset');
        if (cb) {
          const on = !!cb.checked;
          if (on) {
            const presetVal = presetEl ? String(presetEl.value || 'strict').toLowerCase() : 'strict';
            const presetKeyMap = {
              strict: ['piiPresetShortStrict', 'Strict'],
              standard: ['piiPresetShortStandard', 'Standard'],
              minimal: ['piiPresetShortMinimal', 'Minimal'],
              custom: ['piiPresetShortCustom', 'Custom']
            };
            const pair = presetKeyMap[presetVal] || presetKeyMap.strict;
            const presetLabel = tLabel(doc, pair[0], pair[1]);
            badge.textContent = tLabel(doc, 'badgeOn', 'ON') + ' · ' + presetLabel;
          } else {
            badge.textContent = tLabel(doc, 'badgeOff', 'OFF');
          }
          badge.classList.toggle('is-on', on);
          badge.classList.toggle('is-off', !on);
          badge.classList.remove('hidden');
          return;
        }
      }
      if (key === 'sectionTextLLM') {
        const modelEl = doc.getElementById('cfg-model');
        const modelName = modelEl ? String(modelEl.value || '').trim() : '';
        if (modelName) {
          badge.textContent = modelName.length > 26 ? modelName.slice(0, 24) + '...' : modelName;
          badge.classList.add('is-on');
          badge.classList.remove('is-off', 'hidden');
          return;
        }
      }
      if (key === 'sectionDiagrams') {
        const localCb = doc.getElementById('cfg-syki-diagram-enabled');
        if (localCb && localCb.checked && !localCb.disabled) {
          badge.textContent = tLabel(doc, 'sykiDiagramDestLocal', 'Local diagram model');
          badge.classList.add('is-on');
          badge.classList.remove('is-off', 'hidden');
          return;
        }
      }
      badge.classList.add('hidden');
    });
  }

  function readShowAdvanced() {
    try { return global.localStorage.getItem(STORE_KEY) === '1'; } catch (e) { return false; }
  }

  function saveShowAdvanced(on) {
    try { global.localStorage.setItem(STORE_KEY, on ? '1' : '0'); } catch (e) { /* not remembered: still works */ }
  }

  // Opens every section (on) or returns to the default: only the basic ones open (off).
  function applyShowAdvanced(root, on) {
    root.querySelectorAll('details.settings-section').forEach(function (d) {
      d.open = on || d.classList.contains('is-basic');
    });
  }

  let groupTextCache = new WeakMap();

  function clearGroupTextCache() {
    groupTextCache = new WeakMap();
  }

  function textOfGroup(el) {
    if (!el) return '';
    if (groupTextCache.has(el)) {
      return groupTextCache.get(el);
    }
    let txt = el.textContent || '';
    el.querySelectorAll('input, textarea, select').forEach(function (inp) {
      if (inp.placeholder) txt += ' ' + inp.placeholder;
      if (inp.type !== 'password' && inp.value) txt += ' ' + inp.value;
    });
    const normalized = txt.toLowerCase();
    groupTextCache.set(el, normalized);
    return normalized;
  }

  let searchHooks = null;

  function setSearchHooks(hooks) {
    searchHooks = hooks || null;
  }

  function getSearchState(root) {
    if (!root._settingsSearchState) {
      root._settingsSearchState = {
        active: false,
        priorTier: null,
        priorDetailsOpen: new Map(),
        priorHiddenEls: new Map(),
        priorShortcutsFilter: '',
        announceTimer: null,
        pendingBaseTabId: null,
        pendingBaseTier: null,
        pendingRaf: null
      };
    }
    return root._settingsSearchState;
  }

  function cancelPendingAnnouncement(state, clearBaseline) {
    if (state && state.announceTimer != null) {
      if (typeof global.clearTimeout === 'function') {
        global.clearTimeout(state.announceTimer);
      }
      state.announceTimer = null;
    }
    if (state && clearBaseline !== false) {
      state.pendingBaseTabId = null;
      state.pendingBaseTier = null;
    }
  }

  function getTierDisplayName(root, doc, tier) {
    if (!tier) return '';
    const tierTabsEl = (doc && typeof doc.getElementById === 'function' && doc.getElementById('ai-tier-tabs')) ||
      (root && typeof root.querySelector === 'function' && root.querySelector('#ai-tier-tabs'));
    if (tierTabsEl && typeof tierTabsEl.querySelector === 'function') {
      const btn = tierTabsEl.querySelector('.ai-tier-tab[data-tier="' + tier + '"]');
      if (btn) {
        const nameEl = typeof btn.querySelector === 'function' ? btn.querySelector('.ai-tier-tab-name') : null;
        const label = String((nameEl ? nameEl.textContent : btn.textContent) || '').trim();
        if (label) return label;
      }
    }
    return String(tier);
  }

  function scheduleSearchAnnouncement(root, doc, state, message) {
    cancelPendingAnnouncement(state, false);
    if (!message || typeof global.setTimeout !== 'function') return;
    state.announceTimer = global.setTimeout(function () {
      state.announceTimer = null;
      state.pendingBaseTabId = null;
      state.pendingBaseTier = null;
      if (!state.active) return;
      const backdrop = root && typeof root.closest === 'function' ? root.closest('.modal-backdrop') : null;
      if (backdrop && backdrop.classList && backdrop.classList.contains('hidden')) return;
      if (global.A11y && typeof global.A11y.announce === 'function') {
        try {
          global.A11y.announce(message, 'polite', doc);
        } catch (e) { /* ignore */ }
      }
    }, SEARCH_ANNOUNCE_DEBOUNCE_MS);
  }

  function cancelPendingSearch(root) {
    const state = root && root._settingsSearchState;
    if (!state || state.pendingRaf == null) return;
    if (typeof global.cancelAnimationFrame === 'function') {
      global.cancelAnimationFrame(state.pendingRaf);
    }
    state.pendingRaf = null;
  }

  function scheduleSearchFilter(root, doc, searchEl) {
    if (typeof global.requestAnimationFrame !== 'function') {
      applySearchFilter(root, doc, searchEl.value);
      return;
    }
    const state = getSearchState(root);
    if (state.pendingRaf != null) return;
    state.pendingRaf = global.requestAnimationFrame(function () {
      state.pendingRaf = null;
      applySearchFilter(root, doc, searchEl.value);
    });
  }

  function syncTierSelection(doc, tier) {
    const tierSelectEl = doc.getElementById('cfg-text-tier-select');
    const tierTabsEl = doc.getElementById('ai-tier-tabs');
    const val = tier || 'standard';
    const targetPanel = doc.getElementById('text-tier-panel-' + val);
    const panelAlreadyShown = !targetPanel || !targetPanel.classList.contains('hidden');
    if (tierSelectEl && tierSelectEl.value === val && panelAlreadyShown) {
      return;
    }
    if (tierSelectEl) {
      tierSelectEl.value = val;
    }
    ['standard', 'fast', 'thinking'].forEach(function (k) {
      const panel = doc.getElementById('text-tier-panel-' + k);
      if (panel) panel.classList.toggle('hidden', k !== val);
    });
    if (tierTabsEl && typeof tierTabsEl.querySelectorAll === 'function') {
      tierTabsEl.querySelectorAll('.ai-tier-tab').forEach(function (btn) {
        const active = (btn.dataset && btn.dataset.tier) === val || btn.getAttribute('data-tier') === val;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
    }
  }

  function clearTierBadges(root) {
    root.querySelectorAll('.ai-tier-tab').forEach(function (btn) {
      btn.removeAttribute('data-match-count');
      btn.removeAttribute('title');
    });
  }

  function ensureEmptyState(root, doc) {
    let emptyEl = doc.getElementById('settings-search-empty');
    const modalBody = root.querySelector('.modal-body');
    if (!emptyEl && modalBody) {
      emptyEl = doc.createElement('div');
      emptyEl.id = 'settings-search-empty';
      emptyEl.className = 'settings-search-empty hidden';
      emptyEl.setAttribute('role', 'status');
      emptyEl.setAttribute('aria-live', 'polite');

      const msgEl = doc.createElement('p');
      msgEl.id = 'settings-search-empty-msg';
      msgEl.className = 'settings-search-empty-msg';

      const hintEl = doc.createElement('p');
      hintEl.className = 'settings-search-empty-hint';
      hintEl.setAttribute('data-i18n', 'settingsSearchNoMatchesHint');
      hintEl.textContent = tLabel(doc, 'settingsSearchNoMatchesHint', 'Try a different keyword, or clear the search to browse all tabs.');

      const btnEl = doc.createElement('button');
      btnEl.type = 'button';
      btnEl.id = 'btn-settings-search-clear';
      btnEl.className = 'btn-secondary settings-search-clear-btn';
      btnEl.setAttribute('data-i18n', 'settingsSearchClear');
      btnEl.textContent = tLabel(doc, 'settingsSearchClear', 'Clear search');

      emptyEl.appendChild(msgEl);
      emptyEl.appendChild(hintEl);
      emptyEl.appendChild(btnEl);
      modalBody.appendChild(emptyEl);
    }
    if (emptyEl) {
      const clearBtn = emptyEl.querySelector('#btn-settings-search-clear');
      if (clearBtn && !clearBtn.dataset.wired) {
        clearBtn.dataset.wired = '1';
        clearBtn.addEventListener('click', function () {
          cancelPendingSearch(root);
          const searchEl = doc.getElementById('cfg-settings-search');
          if (searchEl) {
            searchEl.value = '';
          }
          applySearchFilter(root, doc, '');
          if (searchEl && typeof searchEl.focus === 'function') {
            searchEl.focus();
          }
        });
      }
    }
    return emptyEl;
  }

  function filterNestedDetails(detailsEl, terms, forceShowAll) {
    const summary = detailsEl.querySelector('summary');
    const summaryMatches = !!(summary && matchesTerms(summary.textContent, terms));
    const showAll = !!(forceShowAll || summaryMatches);
    const formGroups = detailsEl.querySelectorAll('.form-group');
    let hits = 0;

    if (formGroups.length > 0) {
      formGroups.forEach(function (fg) {
        if (fg.classList.contains('hidden')) return;
        if (showAll || matchesTerms(textOfGroup(fg), terms)) {
          fg.classList.add('settings-search-hit');
          hits++;
        } else {
          fg.classList.add('settings-search-miss');
        }
      });
    } else if (showAll || matchesTerms(textOfGroup(detailsEl), terms)) {
      hits = 1;
    }

    if (hits > 0 || showAll) {
      detailsEl.open = true;
      return Math.max(1, hits);
    }
    detailsEl.classList.add('settings-search-miss');
    return 0;
  }

  function filterAiTierCard(card, doc, terms, headerMatches, priorTier, tierSwitchOut) {
    const tierTabsEl = card.querySelector('#ai-tier-tabs');
    if (!tierTabsEl) return null;

    const cardTitle = card.querySelector('.ai-frame-title');
    const cardTitleMatches = !!(headerMatches || (cardTitle && matchesTerms(cardTitle.textContent, terms)));
    const tiers = ['standard', 'fast', 'thinking'];
    let totalTierHits = 0;
    let firstMatchingTier = null;

    tiers.forEach(function (tier) {
      const panel = doc.getElementById('text-tier-panel-' + tier) || card.querySelector('#text-tier-panel-' + tier);
      const tabBtn = tierTabsEl.querySelector('.ai-tier-tab[data-tier="' + tier + '"]');
      if (!panel) return;

      const roleHint = panel.querySelector('.ai-tier-role-hint');
      const roleHintMatches = !!(roleHint && matchesTerms(roleHint.textContent, terms));
      const tabMatches = !!(tabBtn && matchesTerms(tabBtn.textContent, terms));

      let tierHits = 0;
      const directFormGroups = [];
      let overrideBox = null;

      Array.prototype.slice.call(panel.children).forEach(function (child) {
        if (child.classList.contains('form-group') && !child.classList.contains('hidden')) {
          directFormGroups.push(child);
        } else if (child.tagName === 'DETAILS') {
          overrideBox = child;
        }
      });

      directFormGroups.forEach(function (fg) {
        if (cardTitleMatches || matchesTerms(textOfGroup(fg), terms)) {
          fg.classList.add('settings-search-hit');
          tierHits++;
        } else {
          fg.classList.add('settings-search-miss');
        }
      });

      if (overrideBox) {
        tierHits += filterNestedDetails(overrideBox, terms, cardTitleMatches);
      }

      if (tierHits === 0 && (roleHintMatches || tabMatches)) {
        directFormGroups.forEach(function (fg) { fg.classList.remove('settings-search-miss'); });
        tierHits = 1;
      }

      if (tabBtn) {
        if (tierHits > 0) {
          tabBtn.setAttribute('data-match-count', String(tierHits));
          const tpl = tLabel(doc, 'settingsSearchTierMatches', '{count} matches');
          tabBtn.setAttribute('title', tpl.replace('{count}', String(tierHits)));
        } else {
          tabBtn.removeAttribute('data-match-count');
          tabBtn.removeAttribute('title');
        }
      }

      if (tierHits > 0) {
        totalTierHits += tierHits;
        if (!firstMatchingTier) firstMatchingTier = tier;
      }
    });

    if (firstMatchingTier) {
      syncTierSelection(doc, firstMatchingTier);
      if (tierSwitchOut) tierSwitchOut.tier = firstMatchingTier;
    } else if (priorTier) {
      syncTierSelection(doc, priorTier);
    }

    if (totalTierHits > 0 || cardTitleMatches) {
      return Math.max(1, totalTierHits);
    }
    card.classList.add('settings-search-miss');
    return 0;
  }

  function filterSpeechEngineBlock(block, terms, headerMatches, state) {
    const panel = block.querySelector('#speech-whisper-panel') || block;
    let hits = 0;
    const directFormGroups = [];

    Array.prototype.slice.call(panel.children).forEach(function (child) {
      if (child.tagName === 'DETAILS') {
        hits += filterNestedDetails(child, terms, headerMatches);
      } else if (child.classList.contains('form-group') && !child.classList.contains('hidden')) {
        directFormGroups.push(child);
        if (headerMatches || matchesTerms(textOfGroup(child), terms)) {
          child.classList.add('settings-search-hit');
          hits++;
        } else {
          child.classList.add('settings-search-miss');
        }
      }
    });

    if (hits === 0 && !headerMatches) {
      const hint = block.querySelector('small[data-i18n="speechEngineHint"]');
      if (hint && matchesTerms(hint.textContent, terms)) {
        directFormGroups.forEach(function (fg) { fg.classList.remove('settings-search-miss'); });
        hits = 1;
      }
    }

    if (hits > 0 || headerMatches) {
      if (block.classList.contains('hidden')) {
        if (!state.priorHiddenEls.has(block)) {
          state.priorHiddenEls.set(block, true);
        }
        block.classList.remove('hidden');
      }
      return Math.max(1, hits);
    }
    block.classList.add('settings-search-miss');
    return 0;
  }

  function filterLayoutBody(layoutBody, terms, headerMatches) {
    const rows = layoutBody.querySelectorAll('.layout-row');
    if (rows.length === 0) {
      if (headerMatches || matchesTerms(textOfGroup(layoutBody), terms)) {
        layoutBody.classList.add('settings-search-hit');
        return 1;
      }
      layoutBody.classList.add('settings-search-miss');
      return 0;
    }

    let hits = 0;
    rows.forEach(function (row) {
      if (headerMatches || matchesTerms(textOfGroup(row), terms)) {
        row.classList.add('settings-search-hit');
        hits++;
      } else {
        row.classList.add('settings-search-miss');
      }
    });

    if (!headerMatches) {
      layoutBody.querySelectorAll('.layout-group').forEach(function (lg) {
        if (!lg.querySelector('.layout-row.settings-search-hit')) {
          lg.classList.add('settings-search-miss');
        }
      });
      [
        ['cfg-layout-toolbar', 'cfg-layout-toolbar-title'],
        ['cfg-layout-context', 'cfg-layout-context-title']
      ].forEach(function (pair) {
        const listEl = layoutBody.querySelector('#' + pair[0]);
        const titleEl = layoutBody.querySelector('#' + pair[1]);
        if (listEl && !listEl.querySelector('.layout-row.settings-search-hit')) {
          listEl.classList.add('settings-search-miss');
          if (titleEl) titleEl.classList.add('settings-search-miss');
        }
      });
    }

    if (hits > 0 || headerMatches) {
      return Math.max(1, hits);
    }
    layoutBody.classList.add('settings-search-miss');
    return 0;
  }

  function applySearchFilter(root, doc, rawQuery) {
    const trimmed = String(rawQuery || '').trim();
    const query = trimmed.toLowerCase();
    const terms = query ? query.split(/\s+/).filter(Boolean) : [];
    const panes = root.querySelectorAll('.settings-pane');
    const tabCounts = {};
    const state = getSearchState(root);
    const modalBody = root.querySelector('.modal-body');
    let firstMatchingTabId = null;

    root.querySelectorAll('.settings-search-miss').forEach(function (el) { el.classList.remove('settings-search-miss'); });
    root.querySelectorAll('.settings-search-hit').forEach(function (el) { el.classList.remove('settings-search-hit'); });

    if (terms.length === 0) {
      cancelPendingAnnouncement(state);
      root.querySelectorAll('.settings-tab-btn').forEach(function (btn) {
        btn.removeAttribute('data-match-count');
      });
      clearTierBadges(root);

      const emptyEl = doc.getElementById('settings-search-empty');
      if (emptyEl) emptyEl.classList.add('hidden');
      if (modalBody) modalBody.classList.remove('is-search-empty');

      const wasActive = state.active;
      if (wasActive) {
        if (state.priorTier) {
          syncTierSelection(doc, state.priorTier);
        }
        state.priorDetailsOpen.forEach(function (wasOpen, dEl) {
          dEl.open = !!wasOpen;
        });
        state.priorHiddenEls.forEach(function (wasHidden, hEl) {
          if (wasHidden) hEl.classList.add('hidden');
        });
        if (searchHooks && typeof searchHooks.syncShortcutsFilter === 'function') {
          searchHooks.syncShortcutsFilter('');
        } else {
          const scFilter = doc.getElementById('cfg-shortcuts-filter');
          if (scFilter) scFilter.value = '';
        }
        state.active = false;
        state.priorTier = null;
        state.priorDetailsOpen.clear();
        state.priorHiddenEls.clear();
        state.priorShortcutsFilter = '';
      }

      const toggle = doc.getElementById('cfg-show-advanced');
      applyShowAdvanced(root, !!(toggle && toggle.checked));
      refreshOverrideBoxes(root, doc, !wasActive);
      return;
    }

    let prevTabId = null;
    root.querySelectorAll('.settings-tab-btn').forEach(function (btn) {
      if (btn.classList.contains('active')) prevTabId = btn.id;
    });
    const tierSelectBefore = doc.getElementById('cfg-text-tier-select');
    const prevTier = tierSelectBefore ? (tierSelectBefore.value || 'standard') : null;
    const baseTabId = state.announceTimer != null ? state.pendingBaseTabId : prevTabId;
    const baseTier = state.announceTimer != null ? state.pendingBaseTier : prevTier;
    if (state.announceTimer == null) {
      state.pendingBaseTabId = prevTabId;
      state.pendingBaseTier = prevTier;
    }

    if (!state.active) {
      state.active = true;
      state.priorTier = prevTier;
      state.priorDetailsOpen.clear();
      state.priorHiddenEls.clear();
      root.querySelectorAll('details').forEach(function (dEl) {
        if (!dEl.classList.contains('settings-section')) {
          state.priorDetailsOpen.set(dEl, !!dEl.open);
        }
      });
      const scFilter = doc.getElementById('cfg-shortcuts-filter');
      state.priorShortcutsFilter = scFilter ? String(scFilter.value || '') : '';
    } else {
      state.priorDetailsOpen.forEach(function (wasOpen, dEl) {
        dEl.open = !!wasOpen;
      });
      state.priorHiddenEls.forEach(function (wasHidden, hEl) {
        if (wasHidden) hEl.classList.add('hidden');
      });
    }

    if (searchHooks && typeof searchHooks.prepareSearch === 'function') {
      searchHooks.prepareSearch();
    }

    clearTierBadges(root);
    const tierSwitchOut = { tier: null };

    panes.forEach(function (pane) {
      const paneId = pane.id; // e.g. pane-model
      const tabId = paneId.replace(/^pane-/, 'tab-btn-');
      let paneHits = 0;

      if (paneId === 'pane-shortcuts') {
        let hookCount;
        if (searchHooks && typeof searchHooks.syncShortcutsFilter === 'function') {
          hookCount = searchHooks.syncShortcutsFilter(trimmed);
        } else {
          const scFilter = doc.getElementById('cfg-shortcuts-filter');
          if (scFilter) scFilter.value = trimmed;
        }
        if (typeof hookCount === 'number' && !isNaN(hookCount)) {
          paneHits = hookCount;
        } else {
          const tbody = pane.querySelector('#shortcuts-list-body');
          if (tbody) {
            const actionRows = tbody.querySelectorAll('tr.shortcut-action-row');
            if (actionRows.length > 0) {
              paneHits = actionRows.length;
            } else if (tbody.querySelector('tr.shortcut-empty-row')) {
              paneHits = 0;
            } else {
              const rows = tbody.querySelectorAll('tr');
              if (rows.length > 0) {
                rows.forEach(function (tr) {
                  if (tr.classList.contains('shortcut-category-row') || tr.classList.contains('shortcut-empty-row')) return;
                  if (matchesTerms(textOfGroup(tr), terms)) {
                    tr.classList.add('settings-search-hit');
                    paneHits++;
                  } else {
                    tr.classList.add('settings-search-miss');
                  }
                });
              } else {
                const scText = pane.textContent || '';
                if (matchesTerms(scText, terms)) paneHits = 1;
              }
            }
          } else {
            const scText = pane.textContent || '';
            if (matchesTerms(scText, terms)) paneHits = 1;
          }
        }
        tabCounts[tabId] = paneHits;
        if (paneHits > 0 && !firstMatchingTabId) firstMatchingTabId = tabId;
        return;
      }

      pane.querySelectorAll('details.settings-section').forEach(function (sec) {
        if (sec.classList.contains('hidden')) return;
        const heading = sec.querySelector('.settings-section-header h3, .settings-section-header h4');
        const headerMatches = !!(heading && matchesTerms(heading.textContent, terms));
        const groups = sec.querySelectorAll('.settings-section-body > .form-group, .settings-section-body > .form-row, .settings-section-body > .agent-config-card, .settings-section-body > .voice-profile, .settings-section-body > details.ai-override-box, .settings-section-body > .ai-frame-card, .settings-section-body > .local-ai-card, .settings-section-body > #speech-engine-block, .settings-section-body > .settings-layout-body');
        let secHits = 0;

        groups.forEach(function (grp) {
          if (grp.classList.contains('ai-frame-card') && grp.querySelector('#ai-tier-tabs')) {
            const tierHits = filterAiTierCard(grp, doc, terms, headerMatches, state.priorTier, tierSwitchOut);
            if (tierHits !== null) {
              secHits += tierHits;
              return;
            }
          }
          if (grp.id === 'speech-engine-block') {
            secHits += filterSpeechEngineBlock(grp, terms, headerMatches, state);
            return;
          }
          if (grp.classList.contains('settings-layout-body')) {
            secHits += filterLayoutBody(grp, terms, headerMatches);
            return;
          }
          if (grp.tagName === 'DETAILS') {
            secHits += filterNestedDetails(grp, terms, headerMatches);
            return;
          }
          if (headerMatches || matchesTerms(textOfGroup(grp), terms)) {
            grp.classList.add('settings-search-hit');
            secHits++;
            grp.querySelectorAll('details').forEach(function (nested) {
              if (headerMatches || matchesTerms(textOfGroup(nested), terms)) {
                nested.open = true;
              }
            });
          } else {
            grp.classList.add('settings-search-miss');
          }
        });

        if (secHits > 0 || headerMatches) {
          sec.open = true;
          paneHits += Math.max(1, secHits);
        } else {
          sec.classList.add('settings-search-miss');
        }
      });

      tabCounts[tabId] = paneHits;
      if (paneHits > 0 && !firstMatchingTabId) firstMatchingTabId = tabId;
    });

    let activeTabId = null;
    let totalMatches = 0;
    root.querySelectorAll('.settings-tab-btn').forEach(function (btn) {
      const cnt = tabCounts[btn.id] || 0;
      totalMatches += cnt;
      if (cnt > 0) {
        btn.setAttribute('data-match-count', String(cnt));
      } else {
        btn.removeAttribute('data-match-count');
      }
      if (btn.classList.contains('active')) activeTabId = btn.id;
    });

    const emptyEl = ensureEmptyState(root, doc);
    if (totalMatches === 0) {
      cancelPendingAnnouncement(state);
      if (modalBody) modalBody.classList.add('is-search-empty');
      if (emptyEl) {
        emptyEl.classList.remove('hidden');
        const msgEl = emptyEl.querySelector('#settings-search-empty-msg');
        if (msgEl) {
          const tpl = tLabel(doc, 'settingsSearchNoMatches', 'No settings match "{query}"');
          msgEl.textContent = tpl.replace('{query}', trimmed);
        }
        const hintEl = emptyEl.querySelector('.settings-search-empty-hint');
        if (hintEl) {
          hintEl.textContent = tLabel(doc, 'settingsSearchNoMatchesHint', 'Try a different keyword, or clear the search to browse all tabs.');
        }
        const clearBtn = emptyEl.querySelector('#btn-settings-search-clear');
        if (clearBtn) {
          clearBtn.textContent = tLabel(doc, 'settingsSearchClear', 'Clear search');
        }
      }
      return;
    }

    if (modalBody) modalBody.classList.remove('is-search-empty');
    if (emptyEl) emptyEl.classList.add('hidden');

    let finalTabId = activeTabId;
    if (activeTabId && (tabCounts[activeTabId] || 0) === 0 && firstMatchingTabId) {
      const nextBtn = doc.getElementById(firstMatchingTabId);
      if (nextBtn) {
        nextBtn.click();
        finalTabId = firstMatchingTabId;
      }
    }

    let switchedTabName = '';
    if (finalTabId && baseTabId && finalTabId !== baseTabId) {
      const finalTabBtn = doc.getElementById(finalTabId);
      if (finalTabBtn) {
        switchedTabName = String(finalTabBtn.textContent || '').trim();
      }
    }

    let switchedTierName = '';
    const tierSelectAfter = doc.getElementById('cfg-text-tier-select');
    const finalTier = tierSelectAfter ? (tierSelectAfter.value || 'standard') : tierSwitchOut.tier;
    if (tierSwitchOut.tier && finalTier && baseTier && finalTier !== baseTier) {
      switchedTierName = getTierDisplayName(root, doc, finalTier);
    }

    const announcement = formatSearchAnnouncement(totalMatches, switchedTabName, switchedTierName, doc);
    scheduleSearchAnnouncement(root, doc, state, announcement);
  }

  function reapplySearch(doc) {
    doc = doc || global.document;
    if (!doc) return;
    const firstPane = doc.getElementById('pane-general');
    const root = firstPane && firstPane.closest('.modal-card');
    if (!root) return;
    cancelPendingSearch(root);
    clearGroupTextCache();
    const searchEl = doc.getElementById('cfg-settings-search');
    if (!searchEl || !String(searchEl.value || '').trim()) return;
    applySearchFilter(root, doc, searchEl.value);
  }

  function refreshBadges(doc) {
    doc = doc || global.document;
    if (!doc) return;
    const firstPane = doc.getElementById('pane-general');
    const root = firstPane && firstPane.closest('.modal-card');
    if (!root) return;
    refreshSectionBadges(root, doc);
  }

  function clearSearchIfActive(doc) {
    doc = doc || global.document;
    if (!doc) return false;
    const searchEl = doc.getElementById('cfg-settings-search');
    if (!searchEl || !String(searchEl.value || '').length) return false;
    const firstPane = doc.getElementById('pane-general');
    const root = firstPane && firstPane.closest('.modal-card');
    if (root) {
      cancelPendingSearch(root);
      cancelPendingAnnouncement(getSearchState(root));
    }
    searchEl.value = '';
    if (root) {
      applySearchFilter(root, doc, '');
    }
    return true;
  }

  function refresh(doc) {
    doc = doc || global.document;
    if (!doc) return;
    const firstPane = doc.getElementById('pane-general');
    const root = firstPane && firstPane.closest('.modal-card');
    if (!root) return;
    if (root.getAttribute('data-compact') !== '1') {
      init(doc);
    }
    cancelPendingSearch(root);
    clearGroupTextCache();
    const searchEl = doc.getElementById('cfg-settings-search');
    cancelPendingAnnouncement(getSearchState(root));
    if (searchEl && searchEl.value) {
      searchEl.value = '';
      applySearchFilter(root, doc, '');
    } else {
      refreshOverrideBoxes(root, doc, true);
    }
    refreshSectionBadges(root, doc);
  }

  function init(doc) {
    doc = doc || global.document;
    if (!doc) return;
    const firstPane = doc.getElementById('pane-general');
    const root = firstPane && firstPane.closest('.modal-card');
    if (!root || root.getAttribute('data-compact') === '1') return;
    root.setAttribute('data-compact', '1');
    root.querySelectorAll('.settings-pane').forEach(function (pane) {
      wrapSections(pane, doc);
      collapseHints(pane, doc);
    });
    const toggle = doc.getElementById('cfg-show-advanced');
    if (toggle) {
      toggle.checked = readShowAdvanced();
      applyShowAdvanced(root, toggle.checked);
      toggle.addEventListener('change', function () {
        saveShowAdvanced(toggle.checked);
        applyShowAdvanced(root, toggle.checked);
      });
    }

    const searchEl = doc.getElementById('cfg-settings-search');
    if (searchEl && !searchEl.dataset.wired) {
      searchEl.dataset.wired = '1';
      searchEl.addEventListener('input', function () {
        scheduleSearchFilter(root, doc, searchEl);
      });
      searchEl.addEventListener('keydown', function (e) {
        if (!e || e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
        if (!String(searchEl.value || '').length) return;
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        cancelPendingSearch(root);
        cancelPendingAnnouncement(getSearchState(root));
        searchEl.value = '';
        applySearchFilter(root, doc, '');
      });
    }
    ensureEmptyState(root, doc);

    root.addEventListener('change', function (e) {
      if (!e || !e.target || e.target.id !== 'cfg-settings-search') {
        clearGroupTextCache();
      }
      refreshSectionBadges(root, doc);
      refreshOverrideBoxes(root, doc, false);
    });
    root.addEventListener('input', function (e) {
      if (e.target && e.target.id !== 'cfg-settings-search') {
        clearGroupTextCache();
        refreshSectionBadges(root, doc);
        refreshOverrideBoxes(root, doc, false);
      }
    });

    refreshOverrideBoxes(root, doc, true);
    refreshSectionBadges(root, doc);
  }

  const api = {
    planSections: planSections,
    isHelpHint: isHelpHint,
    matchesTerms: matchesTerms,
    isOverrideCustomized: isOverrideCustomized,
    formatSearchAnnouncement: formatSearchAnnouncement,
    setSearchHooks: setSearchHooks,
    reapplySearch: reapplySearch,
    clearSearchIfActive: clearSearchIfActive,
    init: init,
    refresh: refresh,
    refreshBadges: refreshBadges
  };
  global.SettingsCompact = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (typeof document !== 'undefined') {
    init(document);
  }
})(typeof window !== 'undefined' ? window : globalThis);
