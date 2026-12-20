// Unit tests for contextual status bar controls:
// 1. StatusAI popover cloud PII masking switch & #stat-ai data-pii state (omitted for local, shown and toggleable for cloud)
// 2. Guarded #stat-encoding popover contract & setEncoding() no-op on same encoding
// 3. Contextual #stat-high-contrast and consolidated #stat-ai PII contracts
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const StatusAI = require('./status_ai.js');

const { createMockClassList: makeClassList } = require('../../tests/helpers/mock_dom.js');

function makeFakeDom() {
  const byId = new Map();
  const docHandlers = {};
  const doc = {
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeEl(tag),
    addEventListener: (t, fn) => { (docHandlers[t] = docHandlers[t] || []).push(fn); },
    removeEventListener: (t, fn) => {
      if (!docHandlers[t]) return;
      docHandlers[t] = docHandlers[t].filter((f) => f !== fn);
    },
    fire: (t, ev) => (docHandlers[t] || []).forEach((fn) => fn(ev))
  };

  function makeEl(tag, id = '') {
    const attrs = {};
    const handlers = {};
    let _id = id;
    const el = {
      tagName: tag.toUpperCase(),
      children: [],
      parentNode: null,
      style: {},
      title: '',
      type: '',
      disabled: false,
      textContent: '',
      classList: makeClassList(),
      get id() { return _id; },
      set id(v) {
        if (_id) byId.delete(_id);
        _id = v;
        if (v) byId.set(v, el);
      },
      set className(v) {
        el.classList = makeClassList(String(v || '').split(/\s+/).filter(Boolean));
      },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      hasAttribute: (k) => (k in attrs),
      setAttribute: (k, v) => { attrs[k] = String(v); },
      removeAttribute: (k) => { delete attrs[k]; },
      appendChild: (c) => {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = el;
        el.children.push(c);
        return c;
      },
      insertBefore: (c, ref) => {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, c);
        else el.children.push(c);
        return c;
      },
      removeChild: (c) => {
        const idx = el.children.indexOf(c);
        if (idx >= 0) el.children.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      contains: (node) => {
        if (node === el) return true;
        return el.children.some((c) => c.contains(node));
      },
      querySelectorAll: (sel) => {
        const out = [];
        const walk = (n) => {
          for (const c of n.children) {
            if (sel === 'button' && c.tagName === 'BUTTON') out.push(c);
            else if (sel === '[role=switch]' && c.getAttribute('role') === 'switch') out.push(c);
            else if (sel === '.status-ai-esc' && c.classList.contains('status-ai-esc')) out.push(c);
            else if (sel && sel.includes('button:not([disabled])') && c.tagName === 'BUTTON' && !c.disabled) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      addEventListener: (t, fn) => { (handlers[t] = handlers[t] || []).push(fn); },
      removeEventListener: (t, fn) => {
        if (!handlers[t]) return;
        handlers[t] = handlers[t].filter((f) => f !== fn);
      },
      fire: (t, ev) => (handlers[t] || []).forEach((fn) => fn(ev)),
      click: () => (handlers.click || []).forEach((fn) => fn({ target: el })),
      focus: () => { doc.activeElement = el; },
      getBoundingClientRect: () => {
        let cur = el;
        while (cur) {
          if (cur.classList && cur.classList.contains('hidden')) {
            return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
          }
          cur = cur.parentNode;
        }
        return { left: 1000, right: 1100, top: 760, bottom: 786, width: 100, height: 26 };
      }
    };
    if (id) byId.set(id, el);
    return el;
  }

  doc.body = makeEl('body');
  doc.documentElement = doc.body;
  const trigger = makeEl('button', 'stat-ai');
  doc.body.appendChild(trigger);
  const win = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  return { doc, win, trigger };
}

(async () => {
  // 1. StatusAI popover: local AI shows 2 switches (no PII switch, no data-pii); cloud AI shows 3 switches and surfaces data-pii/aria-label/title on #stat-ai.
  {
    const { doc, win, trigger } = makeFakeDom();
    let cfg = {
      text: { baseUrl: 'http://localhost:11434', model: 'gemma4:latest', apiKey: '' },
      autocomplete: { enabled: true },
      voice: { refine: { enabled: true } }
    };
    let piiOn = true;
    let piiToggleCalls = 0;

    const ctrl = StatusAI.create({
      doc,
      win,
      t: (k) => k,
      getConfig: () => cfg,
      isConfigured: () => true,
      isPiiActive: () => piiOn,
      actions: {
        prediction: () => { cfg.autocomplete.enabled = !cfg.autocomplete.enabled; },
        voice: () => { cfg.voice.refine.enabled = !cfg.voice.refine.enabled; },
        pii: async () => { piiToggleCalls++; piiOn = !piiOn; }
      }
    });

    ctrl.refresh();
    assert.strictEqual(trigger.getAttribute('data-pii'), null, 'local AI must omit data-pii on #stat-ai');
    assert.strictEqual(trigger.getAttribute('aria-label'), null, 'local AI must omit cloud PII aria-label on #stat-ai');
    ctrl.open();
    const pop = doc.getElementById('status-ai-pop');
    assert.ok(pop && !pop.classList.contains('hidden'), 'popover opens for local AI');
    assert.strictEqual(pop.querySelectorAll('.status-ai-esc').length, 0, 'popover must not render a static .status-ai-esc hint');
    assert.strictEqual(pop.querySelectorAll('[role=switch]').length, 2, 'local AI must show only 2 switches (no cloud PII switch)');
    assert.strictEqual(doc.getElementById('stat-ai-pii').parentNode, null, 'PII switch is detached for local AI');

    // Switch to cloud AI endpoint
    cfg.text = { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'sk-test' };
    ctrl.refresh();
    assert.strictEqual(trigger.getAttribute('data-pii'), 'on', 'cloud AI with masking ON sets data-pii="on"');
    assert.strictEqual(trigger.title, 'statAiTitleCloudPiiOn', 'cloud AI with masking ON uses ON tooltip');
    assert.strictEqual(trigger.getAttribute('aria-label'), 'statAiAriaCloudPiiOn', 'cloud AI with masking ON uses ON aria-label');
    const switches = pop.querySelectorAll('[role=switch]');
    assert.strictEqual(switches.length, 3, 'cloud AI must show 3 switches including PII masking');
    const piiBtn = doc.getElementById('stat-ai-pii');
    assert.strictEqual(piiBtn.getAttribute('aria-checked'), 'true', 'PII switch starts ON');

    // Click async PII toggle
    piiBtn.click();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(piiToggleCalls, 1, 'clicking PII switch invokes actions.pii');
    assert.strictEqual(piiBtn.getAttribute('aria-checked'), 'false', 'PII switch updates to OFF after async toggle');
    assert.strictEqual(trigger.getAttribute('data-pii'), 'off', '#stat-ai updates to data-pii="off" after async toggle');
    assert.strictEqual(trigger.title, 'statAiTitleCloudPiiOff', '#stat-ai updates tooltip to OFF after async toggle');
    assert.strictEqual(trigger.getAttribute('aria-label'), 'statAiAriaCloudPiiOff', '#stat-ai updates aria-label to OFF after async toggle');

    // Switch back to local AI: PII switch detaches cleanly and #stat-ai clears data-pii
    cfg.text = { baseUrl: 'http://localhost:11434', model: 'gemma4:latest', apiKey: '' };
    ctrl.refresh();
    assert.strictEqual(pop.querySelectorAll('[role=switch]').length, 2, 'switching back to local removes PII switch');
    assert.strictEqual(trigger.getAttribute('data-pii'), null, 'switching back to local clears data-pii on #stat-ai');
    assert.strictEqual(trigger.getAttribute('aria-label'), null, 'switching back to local clears cloud aria-label on #stat-ai');
    ctrl.close({ focus: true });
    console.log('PASS: StatusAI popover shows PII masking switch only for cloud endpoints and handles async toggles');
  }

  // 1b. StatusAI active download state: renders percentage progress and routes clicks to openDownloadProgress
  {
    const { doc, win, trigger } = makeFakeDom();
    let download = { kind: 'lite', pct: 42 };
    let configured = false;
    const progressClicks = [];
    const settingsClicks = [];

    const ctrl = StatusAI.create({
      doc,
      win,
      t: (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k),
      getConfig: () => ({ text: { baseUrl: '', model: '', apiKey: '' } }),
      isConfigured: () => configured,
      getDownload: () => download,
      actions: {
        openSettings: () => { settingsClicks.push(true); },
        openDownloadProgress: (kind) => { progressClicks.push(kind); }
      }
    });

    ctrl.refresh();
    assert.strictEqual(trigger.textContent, 'statAiInstalling:{"pct":42}', 'StatusAI renders localized download percentage');
    assert.strictEqual(trigger.classList.contains('status-ai-downloading'), true, 'downloading class applied');
    assert.strictEqual(trigger.classList.contains('status-ai-unset'), false, 'unset class cleared during download');
    assert.strictEqual(trigger.getAttribute('data-pii'), null, 'data-pii cleared during download');
    assert.strictEqual(trigger.getAttribute('aria-haspopup'), null, 'aria-haspopup removed during download');

    // Clicking trigger during active download reopens Ask Bar progress instead of Settings or popover
    trigger.click();
    assert.deepStrictEqual(progressClicks, ['lite'], 'click routes to openDownloadProgress with download kind');
    assert.strictEqual(settingsClicks.length, 0, 'click does not open Settings while downloading');
    assert.strictEqual(ctrl.isOpen(), false, 'popover does not open while downloading');

    // Progress update refreshes label
    download = { kind: 'lite', pct: 78 };
    ctrl.refresh();
    assert.strictEqual(trigger.textContent, 'statAiInstalling:{"pct":78}', 'StatusAI updates percentage on refresh');

    // Download completes: returns to normal configured/unset state
    download = null;
    ctrl.refresh();
    assert.strictEqual(trigger.classList.contains('status-ai-downloading'), false, 'downloading class removed when done');
    assert.strictEqual(trigger.classList.contains('status-ai-unset'), true, 'returns to unset when still unconfigured');
    assert.strictEqual(trigger.textContent, 'statAiNotSet');

    configured = true;
    ctrl.refresh();
    assert.strictEqual(trigger.classList.contains('status-ai-unset'), false);
    assert.strictEqual(trigger.getAttribute('aria-haspopup'), 'dialog');
    console.log('PASS: StatusAI tracks active download percentage and routes clicks to Ask Bar progress');
  }

  // 2. HTML & app.js contracts for #stat-high-contrast, consolidated #stat-ai PII, and guarded #stat-encoding popover
  {
    const frontendDir = path.resolve(__dirname, '..');
    const indexHtml = fs.readFileSync(path.join(frontendDir, 'index.html'), 'utf8');
    const encodingPopoverHtml = fs.readFileSync(path.join(frontendDir, 'partials', 'encoding-popover.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(frontendDir, 'js', 'app.js'), 'utf8');

    // #stat-high-contrast starts hidden in markup; standalone #stat-pii is removed in favor of #stat-ai
    assert.match(indexHtml, /id="stat-high-contrast"[^>]*class="[^"]*\bhidden\b/, '#stat-high-contrast must start hidden in index.html');
    assert.ok(!/id="stat-pii"/.test(indexHtml), 'standalone #stat-pii must be removed from index.html');

    // #stat-encoding has dialog popover ARIA attributes and #encoding-popover exists with all five options
    assert.match(indexHtml, /id="stat-encoding"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"[^>]*aria-controls="encoding-popover"/, '#stat-encoding must expose popover ARIA attributes');
    assert.match(encodingPopoverHtml, /id="encoding-popover"[^>]*role="dialog"/, '#encoding-popover dialog must exist in partials/encoding-popover.html');
    assert.match(encodingPopoverHtml, /id="encoding-opt-utf8"[^>]*data-encoding="UTF-8"/, '#encoding-opt-utf8 must exist');
    assert.match(encodingPopoverHtml, /id="encoding-opt-sjis"[^>]*data-encoding="Shift_JIS"/, '#encoding-opt-sjis must exist');
    assert.match(encodingPopoverHtml, /id="encoding-opt-eucjp"[^>]*data-encoding="EUC-JP"/, '#encoding-opt-eucjp must exist');
    assert.match(encodingPopoverHtml, /id="encoding-opt-utf16le"[^>]*data-encoding="UTF-16LE"/, '#encoding-opt-utf16le must exist');
    assert.match(encodingPopoverHtml, /id="encoding-opt-utf16be"[^>]*data-encoding="UTF-16BE"/, '#encoding-opt-utf16be must exist');

    // bindDeferredPopovers queries all .encoding-popover-opt buttons dynamically and focuses active encoding
    const bindPopMatch = appJs.match(/function bindDeferredPopovers\(\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(bindPopMatch, 'bindDeferredPopovers() must exist in app.js');
    assert.match(bindPopMatch[0], /encodingPopover\.querySelectorAll\(['"]\.encoding-popover-opt['"]\)/, 'bindDeferredPopovers must query all .encoding-popover-opt buttons');
    assert.match(bindPopMatch[0], /encodingOpts\.find\(/, 'bindDeferredPopovers initialFocus must match active encoding from encodingOpts');

    // Direct one-click toggleEncoding() binding on #stat-encoding must be removed
    assert.ok(!/statEncoding\.onclick\s*=\s*\(\)\s*=>\s*toggleEncoding\(\)/.test(appJs), 'statEncoding must not bind one-click toggleEncoding()');

    // renderHighContrastStatus hides #stat-high-contrast when off
    const hcFn = appJs.match(/function renderHighContrastStatus\([\s\S]*?\n  \}/);
    assert.ok(hcFn && /statHighContrast\.classList\.toggle\('hidden',\s*!on\)/.test(hcFn[0]), 'renderHighContrastStatus must hide #stat-high-contrast when off');

    // refreshStatusAI surfaces cloud PII state via data-pii on #stat-ai using isCloudEndpoint(textCfg)
    const refreshAiFn = appJs.match(/function refreshStatusAI\(\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(refreshAiFn && /isCloudEndpoint\(textCfg\)/.test(refreshAiFn[0]) && /trigger\.setAttribute\('data-pii'/.test(refreshAiFn[0]), 'refreshStatusAI must surface cloud PII state on #stat-ai');

    // Extract and execute setEncoding() directly to verify guarded mutation semantics
    const setEncMatch = appJs.match(/function setEncoding\(nextEncoding\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(setEncMatch, 'setEncoding() must exist in app.js');
    let tab = { encoding: 'UTF-8', isDirty: false };
    let renderCalls = 0;
    let toasts = [];
    const statEncoding = { textContent: 'UTF-8' };
    const setEncoding = new Function(
      'getActiveTab', 'statEncoding', 'renderTabs', 'showMessage', 't',
      setEncMatch[0] + '\nreturn setEncoding;'
    )(
      () => tab,
      statEncoding,
      () => { renderCalls++; },
      (msg) => { toasts.push(msg); },
      (k, v) => `${k}:${v && v.enc}`
    );

    // Selecting current encoding is a complete no-op
    assert.strictEqual(setEncoding('UTF-8'), false, 'picking active UTF-8 must be a no-op');
    assert.strictEqual(tab.encoding, 'UTF-8');
    assert.strictEqual(tab.isDirty, false, 'tab.isDirty must remain false when encoding did not change');
    assert.strictEqual(renderCalls, 0);
    assert.strictEqual(toasts.length, 0);

    // Selecting unsupported encodings is a complete no-op without mutating tab
    for (const invalid of ['ISO-8859-1', 'utf-8', '', null, undefined, 123]) {
      assert.strictEqual(setEncoding(invalid), false, `unsupported encoding ${String(invalid)} must be a no-op`);
    }
    assert.strictEqual(tab.encoding, 'UTF-8');
    assert.strictEqual(tab.isDirty, false, 'tab.isDirty must remain false after unsupported encodings');
    assert.strictEqual(statEncoding.textContent, 'UTF-8');
    assert.strictEqual(renderCalls, 0);
    assert.strictEqual(toasts.length, 0);

    // Selecting each supported encoding mutates tab.encoding, updates #stat-encoding, and marks tab dirty
    const transitions = ['Shift_JIS', 'EUC-JP', 'UTF-16LE', 'UTF-16BE', 'UTF-8'];
    transitions.forEach((enc, i) => {
      tab.isDirty = false;
      assert.strictEqual(setEncoding(enc), true, `picking ${enc} must switch encoding`);
      assert.strictEqual(tab.encoding, enc);
      assert.strictEqual(tab.isDirty, true, `tab.isDirty must become true when switching to ${enc}`);
      assert.strictEqual(statEncoding.textContent, enc);
      assert.strictEqual(renderCalls, i + 1);
      assert.strictEqual(toasts.length, i + 1);
      assert.strictEqual(toasts[i], `encodingSwitched:${enc}`);
      // Picking the now-active encoding again is a no-op
      assert.strictEqual(setEncoding(enc), false, `picking active ${enc} again must be a no-op`);
      assert.strictEqual(renderCalls, i + 1);
      assert.strictEqual(toasts.length, i + 1);
    });

    console.log('PASS: contextual status bar toggles and guarded encoding selection behave as expected');
  }

  // 4. StatusAI paused prediction state: neutral styling, tooltip, popover explanation, and PII settings button
  {
    const { doc, win, trigger } = makeFakeDom();
    const cfg = {
      text: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test' },
      autocomplete: { enabled: true },
      voice: { refine: { enabled: true } }
    };
    let openPiiSettingsCalls = 0;

    const ctrl = StatusAI.create({
      doc,
      win,
      t: (k) => k,
      getConfig: () => cfg,
      isConfigured: () => true,
      isPiiActive: () => true,
      actions: {
        prediction: () => {},
        voice: () => {},
        pii: () => {},
        openPiiSettings: () => { openPiiSettingsCalls += 1; }
      }
    });

    ctrl.refresh();
    ctrl.setPredict('paused', 'Paused due to personal data');
    assert.strictEqual(trigger.textContent, 'statAiPaused');
    assert.strictEqual(trigger.title, 'statAiTitlePaused');
    assert.ok(trigger.classList.contains('status-ai-paused'), 'trigger must have neutral status-ai-paused class');
    assert.ok(!trigger.classList.contains('status-ai-error'), 'paused state must not use error styling');

    ctrl.open();
    const pop = doc.getElementById('status-ai-pop');
    const piiBtn = doc.getElementById('btn-status-ai-pii-settings');
    assert.ok(pop && !pop.classList.contains('hidden'), 'popover opens in paused state');
    assert.ok(piiBtn && !piiBtn.classList.contains('hidden'), 'PII settings action button is visible when paused');
    assert.ok(piiBtn.parentNode && !piiBtn.parentNode.classList.contains('hidden'), 'paused explanation container is visible');
    assert.strictEqual(piiBtn.parentNode.children[0].textContent, 'Paused due to personal data');

    piiBtn.click();
    assert.strictEqual(openPiiSettingsCalls, 1, 'clicking PII settings button must invoke openPiiSettings');
    assert.strictEqual(ctrl.isOpen(), false, 'clicking PII settings button closes popover');

    ctrl.setPredict('ok');
    assert.ok(!trigger.classList.contains('status-ai-paused'), 'resetting to ok removes status-ai-paused');
    assert.strictEqual(trigger.textContent, 'statAiCloud');
    assert.ok(piiBtn.classList.contains('hidden'), 'PII settings action button hides when cleared');
    assert.ok(piiBtn.parentNode.classList.contains('hidden'), 'paused explanation hides when cleared');

    console.log('PASS: StatusAI paused state renders neutral badge, popover explanation, and PII settings button');
  }

  // 5. StatusAI delegates popover keyboard navigation, Tab wrapping, Escape focus restoration, and outside click to A11y.bindPopover
  {
    const { doc, win, trigger } = makeFakeDom();
    const cfg = {
      text: { baseUrl: 'http://localhost:11434', model: 'gemma4:latest', apiKey: '' },
      autocomplete: { enabled: true },
      voice: { refine: { enabled: true } }
    };
    const ctrl = StatusAI.create({
      doc,
      win,
      t: (k) => k,
      getConfig: () => cfg,
      isConfigured: () => true,
      actions: {
        prediction: () => {},
        voice: () => {},
        openSettings: () => {}
      }
    });

    ctrl.refresh();
    ctrl.open();
    const pop = doc.getElementById('status-ai-pop');
    const predBtn = doc.getElementById('stat-autocomplete');
    const voiceBtn = doc.getElementById('stat-voice-refine');
    const settingsBtn = doc.getElementById('btn-status-ai-settings');
    assert.strictEqual(doc.activeElement, predBtn, 'opening popover focuses first visible control via A11y.bindPopover');

    function fireKey(target, props) {
      let prevented = false;
      let stopped = false;
      const ev = Object.assign({
        key: '',
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; }
      }, props);
      target.fire('keydown', ev);
      return { prevented, stopped };
    }

    // ArrowDown cycles through visible buttons and skips hidden ones
    assert.strictEqual(fireKey(pop, { key: 'ArrowDown' }).prevented, true);
    assert.strictEqual(doc.activeElement, voiceBtn);
    assert.strictEqual(fireKey(pop, { key: 'ArrowDown' }).prevented, true);
    assert.strictEqual(doc.activeElement, settingsBtn);
    assert.strictEqual(fireKey(pop, { key: 'ArrowDown' }).prevented, true);
    assert.strictEqual(doc.activeElement, predBtn, 'ArrowDown wraps from last visible button back to first');

    // ArrowUp wraps backwards to last visible button
    assert.strictEqual(fireKey(pop, { key: 'ArrowUp' }).prevented, true);
    assert.strictEqual(doc.activeElement, settingsBtn, 'ArrowUp wraps from first visible button to last');

    // Tab wraps from last visible button back to first
    assert.strictEqual(fireKey(pop, { key: 'Tab', shiftKey: false }).prevented, true);
    assert.strictEqual(doc.activeElement, predBtn, 'Tab wraps from last visible button back to first');

    // Escape closes popover and restores focus to trigger
    const esc = fireKey(pop, { key: 'Escape' });
    assert.strictEqual(esc.prevented, true);
    assert.strictEqual(esc.stopped, true);
    assert.strictEqual(ctrl.isOpen(), false);
    assert.strictEqual(trigger.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(doc.activeElement, trigger, 'Escape restores focus to #stat-ai');

    // Outside click closes popover without stealing focus
    ctrl.open();
    const outside = doc.createElement('div');
    doc.body.appendChild(outside);
    outside.focus();
    doc.fire('pointerdown', { target: outside });
    assert.strictEqual(ctrl.isOpen(), false);
    assert.strictEqual(doc.activeElement, outside, 'outside click does not steal focus back to #stat-ai');

    // Static check: status_ai.js must not duplicate bindPopover handlers locally
    const statusAiSrc = fs.readFileSync(path.join(__dirname, 'status_ai.js'), 'utf8');
    assert.ok(!/function\s+(onPopKey|onFocusOut|onDocPress|onDocKey|onResize)\s*\(/.test(statusAiSrc),
      'status_ai.js must not define local popover lifecycle handlers');
    assert.match(statusAiSrc, /bindPopover\(/, 'status_ai.js must delegate to A11y.bindPopover');

    console.log('PASS: StatusAI popover delegates keyboard, Escape, and outside-click lifecycle to A11y.bindPopover');
  }

  console.log('\nAll status bar controls tests PASSED!');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
