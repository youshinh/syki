// Regression tests for decoupled early startup input replay in initApp:
// typed characters must be inserted before voice recording starts when both
// occur during cold start or detached reattach.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const APP_JS_PATH = path.join(REPO_ROOT, 'frontend', 'js', 'app.js');

const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');

function extractEarlyReplaySnippet(source) {
  const startMarker = '// Replay early captured shortcuts / keystrokes while app.js was loading (0ms response)';
  const endMarker = 'bootInitializing = false;';
  const start = source.indexOf(startMarker);
  assert.ok(start !== -1, 'Could not locate early replay start marker in app.js');
  const end = source.indexOf(endMarker, start);
  assert.ok(end !== -1, 'Could not locate bootInitializing = false after early replay in app.js');
  return source.slice(start, end);
}

const replaySnippet = extractEarlyReplaySnippet(appSrc);

function runReplayHarness({
  earlyKeys = [],
  earlyPendingNewTab = false,
  earlyPendingVoice = false,
  voiceRecording = false,
  hasEditor = true,
} = {}) {
  const events = [];
  const handlers = new Map();
  const editorEl = hasEditor ? { id: 'editor' } : null;
  const ctx = {
    editorEl,
    window: {
      __earlyKeys: [...earlyKeys],
      __earlyPendingNewTab: earlyPendingNewTab,
      __earlyPendingVoice: earlyPendingVoice,
      __cleanupEarlyKey: () => {
        events.push('cleanup');
      },
      backend: {
        onEvent: (topic, cb) => {
          handlers.set(topic, cb);
        },
      },
    },
    createTab: () => {
      events.push('createTab');
    },
    insertTextWithUndo: (text, el) => {
      events.push(`insert:${text}:${el === editorEl}`);
    },
    triggerVoiceToggle: () => {
      events.push('voiceToggle');
    },
    isVoiceRecordingNow: () => voiceRecording,
  };
  vm.runInNewContext(replaySnippet, ctx);
  return {
    events,
    ctx,
    emitEarlyInput: (payload) => {
      const cb = handlers.get('startup:early_input');
      assert.equal(typeof cb, 'function', 'startup:early_input handler must be registered');
      cb(payload);
    },
  };
}

// 1. Synchronous __earlyKeys + __earlyPendingVoice + __earlyPendingNewTab:
//    must createTab, insert buffered chars, then start voice recording without dropping text.
{
  const { events, ctx } = runReplayHarness({
    earlyKeys: ['q', 'u', 'i', 'c', 'k'],
    earlyPendingNewTab: true,
    earlyPendingVoice: true,
  });
  assert.deepEqual(events, ['cleanup', 'createTab', 'insert:quick:true', 'voiceToggle']);
  assert.equal(ctx.window.__earlyKeys.length, 0);
  assert.equal(ctx.window.__earlyPendingNewTab, false);
  assert.equal(ctx.window.__earlyPendingVoice, false);
}

// 2. Synchronous __earlyKeys + __earlyPendingVoice without newTab:
//    inserts characters before invoking triggerVoiceToggle().
{
  const { events, ctx } = runReplayHarness({
    earlyKeys: ['h', 'i'],
    earlyPendingVoice: true,
  });
  assert.deepEqual(events, ['cleanup', 'insert:hi:true', 'voiceToggle']);
  assert.equal(ctx.window.__earlyKeys.length, 0);
  assert.equal(ctx.window.__earlyPendingVoice, false);
}

// 3. startup:early_input event with newTab + chars + voice:
//    must createTab, insert chars, then invoke triggerVoiceToggle().
{
  const { events, emitEarlyInput } = runReplayHarness();
  events.length = 0;
  emitEarlyInput({ newTab: true, chars: 'hello', voice: true });
  assert.deepEqual(events, ['createTab', 'insert:hello:true', 'voiceToggle']);
}

// 4. startup:early_input event with chars + voice when already recording:
//    still inserts chars while skipping triggerVoiceToggle().
{
  const { events, emitEarlyInput } = runReplayHarness({ voiceRecording: true });
  events.length = 0;
  emitEarlyInput({ chars: 'still typed', voice: true });
  assert.deepEqual(events, ['insert:still typed:true']);
}

// 5. Individual chars-only and voice-only payloads still work independently.
{
  const { events, emitEarlyInput } = runReplayHarness();
  events.length = 0;
  emitEarlyInput({ chars: 'only text', voice: false });
  assert.deepEqual(events, ['insert:only text:true']);

  events.length = 0;
  emitEarlyInput({ chars: '', voice: true });
  assert.deepEqual(events, ['voiceToggle']);
}

console.log('early_input_replay_test: all assertions passed.');
