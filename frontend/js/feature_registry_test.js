// Unit tests for SykiFeatureRegistry lifecycle bus and modular i18n merging.
const assert = require('node:assert/strict');
const platform = require('./platform.js');
const i18n = require('./i18n.js');

const reg = platform.FeatureRegistry;
assert.ok(reg, 'platform.FeatureRegistry must be exported');
reg.reset();

// 1. Lifecycle order: onInit, onLanguageChange, onPaneMount, onDestroy
const events = [];
assert.equal(
  reg.register({
    id: 'alpha',
    onInit(ctx) { events.push(`alpha:init:${ctx.ready}`); },
    onLanguageChange(ctx) { events.push(`alpha:lang:${ctx.lang}`); },
    onPaneMount(ctx) { events.push(`alpha:pane:${ctx.paneId}`); },
    onDestroy(ctx) { events.push(`alpha:destroy:${ctx.reason}`); },
  }),
  true
);

// Broken feature must not prevent subsequent features from receiving lifecycle hooks.
reg.register({
  id: 'broken',
  onInit() { throw new Error('boom'); },
  onLanguageChange() { throw new Error('boom'); },
  onPaneMount() { throw new Error('boom'); },
  onDestroy() { throw new Error('boom'); },
});

reg.emitInit({ ready: true });
reg.emitLanguageChange({ lang: 'ja' });
reg.emitPaneMount({ paneId: 'secondary' });

assert.deepEqual(events, [
  'alpha:init:true',
  'alpha:lang:ja',
  'alpha:pane:secondary',
]);

// 2. Late-registered deferred feature replays init, language, and mounted panes immediately.
const lateEvents = [];
reg.register({
  id: 'late-feature',
  onInit(ctx) { lateEvents.push(`late:init:${ctx.ready}`); },
  onLanguageChange(ctx) { lateEvents.push(`late:lang:${ctx.lang}`); },
  onPaneMount(ctx) { lateEvents.push(`late:pane:${ctx.paneId}`); },
  onDestroy(ctx) { lateEvents.push(`late:destroy:${ctx.reason || ctx.id}`); },
});
assert.deepEqual(lateEvents, [
  'late:init:true',
  'late:lang:ja',
  'late:pane:secondary',
]);
assert.deepEqual(reg.list(), ['alpha', 'broken', 'late-feature']);

// 3. Unregister invokes onDestroy for that feature only.
assert.equal(reg.unregister('late-feature'), true);
assert.equal(lateEvents[lateEvents.length - 1], 'late:destroy:late-feature');
assert.deepEqual(reg.list(), ['alpha', 'broken']);

// 4. emitDestroy tears down remaining features in reverse order.
reg.emitDestroy({ reason: 'unload' });
assert.equal(events[events.length - 1], 'alpha:destroy:unload');
reg.reset();

// 5. SykiI18n.mergeTranslations merges modular EN/JA bundles and preserves them across registerLocale.
i18n.mergeTranslations({
  en: { __featureRegistryTestKey: 'Hello EN' },
  ja: { __featureRegistryTestKey: 'こんにちは JA' },
});
assert.equal(i18n.translate('__featureRegistryTestKey', { lang: 'en' }), 'Hello EN');
assert.equal(i18n.translate('__featureRegistryTestKey', { lang: 'ja' }), 'こんにちは JA');

// Simulating lazy locale load after mergeTranslations still preserves merged keys.
i18n.registerLocale('ja', Object.assign({}, globalThis.I18N.ja));
assert.equal(i18n.translate('__featureRegistryTestKey', { lang: 'ja' }), 'こんにちは JA');

// Clean up test key.
delete globalThis.I18N.en.__featureRegistryTestKey;
delete globalThis.I18N.ja.__featureRegistryTestKey;

console.log('PASS: feature_registry_test (lifecycle hooks, late replay, error isolation, modular i18n merge)');
