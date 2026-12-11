// Status bar PII masking shield toggle & settings modal synchronization.
import { assert, click, waitHidden, waitShown } from './lib.mjs';

export default {
  title: 'status bar PII shield toggle & settings sync',
  session: {
    notes: [{ title: 'pii.md', content: 'hello\n' }],
    config: {
      text: {
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-flash-lite-latest',
        apiKey: 'DEMO-KEY-NOT-REAL-0000'
      }
    }
  },

  async run(s, t) {
    t.step('shield icon starts active (ON)');
    const pressed0 = await s.ev("document.getElementById('stat-pii').getAttribute('aria-pressed')");
    const cls0 = await s.ev("document.getElementById('stat-pii').className");
    assert.equal(pressed0, 'true');
    assert.ok(!cls0.includes('status-disabled'), `expected active shield, got: ${cls0}`);

    t.step('clicking shield toggles PII masking OFF');
    await click(s, 'stat-pii');
    await s.waitFor("document.getElementById('stat-pii').getAttribute('aria-pressed') === 'false'");
    const cls1 = await s.ev("document.getElementById('stat-pii').className");
    assert.ok(cls1.includes('status-disabled'), `expected disabled shield, got: ${cls1}`);
    const storedOff = await s.ev("JSON.parse(localStorage.getItem('syki_pii_mask_settings_v1')).enabled");
    assert.equal(storedOff, false);

    t.step('settings modal reflects OFF state and saves ON state back');
    await click(s, 'btn-settings');
    await waitShown(s, 'settings-modal');
    await click(s, 'tab-btn-model');
    const chk0 = await s.ev("document.getElementById('cfg-pii-enabled').checked");
    assert.equal(chk0, false);

    // Cloud Pre-Send Sensitive Masking starts collapsed with a live OFF badge
    await s.ev(`(function () {
      var box = document.getElementById('cfg-pii-mask-box');
      var det = box && box.closest('details.settings-section');
      if (det && !det.open) det.open = true;
    })()`);
    await click(s, 'cfg-pii-enabled');
    await s.waitFor("document.getElementById('cfg-pii-enabled').checked === true");
    await click(s, 'btn-save-settings');
    await waitHidden(s, 'settings-modal');

    await s.waitFor("document.getElementById('stat-pii').getAttribute('aria-pressed') === 'true'");
    const cls2 = await s.ev("document.getElementById('stat-pii').className");
    assert.ok(!cls2.includes('status-disabled'), `expected active shield after save, got: ${cls2}`);
    const storedOn = await s.ev("JSON.parse(localStorage.getItem('syki_pii_mask_settings_v1')).enabled");
    assert.equal(storedOn, true);
  },
};
