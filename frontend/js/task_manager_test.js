// Test Suite for TaskManager frontend module
const assert = require('assert');

// Mock browser environment
const mockListeners = {};
const mockElements = {};
const documentMock = {
  getElementById: (id) => {
    // Return the SAME object on every call for a given id (like a real DOM),
    // so a property task_manager.js sets on an element (e.g. statTasksEl.title)
    // is observable by a test that looks the element up again afterward.
    if (mockElements[id]) return mockElements[id];
    const el = {
      id: id,
      className: '',
      classList: {
        classes: new Set(),
        add: function(c) { this.classes.add(c); },
        remove: function(c) { this.classes.delete(c); },
        contains: function(c) { return this.classes.has(c); }
      },
      textContent: '',
      innerHTML: '',
      title: '',
      querySelectorAll: () => [],
      addEventListener: function(evt, fn) {
        if (!mockListeners[id]) mockListeners[id] = {};
        mockListeners[id][evt] = fn;
      }
    };
    mockElements[id] = el;
    return el;
  },
  addEventListener: (evt, fn) => {
    mockListeners['doc_' + evt] = fn;
  },
  readyState: 'complete'
};

global.document = documentMock;
global.window = {
  backend: {}
};

require('./task_manager.js');
const TaskManager = global.window.TaskManager;

console.log("Running TaskManager Test Suite...");

// Test 1: Add Task
console.log("Test 1: addTask registers task correctly");
let canceled = false;
const task = TaskManager.addTask({
  id: 'task-test-1',
  type: 'llm',
  agent: 'LLM',
  instruction: '買い物メモの整理',
  onCancel: () => {
    canceled = true;
  }
});

assert(task !== null, 'Task should be created');
assert.strictEqual(task.id, 'task-test-1');
assert.strictEqual(task.agent, 'LLM');
assert.strictEqual(task.status, 'running');
assert.strictEqual(TaskManager.getActiveCount(), 1);
console.log("PASS: Test 1");

// Test 2: Cancel Task
console.log("Test 2: cancelTask triggers onCancel callback");
TaskManager.cancelTask('task-test-1');
assert.strictEqual(canceled, true, 'onCancel callback must be called');
assert.strictEqual(TaskManager.getActiveCount(), 0, 'No running tasks after cancel');
console.log("PASS: Test 2");

// Test 3: Multiple tasks and updates
console.log("Test 3: Multiple tasks and status updates");
const t2 = TaskManager.addTask({ id: 'task-2', agent: 'claude-code', instruction: 'code task' });
const t3 = TaskManager.addTask({ id: 'task-3', agent: 'cli', instruction: 'git status' });
assert.strictEqual(TaskManager.getActiveCount(), 2);

TaskManager.updateTask('task-2', { status: 'completed' });
assert.strictEqual(TaskManager.getActiveCount(), 1);

TaskManager.updateTask('task-3', { status: 'failed', error: 'exit code 1' });
assert.strictEqual(TaskManager.getActiveCount(), 0);
console.log("PASS: Test 3");

// Test 3b (C7-06): the card of a failed task says why. The task is copied into the history when its status changes, so the reason
// has to be on the task before that copy is made.
console.log("Test 3b: a failed task's history card shows the reason, in the same update that failed it");
{
  TaskManager.clearHistory(); // (Test 3's task-3 failed with a reason too: its card shows it now)
  TaskManager.showPanel();
  TaskManager.addTask({ id: 'task-fail-reason', agent: 'claude-code', instruction: 'will fail' });
  TaskManager.updateTask('task-fail-reason', { status: 'failed', error: 'agent exploded <b>', lastOutput: 'last words' });
  const list = documentMock.getElementById('tasks-panel-list').innerHTML;
  assert(list.includes('class="task-card-error">agent exploded &lt;b&gt;</div>'), 'the reason is on the card, and is escaped: ' + list.slice(0, 600));
  // a task that fails with no reason shows no empty line, and a completed one none either
  TaskManager.addTask({ id: 'task-fail-silent', agent: 'claude-code', instruction: 'no reason' });
  TaskManager.updateTask('task-fail-silent', { status: 'failed' });
  TaskManager.addTask({ id: 'task-done', agent: 'claude-code', instruction: 'fine' });
  TaskManager.updateTask('task-done', { status: 'completed', error: '' });
  const after = documentMock.getElementById('tasks-panel-list').innerHTML;
  assert.strictEqual((after.match(/class="task-card-error"/g) || []).length, 1, 'only the card that has a reason shows one');
  TaskManager.hidePanel();
  TaskManager.clearHistory();
}
console.log("PASS: Test 3b");

