// Ctrl+Z after an answer: a single undo must bring back the note as it was before the question - never a
// waiting marker, never a half state, never lose the person's own text.
import { assert, hasWaitingMarker, openAsk, submitAsk, focusEditor, waitNote, waitIdle } from './lib.mjs';

const LINE = 'Buy oat milk on Friday';
const NOTE = `# Shopping\n\n${LINE}`;

export default {
  title: 'ask, then Ctrl+Z: a single undo restores the note cleanly with no waiting marker',
  session: { notes: [{ title: 'shop.md', content: NOTE, cursor: NOTE.length }], llm: { mode: 'ok', delayMs: 120 } },

  async run(s, t) {
    t.step('ask about the last line');
    await focusEditor(s);
    await s.ev("(function () { var e = document.getElementById('editor'); e.setSelectionRange(e.value.length, e.value.length); })()");
    await openAsk(s);
    await submitAsk(s, 'translate');
    await waitNote(s, "text.indexOf('Reply 1.') !== -1");
    await waitIdle(s);
    assert.ok((await s.state()).tabs[0].content.startsWith(NOTE), 'the answer arrived under the line');

    t.step('Ctrl+Z once restores the exact note with no waiting marker');
    await focusEditor(s);
    await s.key('z', { ctrl: true });
    await s.waitFor("window.__explore.state().tabs[0].content.indexOf('Reply 1.') === -1");
    const text = (await s.state()).tabs[0].content;
    assert.ok(!hasWaitingMarker(text), `one Ctrl+Z should take back the whole answer without leaving a marker, got ${JSON.stringify(text)}`);
    assert.equal(text, NOTE, 'one Ctrl+Z restores the exact note from before the question');
    assert.equal((await s.state()).pendingLlm, 0);
  },
};
