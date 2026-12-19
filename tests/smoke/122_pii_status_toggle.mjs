// Consolidated status bar AI PII masking toggle (#stat-ai + #status-ai-pop #stat-ai-pii) & settings modal synchronization.
import { assert, click, waitHidden, waitShown } from './lib.mjs';

export default {
  title: 'status bar AI PII toggle & settings sync',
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
    t.step('#stat-pii is absent and #stat-ai starts with cloud PII masking ON');
    const statPiiExists = await s.ev("Boolean(document.getElementById('stat-pii'))");
    assert.equal(statPiiExists, false, 'standalone #stat-pii button must not exist');
    const pii0 = await s.ev("document.getElementById('stat-ai').getAttribute('data-pii')");
    const aria0 = await s.ev("document.getElementById('stat-ai').getAttribute('aria-label') || ''");
    const title0 = await s.ev("document.getElementById('stat-ai').title || ''");
    assert.equal(pii0, 'on');
    assert.ok(aria0.includes('ON'), `expected ON in #stat-ai aria-label, got: ${aria0}`);
    assert.ok(title0.includes('ON'), `expected ON in #stat-ai title, got: ${title0}`);

    t.step('opening #status-ai-pop and toggling #stat-ai-pii turns PII masking OFF');
    await click(s, 'stat-ai');
    await waitShown(s, 'status-ai-pop');
    const checked0 = await s.ev("document.getElementById('stat-ai-pii').getAttribute('aria-checked')");
    assert.equal(checked0, 'true');

    await click(s, 'stat-ai-pii');
    await s.waitFor("document.getElementById('stat-ai-pii').getAttribute('aria-checked') === 'false'");
    await s.waitFor("document.getElementById('stat-ai').getAttribute('data-pii') === 'off'");
    const aria1 = await s.ev("document.getElementById('stat-ai').getAttribute('aria-label') || ''");
    const title1 = await s.ev("document.getElementById('stat-ai').title || ''");
    assert.ok(aria1.includes('OFF'), `expected OFF in #stat-ai aria-label, got: ${aria1}`);
    assert.ok(title1.includes('OFF'), `expected OFF in #stat-ai title, got: ${title1}`);
    const storedOff = await s.ev("JSON.parse(localStorage.getItem('syki_pii_mask_settings_v1')).enabled");
    assert.equal(storedOff, false);

    await s.key('Escape');
    await waitHidden(s, 'status-ai-pop');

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

    await s.waitFor("document.getElementById('stat-ai').getAttribute('data-pii') === 'on'");
    const aria2 = await s.ev("document.getElementById('stat-ai').getAttribute('aria-label') || ''");
    assert.ok(aria2.includes('ON'), `expected ON in #stat-ai aria-label after save, got: ${aria2}`);
    const storedOn = await s.ev("JSON.parse(localStorage.getItem('syki_pii_mask_settings_v1')).enabled");
    assert.equal(storedOn, true);

    await click(s, 'stat-ai');
    await waitShown(s, 'status-ai-pop');
    const checked2 = await s.ev("document.getElementById('stat-ai-pii').getAttribute('aria-checked')");
    assert.equal(checked2, 'true');
  },
};