// Test 3c: snapshot() is what the JSON-RPC task.list returns: a plain read-only copy with the kind and label of each task, never
// its instruction or output text, and `cancellable` says whether Cancel really stops the work.
console.log("Test 3c: snapshot lists running tasks and the history without the instruction text");
{
  TaskManager.clearHistory();
  assert.deepStrictEqual(TaskManager.snapshot(), { running: [], recent: [] }, 'nothing running and no history');

  TaskManager.addTask({ id: 'snap-llm', type: 'llm', agent: 'LLM', instruction: 'secret prompt text', onCancel: () => {} });
  TaskManager.addTask({ id: 'snap-cmd', type: 'command', agent: 'CLI', instruction: 'summarize', onCancel: () => {} });
  TaskManager.addTask({ id: 'snap-nocancel', type: 'voice', agent: 'Voice', instruction: 'x' });
  TaskManager.updateTask('snap-llm', { lastOutput: 'private output' });

  let snap = TaskManager.snapshot();
  assert.deepStrictEqual(snap.recent, []);
  assert.deepStrictEqual(snap.running.map((x) => x.id).sort(), ['snap-cmd', 'snap-llm', 'snap-nocancel']);
  const byId = (id) => snap.running.find((x) => x.id === id);
  assert.deepStrictEqual(Object.keys(byId('snap-llm')).sort(), ['cancellable', 'id', 'kind', 'label', 'startedAt', 'status'].sort(), 'no finishedAt or error while running');
  assert.strictEqual(byId('snap-llm').kind, 'llm');
  assert.strictEqual(byId('snap-llm').label, 'LLM');
  assert.strictEqual(byId('snap-llm').status, 'running');
  assert.strictEqual(typeof byId('snap-llm').startedAt, 'number');
  assert.strictEqual(byId('snap-llm').cancellable, true, 'a task with its own cancel');
  assert.strictEqual(byId('snap-nocancel').cancellable, false, 'a task without onCancel');
  const text = JSON.stringify(snap);
  assert(!text.includes('secret prompt text') && !text.includes('private output'), 'no instruction or output text leaves: ' + text);

  // a copy: changing it changes nothing in the manager
  snap.running[0].status = 'tampered';
  assert.strictEqual(TaskManager.snapshot().running.every((x) => x.status === 'running'), true);

  TaskManager.updateTask('snap-cmd', { status: 'failed', error: 'HTTP 401: bad key sk-abcdefghijklmnopqrstuvwxyz0123456789\nsecond line' });
  TaskManager.cancelTask('snap-llm');
  snap = TaskManager.snapshot();
  assert.deepStrictEqual(snap.running.map((x) => x.id), ['snap-nocancel']);
  assert.deepStrictEqual(snap.recent.map((x) => x.id), ['snap-llm', 'snap-cmd'], 'newest first');
  assert.deepStrictEqual(snap.recent.map((x) => x.status), ['canceled', 'failed']);
  assert(snap.recent.every((x) => x.cancellable === false && typeof x.finishedAt === 'number'), 'finished tasks are not cancellable and have a finish time');
  const failed = snap.recent.find((x) => x.id === 'snap-cmd');
  assert.strictEqual(failed.error, 'HTTP 401: bad key [masked] second line', 'one line, the key-like run masked');

  TaskManager.cancelTask('snap-nocancel');
  TaskManager.clearHistory();
  assert.strictEqual(TaskManager.getActiveCount(), 0);
}
console.log("PASS: Test 3c");

// Test 4: Alt+T keyboard shortcut toggles the panel, including macOS's composed
// key ('†' when Option+T is held, with e.code staying the physical 'KeyT').
console.log("Test 4: Alt+T (and macOS Option+T composed key) toggles the tasks panel");
const keydownHandler = mockListeners['doc_keydown'];
assert(typeof keydownHandler === 'function', 'a document keydown listener must be registered');

