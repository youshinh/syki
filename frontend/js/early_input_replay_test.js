// Regression tests for decoupled early startup input replay in initApp:
// typed characters must be inserted before voice recording starts when both
// occur during cold start or detached reattach.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const APP_JS_PATH = path.join(REPO_ROOT, 'frontend', 'js', 'app.js');
const EARLY_KEY_HOOK_PATH = path.join(REPO_ROOT, 'frontend', 'js', 'early_key_hook.js');

const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
const earlyKeyHookSrc = fs.readFileSync(EARLY_KEY_HOOK_PATH, 'utf8');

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

// --- early_key_hook.js IME composition, surrogate pairs, and deduplication tests ---

function runEarlyHookHarness({ activeElement = null } = {}) {
  const listeners = [];
  const removed = [];
  const win = {
    addEventListener(type, fn, capture) {
      listeners.push({ type, fn, capture: !!capture });
    },
    removeEventListener(type, fn, capture) {
      removed.push({ type, fn, capture: !!capture });
      for (let i = listeners.length - 1; i >= 0; i--) {
        if (listeners[i].type === type && listeners[i].fn === fn && listeners[i].capture === !!capture) {
          listeners.splice(i, 1);
        }
      }
    },
  };
  const doc = { activeElement };
  vm.runInNewContext(earlyKeyHookSrc, { window: win, document: doc });

  function dispatch(type, props = {}) {
    let defaultPrevented = false;
    const event = Object.assign(
      {
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        keyCode: 0,
        key: '',
        code: '',
        data: '',
        target: null,
        preventDefault() {
          defaultPrevented = true;
        },
      },
      props
    );
    for (const l of [...listeners]) {
      if (l.type === type) {
        l.fn(event);
      }
    }
    return { event, defaultPrevented };
  }

  return { win, doc, listeners, removed, dispatch };
}

// 6. Process keys (keyCode === 229) and isComposing keydowns are ignored;
//    compositionend in capture phase buffers committed Japanese text.
{
  const { win, listeners, dispatch } = runEarlyHookHarness();
  assert.ok(
    listeners.some((l) => l.type === 'keydown' && l.capture === true),
    'keydown listener must be registered in capture phase'
  );
  assert.ok(
    listeners.some((l) => l.type === 'compositionend' && l.capture === true),
    'compositionend listener must be registered in capture phase'
  );

  const r1 = dispatch('keydown', { key: 'Process', keyCode: 229 });
  assert.equal(r1.defaultPrevented, false);
  const r2 = dispatch('keydown', { key: 'a', isComposing: true });
  assert.equal(r2.defaultPrevented, false);
  const r3 = dispatch('keydown', { key: 'n', ctrlKey: true, isComposing: true });
  assert.equal(r3.defaultPrevented, false);
  assert.equal(win.__earlyPendingNewTab, false);
  assert.deepEqual(Array.from(win.__earlyKeys), []);

  dispatch('compositionend', { data: '' });
  assert.deepEqual(Array.from(win.__earlyKeys), []);

  dispatch('compositionend', { data: '日本語テスト' });
  assert.deepEqual(Array.from(win.__earlyKeys), ['日本語テスト']);
}

// 7. Non-BMP surrogate pairs (Array.from(e.key).length === 1, e.key.length === 2)
//    are buffered with preventDefault(), while named keys are ignored.
{
  const { win, dispatch } = runEarlyHookHarness();
  assert.equal('😀'.length, 2);
  assert.equal(Array.from('😀').length, 1);

  const rEmoji = dispatch('keydown', { key: '😀' });
  assert.equal(rEmoji.defaultPrevented, true);
  const rKanji = dispatch('keydown', { key: '𠮟' });
  assert.equal(rKanji.defaultPrevented, true);
  const rAscii = dispatch('keydown', { key: 'A' });
  assert.equal(rAscii.defaultPrevented, true);

  const rEnter = dispatch('keydown', { key: 'Enter' });
  assert.equal(rEnter.defaultPrevented, false);
  const rBackspace = dispatch('keydown', { key: 'Backspace' });
  assert.equal(rBackspace.defaultPrevented, false);

  assert.deepEqual(Array.from(win.__earlyKeys), ['😀', '𠮟', 'A']);
}

// 8. When #editor already holds focus, printable keydown and compositionend
//    skip buffering and do not call preventDefault() so there is no double insertion.
{
  const editorNode = { id: 'editor' };
  const { win, dispatch } = runEarlyHookHarness({ activeElement: editorNode });

  const rAscii = dispatch('keydown', { key: 'x', target: editorNode });
  assert.equal(rAscii.defaultPrevented, false);
  const rEmoji = dispatch('keydown', { key: '😀', target: editorNode });
  assert.equal(rEmoji.defaultPrevented, false);
  dispatch('compositionend', { data: '変換済み', target: editorNode });

  assert.deepEqual(Array.from(win.__earlyKeys), []);

  const { events } = runReplayHarness({ earlyKeys: Array.from(win.__earlyKeys) });
  assert.deepEqual(events, ['cleanup']);
}

// 9. Mixed early Japanese compositionend + surrogate pairs replay once into #editor,
//    and __cleanupEarlyKey unregisters both capture-phase listeners.
{
  const { win, listeners, dispatch } = runEarlyHookHarness();
  dispatch('keydown', { key: 'Process', keyCode: 229, isComposing: true });
  dispatch('compositionend', { data: 'こんにちは' });
  dispatch('keydown', { key: '😀' });
  assert.deepEqual(Array.from(win.__earlyKeys), ['こんにちは', '😀']);

  const { events } = runReplayHarness({ earlyKeys: Array.from(win.__earlyKeys) });
  assert.deepEqual(events, ['cleanup', 'insert:こんにちは😀:true']);

  win.__cleanupEarlyKey();
  assert.equal(listeners.length, 0);
}

console.log('early_input_replay_test: all assertions passed.');