let preventedPlain = false;
keydownHandler({ key: 't', code: 'KeyT', altKey: true, preventDefault() { preventedPlain = true; } });
assert(preventedPlain, 'plain Alt+T (Windows/Linux) must call preventDefault and toggle the panel');

let preventedMac = false;
// macOS: Option+T composes '†' into e.key; e.code stays the physical 'KeyT'.
keydownHandler({ key: '†', code: 'KeyT', altKey: true, preventDefault() { preventedMac = true; } });
assert(preventedMac, 'macOS Option+T (composed key "†", code KeyT) must also toggle the panel');
console.log("PASS: Test 4");

// Test 5: taskRunningTooltip substitutes {alt} using SykiPlatform.altLabel when
// present, and degrades gracefully (falls back to 'Alt') when it is not — the
// module must not throw either way (this Node harness never sets window.SykiPlatform).
console.log("Test 5: taskRunningTooltip substitutes {alt} and degrades gracefully without SykiPlatform");
assert(global.window.SykiPlatform === undefined, 'this harness intentionally does not define window.SykiPlatform');
const t4 = TaskManager.addTask({ id: 'task-alt-label', agent: 'claude-code', instruction: 'check alt label' });
assert(t4 !== null, 'task for alt-label check should be created');
const statTasksElAfter = documentMock.getElementById('stat-tasks');
assert(statTasksElAfter.title.includes('Alt+T') || statTasksElAfter.title.includes('Alt') , `tooltip should fall back to 'Alt' without SykiPlatform, got: ${statTasksElAfter.title}`);
TaskManager.cancelTask('task-alt-label');
console.log("PASS: Test 5");

// Test 6: command & llm tasks cancel cleanly via onCancel
console.log("Test 6: command and llm tasks list and cancel cleanly");
{
  const realSetInterval = global.setInterval;
  let pollFn = null;
  global.setInterval = (fn) => { pollFn = fn; return 42; };
  const realClearInterval = global.clearInterval;
  global.clearInterval = () => {};

  TaskManager.showPanel();
  let commandCanceled = 0;
  let llmCanceled = 0;
  TaskManager.addTask({ id: 'cmd-1', type: 'command', agent: 'Command', instruction: 'git status', onCancel: () => { commandCanceled++; } });
  TaskManager.addTask({ id: 'llm-1', type: 'llm', agent: 'LLM', instruction: 'summarize', onCancel: () => { llmCanceled++; } });
  assert.strictEqual(TaskManager.getActiveCount(), 2);
  const html = documentMock.getElementById('tasks-panel-list').innerHTML;
  assert(html.includes('data-task-id="cmd-1" data-task-type="command"'), 'the command card carries its type');
  assert(html.includes('data-task-id="llm-1" data-task-type="llm"'), 'the llm card carries its type');
  assert(html.includes('<span class="task-agent-badge">Command</span>'), 'the badge shows the label the caller gave');

  assert.strictEqual(typeof pollFn, 'function', 'the running tasks start the poll');
  Promise.resolve(pollFn()).then(() => {
    TaskManager.cancelTask('cmd-1');
    assert.strictEqual(commandCanceled, 1, 'the command task cancels through its own onCancel');
    TaskManager.cancelTask('llm-1');
    assert.strictEqual(llmCanceled, 1, 'the llm task cancels through its own onCancel');
    assert.strictEqual(TaskManager.getActiveCount(), 0);
    const history = documentMock.getElementById('tasks-panel-list').innerHTML;
    assert(history.includes('task-card-history') && history.includes('data-task-type="command"'), 'history cards carry the type too');

    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
    TaskManager.hidePanel();
    console.log("PASS: Test 6");

    // Test 7: the list (and every Cancel button in it) is rebuilt by the 1 s poll; a press that is held across a rebuild would end
    // on a new button and no click would follow, so a Cancel would be lost. While a mouse button is down on the list it is left alone.
    console.log("Test 7: a press held on the list keeps it from being rebuilt under the pointer");
    TaskManager.showPanel();
    TaskManager.addTask({ id: 'press-1', type: 'llm', agent: 'LLM', instruction: 'long run' });
    const list = documentMock.getElementById('tasks-panel-list');
    const mousedown = mockListeners['tasks-panel-list'] && mockListeners['tasks-panel-list'].mousedown;
    const mouseup = mockListeners['doc_mouseup'];
    assert(typeof mousedown === 'function' && typeof mouseup === 'function', 'the list listens for a press and the document for its release');
    list.innerHTML = 'BUTTON-UNDER-THE-POINTER';
    mousedown();
    TaskManager.renderUI(); // what the poll does every second
    assert.strictEqual(list.innerHTML, 'BUTTON-UNDER-THE-POINTER', 'not rebuilt while the button is down');
    mouseup();
    setTimeout(() => {
      assert(list.innerHTML.includes('data-task-id="press-1"'), 'rebuilt after the release');

      // a release that never came (the pointer left the window): the list must not stay frozen
      list.innerHTML = 'STALE';
      mousedown();
      const realNow = Date.now;
      Date.now = () => realNow() + 4000;
      TaskManager.renderUI();
      Date.now = realNow;
      assert(list.innerHTML.includes('data-task-id="press-1"'), 'a release that never arrives does not freeze the list for good');

      TaskManager.cancelTask('press-1');
      TaskManager.hidePanel();
      console.log("PASS: Test 7");

      // Test 8: loop tasks render [ノートへ]/[開く], and show badgeText on single active loop
      console.log("Test 8: loop tasks render jump/open buttons");
      mouseup();
      TaskManager.showPanel();
      TaskManager.clearHistory();
      let jumpClicks = 0;
      let openClicks = 0;
      let cancelClicks = 0;
      TaskManager.addTask({
        id: 'harness-loop-1',
        type: 'loop',
        agent: 'Loop 1/3',
        instruction: 'Refactor Parser',
        badgeText: 'Loop 1/3 · Maker',
        onJumpNote: () => { jumpClicks++; },
        onOpenPane: () => { openClicks++; },
        onCancel: () => { cancelClicks++; }
      });
      assert.strictEqual(documentMock.getElementById('stat-tasks-count').textContent, 'Loop 1/3 · Maker');
      const loopHtml = documentMock.getElementById('tasks-panel-list').innerHTML;
      assert(loopHtml.includes('data-jump-id="harness-loop-1"'), 'jump button rendered');
      assert(loopHtml.includes('data-open-id="harness-loop-1"'), 'open button rendered');
      TaskManager.cancelTask('harness-loop-1');
      assert.strictEqual(cancelClicks, 1, 'onCancel ran for loop task');
      TaskManager.hidePanel();
      TaskManager.clearHistory();
      console.log("PASS: Test 8");

      // Test 9: Focus preservation across renderUI() polling ticks, fallback when a focused task
      // finishes/cancels, and A11y.bindPopover lifecycle (focus entry, Escape/close restoration,
      // and prior-opener restoration when #stat-tasks is hidden).
      console.log("Test 9: Focus preservation across polling and A11y.bindPopover dialog lifecycle");
      const fs = require('fs');
      const path = require('path');
      const vm = require('vm');
      const a11ySrc = fs.readFileSync(path.join(__dirname, 'a11y.js'), 'utf8');
      const tmSrc = fs.readFileSync(path.join(__dirname, 'task_manager.js'), 'utf8');

      function createFocusHarness() {
        const docListeners = new Map();
        const byId = new Map();

        function addMapListener(map, type, fn, capture) {
          const key = `${type}:${capture ? 'c' : 'b'}`;
          if (!map.has(key)) map.set(key, []);
          map.get(key).push(fn);
        }
        function removeMapListener(map, type, fn, capture) {
          const key = `${type}:${capture ? 'c' : 'b'}`;
          if (!map.has(key)) return;
          map.set(key, map.get(key).filter((f) => f !== fn));
        }
        function dispatchMap(map, type, event, capture) {
          const key = `${type}:${capture ? 'c' : 'b'}`;
          const list = (map.get(key) || []).slice();
          for (const fn of list) {
            fn(event);
            if (event._stopped) break;
          }
        }

        function makeEl(tag, id, classes, attrs) {
          const listeners = new Map();
          const attrMap = new Map(Object.entries(attrs || {}));
          const classSet = new Set(classes || []);
          const children = [];
          let _disabled = false;
          let _innerHTML = '';

          const el = {
            tagName: tag.toUpperCase(),
            id: id || '',
            parentNode: null,
            children,
            style: {},
            textContent: '',
            title: '',
            isConnected: true,
            get disabled() { return _disabled; },
            set disabled(v) {
              _disabled = !!v;
              if (_disabled && doc.activeElement === el) {
                doc.activeElement = doc.body;
              }
            },
            classList: {
              add: (c) => classSet.add(c),
              remove: (c) => classSet.delete(c),
              contains: (c) => classSet.has(c)
            },
            getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
            setAttribute: (k, v) => { attrMap.set(k, String(v)); },
            removeAttribute: (k) => { attrMap.delete(k); },
            hasAttribute: (k) => attrMap.has(k),
            getBoundingClientRect: () => (classSet.has('hidden') ? { width: 0, height: 0 } : { width: 60, height: 24 }),
            checkVisibility: () => {
              let cur = el;
              while (cur) {
                if (cur.classList && cur.classList.contains('hidden')) return false;
                cur = cur.parentNode;
              }
              return true;
            },
            appendChild: (child) => {
              child.parentNode = el;
              children.push(child);
              if (child.id) byId.set(child.id, child);
              return child;
            },
            contains: (node) => {
              let cur = node;
              while (cur) {
                if (cur === el) return true;
                cur = cur.parentNode;
              }
              return false;
            },
            focus: () => {
              if (_disabled || !el.checkVisibility()) return;
              doc.activeElement = el;
            },
            addEventListener: (type, fn, capture) => addMapListener(listeners, type, fn, !!capture),
            removeEventListener: (type, fn, capture) => removeMapListener(listeners, type, fn, !!capture),
            dispatchEvent: (type, ev) => {
              const e = Object.assign({
                target: el,
                preventDefault() { this.defaultPrevented = true; },
                stopPropagation() { this._stopped = true; }
              }, ev || {});
              dispatchMap(listeners, type, e, true);
              dispatchMap(listeners, type, e, false);
              return e;
            },
            querySelectorAll: (sel) => {
              const out = [];
              const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
              const matchesOne = (node, p) => {
                if (p.includes(':not([disabled])') && node.disabled) return false;
                const base = p.replace(/:not\(\[disabled\]\)/g, '').replace(/:not\(\[tabindex="-1"\]\)/g, '').trim();
                if (base === 'button') return node.tagName === 'BUTTON';
                if (base.startsWith('.')) return node.classList.contains(base.slice(1));
                if (base === '[tabindex]') return node.hasAttribute('tabindex') && node.getAttribute('tabindex') !== '-1';
                return false;
              };
              const walk = (n) => {
                for (const c of n.children) {
                  if (parts.some((p) => matchesOne(c, p))) out.push(c);
                  walk(c);
                }
              };
              walk(el);
              return out;
            },
            querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
            get innerHTML() { return _innerHTML; },
            set innerHTML(val) {
              _innerHTML = String(val || '');
              if (el.contains(doc.activeElement) && doc.activeElement !== el) {
                doc.activeElement = doc.body;
              }
              children.forEach((c) => { c.isConnected = false; c.parentNode = null; });
              children.length = 0;
              // Parse rendered <button ...> elements so focus and click listeners work like a real DOM
              const btnRe = /<button\b([^>]*)>([^<]*)<\/button>/g;
              let m;
              while ((m = btnRe.exec(_innerHTML)) !== null) {
                const rawAttrs = m[1];
                const attrsObj = {};
                const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
                let am;
                while ((am = attrRe.exec(rawAttrs)) !== null) {
                  attrsObj[am[1]] = am[2];
                }
                const cls = (attrsObj.class || '').split(/\s+/).filter(Boolean);
                delete attrsObj.class;
                const btn = makeEl('button', attrsObj.id || '', cls, attrsObj);
                btn.textContent = m[2];
                el.appendChild(btn);
              }
            }
          };
          if (id) byId.set(id, el);
          return el;
        }

        const body = makeEl('body', 'body');
        const doc = {
          readyState: 'loading',
          body,
          documentElement: body,
          activeElement: body,
          hidden: false,
          getElementById: (id) => byId.get(id) || null,
          querySelectorAll: () => [],
          addEventListener: (type, fn, capture) => addMapListener(docListeners, type, fn, !!capture),
          removeEventListener: (type, fn, capture) => removeMapListener(docListeners, type, fn, !!capture),
          dispatchDocEvent: (type, ev) => {
            const e = Object.assign({
              target: doc.activeElement,
              preventDefault() { this.defaultPrevented = true; },
              stopPropagation() { this._stopped = true; }
            }, ev || {});
            dispatchMap(docListeners, type, e, true);
            if (!e._stopped) dispatchMap(docListeners, type, e, false);
            return e;
          }
        };

        const editorEl = makeEl('textarea', 'editor');
        const statTasks = makeEl('button', 'stat-tasks', ['clickable-badge', 'hidden'], {
          'aria-haspopup': 'dialog',
          'aria-expanded': 'false',
          'aria-controls': 'running-tasks-panel'
        });
        const statTasksCount = makeEl('span', 'stat-tasks-count');
        statTasks.appendChild(statTasksCount);

        const panel = makeEl('div', 'running-tasks-panel', ['running-tasks-panel', 'hidden'], {
          role: 'dialog',
          'aria-modal': 'false',
          'aria-labelledby': 'tasks-panel-title-text'
        });
        const activeCountBadge = makeEl('span', 'tasks-active-count');
        const btnClear = makeEl('button', 'btn-tasks-clear-history', ['btn-task-action']);
        const btnClose = makeEl('button', 'btn-tasks-close', ['btn-task-action']);
        const tasksList = makeEl('div', 'tasks-panel-list', ['tasks-panel-body']);
        panel.appendChild(activeCountBadge);
        panel.appendChild(btnClear);
        panel.appendChild(btnClose);
        panel.appendChild(tasksList);
        body.appendChild(editorEl);
        body.appendChild(statTasks);
        body.appendChild(panel);

        const win = {
          document: doc,
          addEventListener: () => {},
          removeEventListener: () => {},
          setTimeout,
          clearTimeout,
          setInterval: () => 99,
          clearInterval: () => {}
        };
        const sandbox = {
          window: win,
          document: doc,
          console,
          Date,
          setTimeout,
          clearTimeout,
          setInterval: win.setInterval,
          clearInterval: win.clearInterval
        };
        vm.runInNewContext(tmSrc, sandbox);
        vm.runInNewContext(a11ySrc, sandbox);
        doc.readyState = 'complete';
        doc.dispatchDocEvent('DOMContentLoaded');

        return {
          doc,
          win,
          TM: win.TaskManager,
          editorEl,
          statTasks,
          panel,
          btnClear,
          btnClose,
          tasksList
        };
      }

      {
        const h = createFocusHarness();
        assert(h.win.A11y && typeof h.win.A11y.bindPopover === 'function', 'A11y.bindPopover should be loaded');

        // Add two running tasks so #stat-tasks is visible
        h.TM.addTask({
          id: 'poll-1',
          type: 'loop',
          agent: 'Loop 1',
          instruction: 'First task',
          onJumpNote: () => {},
          onOpenPane: () => {},
          onCancel: () => {}
        });
        h.TM.addTask({
          id: 'poll-2',
          type: 'llm',
          agent: 'LLM',
          instruction: 'Second task',
          onCancel: () => {}
        });
        assert(!h.statTasks.classList.contains('hidden'), '#stat-tasks should be visible with active tasks');

        // Opening moves focus inside panel and sets aria-expanded="true"
        h.statTasks.focus();
        h.TM.showPanel();
        assert.strictEqual(h.statTasks.getAttribute('aria-expanded'), 'true', 'aria-expanded must be true when open');
        assert(h.panel.contains(h.doc.activeElement), 'opening panel must move focus inside #running-tasks-panel');

        // Focus Cancel button on poll-1 and run a 1s polling renderUI() rebuild
        const cancel1 = h.tasksList.querySelectorAll('.btn-task-cancel').find((b) => b.getAttribute('data-cancel-id') === 'poll-1');
        assert(cancel1, 'poll-1 cancel button should exist');
        cancel1.focus();
        assert.strictEqual(h.doc.activeElement, cancel1);
        h.TM.renderUI();
        assert.notStrictEqual(h.doc.activeElement, h.doc.body, 'polling renderUI() must not drop focus to document.body');
        assert.strictEqual(h.doc.activeElement.getAttribute('data-cancel-id'), 'poll-1', 'polling renderUI() must keep focus on poll-1 cancel button');

        // Focus Jump and Open buttons on poll-1 and verify polling preserves them too
        const jump1 = h.tasksList.querySelectorAll('.btn-task-jump').find((b) => b.getAttribute('data-jump-id') === 'poll-1');
        jump1.focus();
        h.TM.renderUI();
        assert.strictEqual(h.doc.activeElement.getAttribute('data-jump-id'), 'poll-1', 'polling must preserve focus on jump button');

        const open1 = h.tasksList.querySelectorAll('.btn-task-open').find((b) => b.getAttribute('data-open-id') === 'poll-1');
        open1.focus();
        h.TM.renderUI();
        assert.strictEqual(h.doc.activeElement.getAttribute('data-open-id'), 'poll-1', 'polling must preserve focus on open button');

        // When focused task completes during a poll, focus moves to another task button instead of document.body
        const cancel1BeforeComplete = h.tasksList.querySelectorAll('.btn-task-cancel').find((b) => b.getAttribute('data-cancel-id') === 'poll-1');
        cancel1BeforeComplete.focus();
        h.TM.updateTask('poll-1', { status: 'completed' });
        assert.notStrictEqual(h.doc.activeElement, h.doc.body, 'completing focused task must not drop focus to document.body');
        assert(h.tasksList.contains(h.doc.activeElement), 'focus should move to remaining task button when one exists');

        // Clear history so poll-2 is the only task with buttons, then click poll-2 Cancel via keyboard
        h.TM.clearHistory();
        const cancel2 = h.tasksList.querySelectorAll('.btn-task-cancel').find((b) => b.getAttribute('data-cancel-id') === 'poll-2');
        assert(cancel2, 'poll-2 cancel button should exist');
        cancel2.focus();
        cancel2.dispatchEvent('click');
        assert.notStrictEqual(h.doc.activeElement, h.doc.body, 'canceling last task must not drop focus to document.body');
        assert(
          h.doc.activeElement === h.btnClear || h.doc.activeElement === h.btnClose,
          'focus should fall back to #btn-tasks-clear-history or #btn-tasks-close when no task buttons remain'
        );

        // Escape restores focus to #stat-tasks while #stat-tasks is visible (completion badge active)
        assert(!h.statTasks.classList.contains('hidden'), '#stat-tasks is visible during completion badge');
        h.doc.dispatchDocEvent('keydown', { key: 'Escape' });
        assert(h.panel.classList.contains('hidden'), 'Escape must hide #running-tasks-panel');
        assert.strictEqual(h.statTasks.getAttribute('aria-expanded'), 'false', 'aria-expanded must be false after Escape');
        assert.strictEqual(h.doc.activeElement, h.statTasks, 'Escape must restore focus to visible #stat-tasks');

        // When #stat-tasks is hidden and Alt+T opens the panel from #editor, Escape restores focus to #editor
        h.TM.clearHistory();
        h.statTasks.classList.add('hidden');
        h.editorEl.focus();
        assert.strictEqual(h.doc.activeElement, h.editorEl);
        h.doc.dispatchDocEvent('keydown', { key: 't', code: 'KeyT', altKey: true });
        assert(!h.panel.classList.contains('hidden'), 'Alt+T must open panel when #stat-tasks is hidden');
        assert(h.panel.contains(h.doc.activeElement), 'Alt+T open must move focus inside panel');

        h.doc.dispatchDocEvent('keydown', { key: 'Escape' });
        assert(h.panel.classList.contains('hidden'), 'Escape must close panel');
        assert.strictEqual(h.doc.activeElement, h.editorEl, 'Escape must restore focus to prior opener (#editor) when #stat-tasks is hidden');

        // Clicking #btn-tasks-close also restores focus to prior opener when #stat-tasks is hidden
        h.doc.dispatchDocEvent('keydown', { key: 't', code: 'KeyT', altKey: true });
        assert(h.panel.contains(h.doc.activeElement));
        h.btnClose.dispatchEvent('click');
        assert(h.panel.classList.contains('hidden'), '#btn-tasks-close must close panel');
        assert.strictEqual(h.doc.activeElement, h.editorEl, '#btn-tasks-close must restore focus to prior opener when #stat-tasks is hidden');
      }
      console.log("PASS: Test 9");

      // Test 10: bindPanelDom passes dynamic position callback to A11y.bindPopover and coordinates with ChromeOverlay.bottomLayout
      console.log("Test 10: bindPanelDom position callback & bottomLayout coordination");
      {
        const fs10 = require('fs');
        const path10 = require('path');
        const vm10 = require('vm');
        const tmCode10 = fs10.readFileSync(path10.join(__dirname, 'task_manager.js'), 'utf8');
        const makeEl10 = (id, initClasses) => {
          const classes = new Set(initClasses || []);
          return {
            id,
            isConnected: true,
            style: {},
            textContent: '',
            innerHTML: '',
            title: '',
            classList: {
              add(c) { classes.add(c); },
              remove(c) { classes.delete(c); },
              contains(c) { return classes.has(c); }
            },
            setAttribute() {},
            getAttribute() { return null; },
            hasAttribute() { return false; },
            contains() { return false; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
            removeEventListener() {},
            focus() {}
          };
        };
        const bindCalls = [];
        const notified = [];
        let recalcCalls = 0;
        const fakeLayout = {
          getBottomInset: () => 52,
          register: (id, cfg) => { notified.push({ op: 'register', id, group: cfg.group }); },
          notifyOpen: (id) => { notified.push({ op: 'open', id }); },
          notifyClose: (id) => { notified.push({ op: 'close', id }); },
          recalculate: () => { recalcCalls++; }
        };
        const panelEl = makeEl10('running-tasks-panel', ['hidden']);
        const listEl = makeEl10('tasks-panel-list');
        const badgeEl = makeEl10('tasks-active-count');
        const triggerEl = makeEl10('stat-tasks');
        triggerEl.getBoundingClientRect = () => ({ top: 550, bottom: 574, left: 680, right: 780, width: 100, height: 24 });
        const doc10 = {
          readyState: 'complete',
          hidden: false,
          body: makeEl10('body'),
          documentElement: makeEl10('html'),
          activeElement: null,
          getElementById(id) {
            if (id === 'running-tasks-panel') return panelEl;
            if (id === 'tasks-panel-list') return listEl;
            if (id === 'tasks-active-count') return badgeEl;
            if (id === 'stat-tasks') return triggerEl;
            return null;
          },
          addEventListener() {},
          removeEventListener() {}
        };
        const a11y10 = {
          bindPopover(opts) {
            bindCalls.push(opts);
            let open = false;
            return {
              open() {
                if (opts.onOpen) opts.onOpen();
                panelEl.classList.remove('hidden');
                if (opts.position) opts.position();
                open = true;
              },
              close() {
                open = false;
                panelEl.classList.add('hidden');
                if (opts.onClose) opts.onClose();
              },
              isOpen: () => open,
              destroy() {}
            };
          }
        };
        const win10 = {
          innerWidth: 500,
          innerHeight: 600,
          ChromeOverlay: { bottomLayout: fakeLayout },
          A11y: a11y10
        };
        const ctx10 = {
          document: doc10,
          window: win10,
          ChromeOverlay: { bottomLayout: fakeLayout },
          A11y: a11y10,
          console,
          setTimeout,
          clearTimeout,
          setInterval,
          clearInterval,
          Date
        };
        vm10.createContext(ctx10);
        vm10.runInContext(tmCode10, ctx10);
        assert.strictEqual(bindCalls.length, 1, 'A11y.bindPopover called once');
        assert.strictEqual(typeof bindCalls[0].position, 'function', 'A11y.bindPopover receives dynamic position callback');
        win10.TaskManager.showPanel();
        assert.strictEqual(panelEl.style.bottom, '58px', 'panel bottom clears 52px wrapped status bar + 6px gap');
        assert(notified.some((e) => e.op === 'open' && e.id === 'running-tasks-panel'), 'notifyOpen called for running-tasks-panel');
        assert(recalcCalls >= 1, 'recalculate called on panel position');
        win10.TaskManager.hidePanel();
        assert(notified.some((e) => e.op === 'close' && e.id === 'running-tasks-panel'), 'notifyClose called for running-tasks-panel');
      }
      console.log("PASS: Test 10");

      console.log("All TaskManager tests PASS!");
    }, 5);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
