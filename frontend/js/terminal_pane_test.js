// Unit tests for terminal_pane.js (pure helpers and session controller without DOM/PTY).
const assert = require('assert');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');
const { createMockClassList, createMockNode } = require('../../tests/helpers/mock_dom.js');
const TP = require('./terminal_pane.js');

const TEST_I18N = loadI18n();
function makeI18nT(lang) {
  const tr = createTranslator(TEST_I18N, lang);
  return (key, fallback, params) => {
    const val = tr(key, params);
    return val === key ? (fallback || key) : val;
  };
}

function getLauncherParts(root) {
  const launcherEl = root.children.find((c) => c.className && c.className.includes('agent-launcher'));
  const card = launcherEl.children[0];
  const actions = card.children.find((c) => c.className === 'agent-launcher-actions');
  return {
    launcherEl,
    card,
    cliRow: card.children.find((c) => c.className === 'agent-preset-grid'),
    dirList: card.children.find((c) => c.className === 'agent-dir-list'),
    errorBanner: card.children.find((c) => c.className && c.className.includes('agent-launcher-error')),
    guideEl: card.children.find((c) => c.className && c.className.includes('agent-preset-guidance')),
    histList: card.children.find((c) => c.className === 'agent-history-list'),
    actions,
    startBtn: actions ? actions.children.find((c) => c.className && c.className.includes('primary')) : null
  };
}

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('PASS: ' + name);
}

check('bracketedPaste wraps text safely for multi-line pastes without auto-enter', () => {
  assert.strictEqual(TP.bracketedPaste('line1\nline2'), '\x1b[200~line1\nline2\x1b[201~');
  assert.strictEqual(TP.bracketedPaste(''), '\x1b[200~\x1b[201~');
});

check('UTF-8 base64 round-trips Japanese and emoji text losslessly', () => {
  const sample = '設計メモ 🚀 日本語テスト';
  const b64 = TP.encodeUtf8Base64(sample);
  const bytes = TP.decodeUtf8Base64ToBytes(b64);
  assert.strictEqual(Buffer.from(bytes).toString('utf8'), sample);
});

check('extractRecentOutput trims trailing blanks and caps lines', () => {
  const lines = ['old1', 'old2', 'keep1', 'keep2', '  ', ''];
  assert.strictEqual(TP.extractRecentOutput(lines, 2), 'keep1\nkeep2');
  assert.strictEqual(TP.extractRecentOutput(['', '   '], 10), '');
});

check('mergeRecentDirs deduplicates and keeps newest first', () => {
  const out = TP.mergeRecentDirs(['/a', '/b', '/c'], '/b');
  assert.deepStrictEqual(out, ['/b', '/a', '/c']);
});

check('isTerminalElement detects elements inside #secondary-agent-pane', () => {
  assert.strictEqual(TP.isTerminalElement({ closest: (sel) => sel === '#secondary-agent-pane' ? {} : null }), true);
  assert.strictEqual(TP.isTerminalElement({ closest: () => null }), false);
  assert.strictEqual(TP.isTerminalElement(null), false);
});

check('extractMermaidBlocks returns mermaid fenced blocks in order', () => {
  const sample = [
    'some text',
    '```mermaid',
    'graph TD',
    '  A --> B',
    '```',
    'more text',
    '```mermaid',
    'sequenceDiagram',
    '  User->>Agent: Go',
    '```'
  ].join('\n');
  assert.deepStrictEqual(TP.extractMermaidBlocks(sample), [
    'graph TD\n  A --> B',
    'sequenceDiagram\n  User->>Agent: Go'
  ]);
  assert.deepStrictEqual(TP.extractMermaidBlocks('no diagram here'), []);
});

check('extractMermaidBlocks extracts unfenced TUI mermaid blocks and normalizes unicode arrows', () => {
  const tuiOutput = [
    '  Diagram exceeds terminal width (186 > 95 cols)',
    '  Displayed as code block. Widen terminal to view inline.',
    '',
    '  flowchart TD',
    '      A["メモ・アイデアの発生"] ──> B{"すぐ対応できる？<br>(2分以内)"}',
    '      B ── "はい" ──> C["その場で実行して完了"]',
    '      E ──> I["実行・完了"]',
    '',
    '  特定の業務やシステムのフロー図を作成したい場合は、対象を教えていただければ書き直します。'
  ].join('\n');
  const blocks = TP.extractMermaidBlocks(tuiOutput);
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0], [
    'flowchart TD',
    '    A["メモ・アイデアの発生"] --> B{"すぐ対応できる？<br>(2分以内)"}',
    '    B -- "はい" --> C["その場で実行して完了"]',
    '    E --> I["実行・完了"]'
  ].join('\n'));
});

check('extractMermaidBlocks extracts multiple unfenced diagrams in order', () => {
  const multi = [
    'gantt',
    '    title 開発スケジュール',
    '    section 設計',
    '    仕様確定 :a1, 2026-11-16, 3d',
    '',
    'stateDiagram-v2',
    '    [*] ──> 下書き',
    '    下書き ──> レビュー中 : 提出',
    '',
    'erDiagram',
    '    USER ||──o{ ORDER : places',
    '    ORDER ||──|{ ITEM : contains'
  ].join('\n');
  const blocks = TP.extractMermaidBlocks(multi);
  assert.strictEqual(blocks.length, 3);
  assert.ok(blocks[0].startsWith('gantt\n'));
  assert.ok(blocks[1].includes('[*] --> 下書き'));
  assert.ok(blocks[2].includes('USER ||--o{ ORDER : places'));
});

check('readXtermTheme falls back cleanly without DOM', () => {
  const t = TP.readXtermTheme(null, null);
  assert.deepStrictEqual(t, {});
});

check('readXtermTheme populates selectionBackground and all 16 ANSI colors on Ink and Paper', () => {
  const fs = require('fs');
  const path = require('path');
  const tokensCss = fs.readFileSync(path.join(__dirname, '..', 'css', 'tokens.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const extractBlock = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^{}]+)\\}`);
    const m = re.exec(tokensCss);
    assert.ok(m, `Expected ${selector} block in tokens.css`);
    const out = {};
    for (const line of m[1].split(';')) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k.startsWith('--')) out[k] = v;
    }
    return out;
  };
  const inkVars = extractBlock('body.dark-theme');
  const paperVars = Object.assign({}, inkVars, extractBlock('body.look-paper'));
  const ansiKeys = [
    'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow',
    'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
  ];
  for (const [label, vars] of [['ink', inkVars], ['paper', paperVars]]) {
    const doc = { body: {} };
    const win = {
      getComputedStyle: () => ({
        getPropertyValue: (name) => vars[name] || '',
      }),
    };
    const theme = TP.readXtermTheme(doc, win);
    assert.ok(theme.background, `${label}: background must be populated`);
    assert.ok(theme.foreground, `${label}: foreground must be populated`);
    assert.ok(theme.cursor, `${label}: cursor must be populated`);
    assert.strictEqual(theme.selectionBackground, vars['--selection-bg'], `${label}: selectionBackground must match --selection-bg`);
    assert.ok(theme.selectionBackground, `${label}: selectionBackground must be non-empty`);
    for (const k of ansiKeys) {
      assert.ok(theme[k], `${label}: ANSI color "${k}" must be populated`);
    }
  }
  // Verify Ink and Paper produce distinct light/dark terminal palettes and selection highlights
  const inkTheme = TP.readXtermTheme({ body: {} }, { getComputedStyle: () => ({ getPropertyValue: (n) => inkVars[n] || '' }) });
  const paperTheme = TP.readXtermTheme({ body: {} }, { getComputedStyle: () => ({ getPropertyValue: (n) => paperVars[n] || '' }) });
  assert.notStrictEqual(inkTheme.background, paperTheme.background);
  assert.notStrictEqual(inkTheme.selectionBackground, paperTheme.selectionBackground);
  assert.notStrictEqual(inkTheme.red, paperTheme.red);
  assert.notStrictEqual(inkTheme.blue, paperTheme.blue);
});

check('readXtermTheme honors user.css overrides of --term-* and --selection-bg', () => {
  const customVars = {
    '--bg-editor': '#fbfbf9',
    '--text-main': '#16171b',
    '--accent-color': '#0069b0',
    '--selection-bg': 'rgba(255, 0, 128, 0.25)',
    '--term-red': '#aa0033',
    '--term-bright-cyan': '#007788',
  };
  const theme = TP.readXtermTheme(
    { body: {} },
    { getComputedStyle: () => ({ getPropertyValue: (name) => customVars[name] || '' }) }
  );
  assert.strictEqual(theme.selectionBackground, 'rgba(255, 0, 128, 0.25)');
  assert.strictEqual(theme.red, '#aa0033');
  assert.strictEqual(theme.brightCyan, '#007788');
});

check('parsePtyLink and note anchor formatters handle session identifiers and labels', () => {
  assert.strictEqual(TP.parsePtyLink('syki-pty://cc-1'), 'cc-1');
  assert.strictEqual(TP.parsePtyLink('https://example.com'), '');
  const s = { id: 'cc-1', label: 'auth-fix', dir: '/repo/syki-sok' };
  assert.strictEqual(TP.formatSessionBadge(s), '#cc-1 @auth-fix');
  assert.strictEqual(TP.formatNoteAnchor(s), '- [ ] [#cc-1 @auth-fix (syki-sok)](syki-pty://cc-1) ');
  const block = TP.formatDoneNextBlock(s, 'tests ok');
  assert.ok(block.includes('### [x] [#cc-1 @auth-fix](syki-pty://cc-1)'));
  assert.ok(block.includes('- [ ] Next:'));
  assert.ok(block.includes('tests ok'));
});

check('loading the module starts nothing and exposes TerminalPane', () => {
  assert.strictEqual(typeof TP.createController, 'function');
  assert.strictEqual(TP.DEFAULT_PRESETS.length, 5);
});

function makeMockEnv() {
  function createNode(tag) {
    const el = createMockNode(tag, null, { props: { tagName: tag } });
    el._attrs = el.attrs;
    return el;
  }
  const doc = { createElement: (t) => createNode(t), body: createNode('body') };
  const disposed = [];
  function MockTerm() {
    this.cols = 80;
    this.rows = 24;
    this.loadAddon = () => {};
    this.open = () => {};
    this.onData = () => {};
    this.focus = () => {};
    this.write = () => {};
    this.dispose = () => disposed.push(this);
  }
  function MockFit() { this.fit = () => {}; }
  const win = { Terminal: MockTerm, FitAddon: MockFit, SykiPlatform: { isMac: false } };
  return { doc, win, root: createNode('div'), disposed };
}

(async () => {
  {
    const env = makeMockEnv();
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend: { ptyStart: async () => { throw new Error('spawn failed'); } }
    });
    await ctrl.openPane(env.root);
    let err = null;
    try { await ctrl.startSession('shell', '/tmp'); } catch (e) { err = e; }
    assert.ok(err && err.message === 'spawn failed');
    assert.strictEqual(env.disposed.length, 1);
    assert.strictEqual(env.root.children[0].children.length, 0);
    passed++;
    console.log('PASS: startSession disposes Terminal and removes wrap element when backend fails');
  }

  {
    const env = makeMockEnv();
    let approved = false;
    let startCalls = 0;
    let nativeConfirmCalled = false;
    let seenPrompt = '';
    env.win.confirm = () => { nativeConfirmCalled = true; return true; };
    const backend = {
      approvePty: async () => { approved = true; return true; },
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        startCalls++;
        if (!approved) {
          throw new Error('PTY denied by policy (Ask): PTY creation requires explicit user approval');
        }
        return JSON.stringify({ id: explicitId || 'pty-approved-1', preset, dir, label });
      },
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend,
      getLanguage: () => 'en',
      confirm: async (msg) => {
        seenPrompt = msg;
        return true;
      }
    });
    await ctrl.openPane(env.root);
    const s = await ctrl.startSession('shell', '/repo');
    assert.strictEqual(nativeConfirmCalled, false);
    assert.ok(seenPrompt.includes('built-in terminal'));
    assert.ok(!seenPrompt.includes('PTY'));
    assert.strictEqual(approved, true);
    assert.strictEqual(startCalls, 2);
    assert.strictEqual(s.id, 'pty-approved-1');
    passed++;
    console.log('PASS: startSession prompts in-app approval on policy Ask without window.confirm or PTY jargon');
  }

  {
    const env = makeMockEnv();
    let approveCalled = false;
    let nativeConfirmCalled = false;
    env.win.confirm = () => { nativeConfirmCalled = true; return true; };
    const backend = {
      approvePty: async () => { approveCalled = true; return true; },
      ptyStartWithOptions: async () => {
        throw new Error('PTY denied by policy (Ask): PTY creation requires explicit user approval');
      }
    };
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend,
      confirm: async () => false
    });
    await ctrl.openPane(env.root);
    let err = null;
    try { await ctrl.startSession('shell', '/repo'); } catch (e) { err = e; }
    assert.strictEqual(nativeConfirmCalled, false);
    assert.ok(err && err.message.includes('PTY denied by policy'));
    assert.strictEqual(approveCalled, false);
    assert.strictEqual(env.disposed.length, 1);
    passed++;
    console.log('PASS: startSession cancels cleanly without calling approvePty when user declines');
  }

  {
    const env = makeMockEnv();
    let approved = false;
    let nativeConfirmCalled = false;
    env.win.confirm = () => { nativeConfirmCalled = true; return true; };
    const backend = {
      approvePty: async () => { approved = true; return true; },
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        if (!approved) {
          throw new Error('PTY denied by policy (Ask): PTY creation requires explicit user approval');
        }
        return JSON.stringify({ id: explicitId || 'pty-dialog-1', preset, dir, label });
      },
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend, getLanguage: () => 'en' });
    await ctrl.openPane(env.root);
    const startPromise = ctrl.startSession('shell', '/repo');
    await new Promise((r) => setTimeout(r, 0));
    const modal = env.doc.body.children.find((el) => el._attrs['data-terminal-approve-modal'] === 'true');
    assert.ok(modal, 'Expected fallback in-app approval dialog to be mounted');
    const card = modal.children[0];
    const msgEl = card.children[0].children[0];
    assert.ok(!msgEl.textContent.includes('PTY'));
    const allowBtn = card.children[1].children[1];
    allowBtn.onclick();
    const s = await startPromise;
    assert.strictEqual(nativeConfirmCalled, false);
    assert.strictEqual(approved, true);
    assert.strictEqual(s.id, 'pty-dialog-1');
    passed++;
    console.log('PASS: startSession renders fallback in-app approval dialog without window.confirm');
  }

  {
    const env = makeMockEnv();
    let count = 0;
    const backend = {
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        count++;
        return JSON.stringify({ id: explicitId || 'cc-1', preset, dir, label, cliSessionId: 'u1' });
      },
      ptyRecentSessions: async () => [{ id: 'cc-1', preset: 'cc', dir: '/repo', label: 'fix', cliSessionId: 'u1', status: 'closed' }],
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root);
    await ctrl.startSession('cc', '/repo', { label: 'fix' });
    env.win.__onPtyExit('cc-1', 0, '');
    assert.strictEqual(ctrl.hasRunningSession(), false);
    const revived = await ctrl.openOrReviveById('cc-1', env.root);
    assert.strictEqual(revived, true);
    assert.strictEqual(count, 2);
    assert.strictEqual(ctrl.getSessionsMeta().length, 1);
    assert.strictEqual(ctrl.getSessionsMeta()[0].label, 'fix');
    assert.strictEqual(env.disposed.length, 1);
    passed++;
    console.log('PASS: openOrReviveById replaces exited session cleanly without duplicate IDs');
  }

  {
    const env = makeMockEnv();
    const closedIds = [];
    const renamedCalls = [];
    const backend = {
      ptyStartWithOptions: async (explicitId, preset, dir, label) => JSON.stringify({
        id: explicitId || (preset + '-' + (closedIds.length + 1)),
        preset,
        dir,
        label
      }),
      ptyClose: async (id) => { closedIds.push(id); },
      ptyRename: async (id, label) => { renamedCalls.push([id, label]); },
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root);
    const s1 = await ctrl.startSession('cc', '/repo-a', { explicitId: 'cc-1', label: 'alpha' });
    const s2 = await ctrl.startSession('codex', '/repo-b', { explicitId: 'codex-2', label: 'beta' });
    assert.strictEqual(ctrl.getSessionById('missing'), null);
    assert.strictEqual(ctrl.getSessionById(s1.id).dir, '/repo-a');
    assert.strictEqual(ctrl.getSessionById(s2.id).label, 'beta');
    assert.strictEqual(ctrl.beginRenameSession(s1.id), true);
    const floatWrap = env.root.children.find((c) => c.className === 'agent-rename-floating');
    assert.ok(floatWrap, 'floating rename container mounted when tab strip querySelectorAll unavailable');
    const renameInput = floatWrap.children[0];
    renameInput.value = 'gamma';
    let imeEscStopped = 0;
    let imeEscPrevented = 0;
    await renameInput.onkeydown({ key: 'Enter', isComposing: true, stopPropagation() {}, preventDefault() {} });
    await renameInput.onkeydown({ key: 'Enter', keyCode: 229, stopPropagation() {}, preventDefault() {} });
    await renameInput.onkeydown({ key: 'Escape', isComposing: true, stopPropagation() { imeEscStopped++; }, preventDefault() { imeEscPrevented++; } });
    await renameInput.onkeydown({ key: 'Escape', keyCode: 229, stopPropagation() { imeEscStopped++; }, preventDefault() { imeEscPrevented++; } });
    assert.strictEqual(imeEscStopped, 2, 'IME Escape keeps stopPropagation()');
    assert.strictEqual(imeEscPrevented, 0, 'IME Escape does not preventDefault()');
    assert.ok(env.root.children.includes(floatWrap), 'IME Escape does not cancel/remove rename input');
    assert.strictEqual(ctrl.getSessionById(s1.id).label, 'alpha');
    assert.deepStrictEqual(renamedCalls, []);
    await renameInput.onkeydown({ key: 'Enter', stopPropagation() {}, preventDefault() {} });
    assert.strictEqual(ctrl.getSessionById(s1.id).label, 'gamma');
    assert.deepStrictEqual(renamedCalls, [['cc-1', 'gamma']]);
    // Normal Escape cancels inline rename without renaming
    assert.strictEqual(ctrl.beginRenameSession(s2.id), true);
    const floatWrap2 = env.root.children.find((c) => c.className === 'agent-rename-floating');
    assert.ok(floatWrap2, 'floating rename container mounted for s2');
    const renameInput2 = floatWrap2.children[0];
    renameInput2.value = 'should-not-apply';
    let normalEscStopped = false;
    let normalEscPrevented = false;
    await renameInput2.onkeydown({ key: 'Escape', stopPropagation() { normalEscStopped = true; }, preventDefault() { normalEscPrevented = true; } });
    assert.strictEqual(normalEscStopped, true, 'normal Escape stops propagation');
    assert.strictEqual(normalEscPrevented, true, 'normal Escape prevents default');
    assert.strictEqual(env.root.children.includes(floatWrap2), false, 'normal Escape removes floating rename input');
    assert.strictEqual(ctrl.getSessionById(s2.id).label, 'beta', 'normal Escape keeps original session label');
    await ctrl.closeOtherSessions(s2.id);
    assert.deepStrictEqual(closedIds, ['cc-1']);
    assert.strictEqual(ctrl.getSessionsMeta().length, 1);
    assert.strictEqual(ctrl.getSessionsMeta()[0].id, 'codex-2');
    passed++;
    console.log('PASS: getSessionById, beginRenameSession, and closeOtherSessions manage session lookup/rename/closure');
  }

  check('harness helpers parse strict boundaries, update metadata surgically, and build echo-safe prompts', () => {
    const tmpl = TP.formatHarnessTemplate('ja');
    assert.ok(tmpl.includes('## [ ] '));
    assert.ok(tmpl.includes('- 条件・評価軸:'));
    assert.ok(tmpl.trimEnd().endsWith('---'));

    assert.strictEqual(TP.pickCrossModelPreset('cc'), 'codex');
    assert.strictEqual(TP.pickCrossModelPreset('codex'), 'cc');
    assert.strictEqual(TP.pickCrossModelPreset('agy'), 'cc');

    const note = [
      '## [ ] ログインバグ修正',
      '- 条件・評価軸:',
      '  - 空文字のときエラーを返す',
      '  - 既存テストが通る',
      '---',
      'ここは loop に無関係な昼食メモ',
      '## 別件メモ',
      '- 牛乳を買う'
    ].join('\n');

    const cursorInsideTask = note.indexOf('空文字');
    const block = TP.parseHarnessBlock(note, cursorInsideTask);
    assert.strictEqual(block.kind, 'heading');
    assert.strictEqual(block.title, 'ログインバグ修正');
    assert.deepStrictEqual(block.criteria, ['空文字のときエラーを返す', '既存テストが通る']);

    // Echo-safety: prompts must not self-trigger signal parser.
    const makerPrompt = TP.buildMakerPrompt(block, 'go test ./...', 1, 3);
    assert.strictEqual(TP.parseLoopSignal(makerPrompt), null);
    const checkerPrompt = TP.buildCheckerPrompt(block, 'go test ./...', '', 1, 3);
    assert.strictEqual(TP.parseLoopSignal(checkerPrompt), null);

    // Surgical metadata update preserves notes below "---".
    const updated = TP.applyHarnessMetadataUpdate(note, { title: block.title }, {
      makerId: 'cc-1',
      checkerId: 'codex-1',
      isolated: true,
      round: 2,
      maxRounds: 3,
      failedMemory: ['[1回目NG] go test failed'],
      statusText: '2/3 Maker実行中',
      checked: false
    });
    assert.strictEqual(updated.found, true);
    assert.ok(updated.text.includes('ここは loop に無関係な昼食メモ'));
    assert.ok(updated.text.includes('## 別件メモ\n- 牛乳を買う'));
    assert.ok(updated.text.includes('- [1回目NG] go test failed'));
    assert.ok(updated.text.includes('- 進捗: 2/3 Maker実行中'));
    assert.ok(updated.text.includes('syki-pty://cc-1'));

    const finished = TP.applyHarnessMetadataUpdate(updated.text, { makerId: 'cc-1', title: block.title }, {
      statusText: 'PASS (2/3回目で承認済み)',
      checked: true
    });
    assert.ok(finished.text.startsWith('## [x] ログインバグ修正'));
    assert.ok(finished.text.includes('ここは loop に無関係な昼食メモ'));

    const missingReconstruct = TP.applyHarnessMetadataUpdate('Unrelated text\n', { title: 'Lost Task' }, {
      appendIfMissing: true,
      statusText: 'PASS',
      checked: true
    });
    assert.strictEqual(missingReconstruct.found, false);
    assert.strictEqual(missingReconstruct.appended, true);
    assert.ok(missingReconstruct.text.includes('## [x] Lost Task'));

    const cleanOut = TP.stripAnsi('\x1b[32mVERDICT: FAIL\x1b[0m\nREASON: missing nil check\n');
    assert.deepStrictEqual(TP.parseLoopSignal(cleanOut), {
      type: 'verdict',
      verdict: 'FAIL',
      reason: 'missing nil check'
    });
    assert.deepStrictEqual(TP.parseLoopSignal('\nSTAGE_DONE: READY\n'), { type: 'maker_done' });
  });

  {
    // Full Maker -> Checker FAIL -> Maker -> Checker PASS cycle with live instruction update & preserveFocus
    const env = makeMockEnv();
    let termFocusCalls = 0;
    const origTerm = env.win.Terminal;
    env.win.Terminal = function () {
      origTerm.call(this);
      this.focus = () => { termFocusCalls++; };
    };
    const writes = [];
    const loopEvents = [];
    let sessionSeq = 0;
    const backend = {
      ptyPrepareWorktree: async (dir, id) => JSON.stringify({ ok: true, worktreePath: dir + '/.worktrees/' + id, isWorktree: true }),
      ptyDetectGate: async () => 'npm test',
      ptyStartWithOptions: async (explicitId, preset, dir, label) => JSON.stringify({
        id: preset + '-' + (++sessionSeq),
        preset,
        dir,
        label
      }),
      ptyWrite: async (id, b64) => { writes.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') }); },
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend,
      submitDelayMs: 0,
      verdictDebounceMs: 0,
      onLoopStateChanged: (ev) => loopEvents.push(ev)
    });

    const loop = await ctrl.startLoop({
      heading: '## [ ] Fix Parser',
      title: 'Fix Parser',
      criteria: ['Handle empty string']
    }, {
      notePath: '/repo/notes/todo.md',
      noteTabId: 'tab-1',
      workDir: '/repo',
      container: env.root
    });

    assert.strictEqual(termFocusCalls, 0, 'loop must never steal focus from left editor');
    assert.strictEqual(loop.makerPreset, 'cc');
    assert.strictEqual(loop.checkerPreset, 'codex');
    assert.strictEqual(loop.workDir, '/repo/.worktrees/loop-1');
    assert.strictEqual(loop.gateCmd, 'npm test');
    assert.strictEqual(loop.round, 1);

    // Tab strip renders [1/3] badge cleanly inside unnested button.tab-select with sibling button.tab-close
    const mockTabList = env.doc.createElement('div');
    ctrl.renderRightTabs(mockTabList);
    const tabItem = mockTabList.children[0];
    assert.strictEqual(tabItem._attrs.role, 'listitem');
    const selectBtn = tabItem.children.find((c) => c.className === 'tab-select');
    const closeBtn = tabItem.children.find((c) => c.className === 'tab-close');
    assert.ok(selectBtn && String(selectBtn.tagName).toLowerCase() === 'button');
    assert.strictEqual(selectBtn._attrs.role, undefined, 'tab-select must not have role="tab" inside semantic list');
    assert.strictEqual(selectBtn._attrs['aria-selected'], undefined, 'tab-select must not use aria-selected');
    assert.strictEqual(selectBtn._attrs['aria-current'], 'page', 'active tab-select must expose aria-current="page"');
    assert.ok(closeBtn && String(closeBtn.tagName).toLowerCase() === 'button');
    assert.strictEqual(selectBtn.children.some((c) => c.className === 'tab-close'), false, 'close button must not be nested inside tab-select');
    const badgeNode = selectBtn.children.find((c) => c.className === 'tab-loop-badge');
    assert.ok(badgeNode && badgeNode.textContent === '[1/3]');
    const addWrap = mockTabList.children[mockTabList.children.length - 1];
    assert.strictEqual(addWrap._attrs.role, 'listitem', 'agent-tab-add wrapper must have role="listitem"');
    assert.ok(addWrap.children.some((c) => String(c.tagName).toLowerCase() === 'button' && c.className.includes('agent-tab-add')));

    // Live edit criteria while round 1 runs
    ctrl.updateLoopInstructions(loop.id, { title: 'Fix Parser v2', criteria: ['Handle empty string', 'Handle UTF-8'] });

    // Maker completes round 1
    env.win.__onPtyData(loop.makerSessionId, TP.encodeUtf8Base64('\x1b[32mSTAGE_DONE: READY\x1b[0m\r\n'));
    await new Promise((r) => setTimeout(r, 10));

    const midLoop = ctrl.getLoopsMeta()[0];
    assert.strictEqual(midLoop.phase, 'checker');
    assert.ok(midLoop.checkerSessionId && midLoop.checkerSessionId !== midLoop.makerSessionId);

    // Checker fails round 1
    env.win.__onPtyData(midLoop.checkerSessionId, TP.encodeUtf8Base64('VERDICT: FAIL\r\nREASON: UTF-8 BOM failed\r\n'));
    await new Promise((r) => setTimeout(r, 10));

    const round2Loop = ctrl.getLoopsMeta()[0];
    assert.strictEqual(round2Loop.phase, 'maker');
    assert.strictEqual(round2Loop.round, 2);
    assert.deepStrictEqual(round2Loop.failedMemory, ['[1回目NG] UTF-8 BOM failed']);
    const round2Write = writes.filter((w) => w.id === round2Loop.makerSessionId && w.text.includes('[1回目NG] UTF-8 BOM failed'));
    assert.ok(round2Write.length >= 1 && round2Write[0].text.includes('Fix Parser v2'), 'round 2 Maker receives updated instruction and failure memory');

    // Round 2 succeeds
    env.win.__onPtyData(round2Loop.makerSessionId, TP.encodeUtf8Base64('\nSTAGE_DONE: READY\n'));
    await new Promise((r) => setTimeout(r, 10));
    env.win.__onPtyData(ctrl.getLoopsMeta()[0].checkerSessionId, TP.encodeUtf8Base64('\nVERDICT: PASS\n'));
    await new Promise((r) => setTimeout(r, 10));

    const finalLoop = ctrl.getLoopsMeta()[0];
    assert.strictEqual(finalLoop.phase, 'done');
    assert.strictEqual(finalLoop.checked, true);
    assert.strictEqual(termFocusCalls, 0);

    // Two-stage stopLoop test (safe stop + immediate ESC+Ctrl+C interrupt)
    const loop2 = await ctrl.startLoop({ heading: '## [ ] Task 2', title: 'Task 2', criteria: [] }, {
      workDir: '/repo',
      skipWorktree: true,
      container: env.root
    });
    assert.strictEqual(ctrl.stopLoop(loop2.id, false), true);
    assert.strictEqual(ctrl.getLoopForSession(loop2.makerSessionId).stopRequested, true);
    assert.strictEqual(ctrl.stopLoop(loop2.id, true), true);
    assert.strictEqual(ctrl.getLoopForSession(loop2.makerSessionId).phase, 'stopped');
    assert.ok(writes.some((w) => w.id === loop2.makerSessionId && w.text === '\x1b\x03'));

    // Idle memory release: stopping/finishing frees loop buffers and trimIdleMemory prunes finished loops
    ctrl.trimIdleMemory();
    assert.strictEqual(ctrl.getLoopsMeta().length, 0, 'trimIdleMemory prunes finished/stopped loops');

    passed++;
    console.log('PASS: harness loop state machine executes Maker/Checker rounds, failure memory, live updates, preserveFocus, and 2-stage stop');
  }

  {
    // Startup/idle low-memory & Go { dir, isolated } worktree compatibility + zero-copy workspace bridge
    const env = makeMockEnv();
    let seq = 0;
    const backend = {
      ptyPrepareWorktree: async (dir, id) => JSON.stringify({ dir: dir + '/.wt/' + id, isolated: true }),
      ptyDetectGate: async () => 'go test ./...',
      ptyStartWithOptions: async (explicitId, preset, dir, label) => JSON.stringify({ id: preset + '-' + (++seq), preset, dir, label }),
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend, submitDelayMs: 0, verdictDebounceMs: 0 });
    await ctrl.openPane(env.root, { skipLauncher: true });
    const plainSess = await ctrl.startSession('cc', '/repo', { preserveFocus: true });
    // Non-loop PTY output must bypass loop ANSI stripping / buffering
    env.win.__onPtyData(plainSess.id, TP.encodeUtf8Base64('ordinary terminal output without loop\r\n'));
    assert.strictEqual(ctrl.getLoopsMeta().length, 0);

    const loop = await ctrl.startLoop({ heading: '## [ ] Go Wt', title: 'Go Wt', criteria: ['pass'] }, {
      workDir: '/repo',
      container: env.root
    });
    assert.strictEqual(loop.workDir, '/repo/.wt/' + loop.id, 'accepts Go ptyWorktreeResult { dir, isolated } JSON');
    assert.strictEqual(loop.worktreePath, '/repo/.wt/' + loop.id);

    // Non-loop session output must not touch loop step buffers; loop stop releases them
    ctrl.stopLoop(loop.id, true);
    ctrl.trimIdleMemory();
    assert.strictEqual(ctrl.getLoopsMeta().length, 0);

    let valueReads = 0;
    let rawText = 'hello world\nsecond line';
    const mockEditor = {
      selectionStart: 7,
      selectionEnd: 7,
      scrollTop: 0,
      get value() {
        valueReads++;
        return rawText;
      },
      set value(v) {
        rawText = v;
      },
      focus() {},
      setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
      addEventListener() {}
    };
    const mockCtxStart = { classList: createMockClassList() };
    const mockCtxStop = { classList: createMockClassList() };
    const bridgeDoc = {
      getElementById(id) {
        if (id === 'ctx-harness-start') return mockCtxStart;
        if (id === 'ctx-harness-stop') return mockCtxStop;
        return null;
      },
      addEventListener() {}
    };
    const bridge = TP.createWorkspaceBridge({
      doc: bridgeDoc,
      win: env.win,
      editorEl: mockEditor,
      getController: () => ctrl,
      ensureController: () => ctrl,
      getActiveTab: () => ({ id: 'tab-1', path: '', content: rawText })
    });
    const selEmpty = bridge.captureEditorSelection();
    assert.strictEqual(selEmpty.text, '');
    bridge.syncHarnessContextMenuItems();
    assert.strictEqual(valueReads, 0, 'caret movement and idle right-click must NOT read editor.value');

    mockEditor.selectionStart = 0;
    mockEditor.selectionEnd = 5;
    const selRange = bridge.captureEditorSelection();
    assert.strictEqual(selRange.text, 'hello');
    assert.strictEqual(valueReads, 1);

    bridge.trimIdleMemory();
    mockEditor.selectionStart = 2;
    mockEditor.selectionEnd = 2;
    assert.strictEqual(bridge.getLeftNoteSelectionOrLine(), 'hello world');

    // Regression: Ctrl+Click on non-PTY link on the same line must not be intercepted
    const lineEditor = {
      value: '[#cc-1](syki-pty://cc-1) see src/app.js:10',
      selectionStart: 0
    };
    lineEditor.selectionStart = 2; // inside [#cc-1]
    assert.strictEqual(bridge.handleEditorClick(lineEditor, { ctrlKey: true }), true);
    lineEditor.selectionStart = lineEditor.value.indexOf('app.js'); // on src/app.js:10
    assert.strictEqual(bridge.handleEditorClick(lineEditor, { ctrlKey: true }), false);

    // Regression: available preset discovery without Claude Code (codex + agy only)
    assert.strictEqual(TP.pickCrossModelPreset('agy', ['codex', 'agy', 'shell']), 'codex');
    assert.strictEqual(TP.pickCrossModelPreset('codex', ['codex', 'agy', 'shell']), 'agy');
    assert.strictEqual(TP.pickCrossModelPreset('agy', ['agy', 'shell']), 'agy');

    {
      const env2 = makeMockEnv();
      const startedPresets = [];
      const ctrl2 = TP.createController({
        doc: env2.doc,
        win: env2.win,
        submitDelayMs: 0,
        startupReadyDelayMs: 0,
        getDefaultAgent: () => 'agy',
        backend: {
          ptyAvailablePresets: async () => JSON.stringify(['codex', 'agy', 'shell']),
          ptyPrepareWorktree: async (dir) => JSON.stringify({ ok: true, worktreePath: dir, isWorktree: false }),
          ptyDetectGate: async () => 'npm test',
          ptyStartWithOptions: async (_eid, preset, dir) => {
            startedPresets.push(preset);
            return JSON.stringify({ id: preset + '-1', preset, dir });
          },
          ptyWrite: async () => {},
          ptyResize: async () => {}
        }
      });
      const resolved = await ctrl2.resolvePreferredAgentPreset();
      assert.strictEqual(resolved, 'agy', 'must auto-select agy when claude is not installed');
      const loop2 = await ctrl2.startLoop({ heading: '## [ ] Agy task', title: 'Agy task', criteria: [] }, {
        workDir: '/repo',
        container: env2.root
      });
      assert.strictEqual(loop2.makerPreset, 'agy');
      assert.strictEqual(loop2.checkerPreset, 'codex');
      assert.strictEqual(startedPresets[0], 'agy');
    }

    // Regression: renderRightTabs must not assign to getter-only HTMLElement.dataset
    {
      const envGetter = makeMockEnv();
      const origCreate = envGetter.doc.createElement;
      envGetter.doc.createElement = (tag) => {
        const el = origCreate(tag);
        const ds = {};
        Object.defineProperty(el, 'dataset', { get: () => ds });
        return el;
      };
      const ctrlG = TP.createController({
        doc: envGetter.doc,
        win: envGetter.win,
        submitDelayMs: 0,
        startupReadyDelayMs: 0,
        backend: {
          ptyStartWithOptions: async (_e, preset, dir) => JSON.stringify({ id: 'agy-g1', preset, dir }),
          ptyWrite: async () => {},
          ptyResize: async () => {}
        }
      });
      await ctrlG.openPane(envGetter.root, { skipLauncher: true });
      await ctrlG.startSession('agy', '/repo', { preserveFocus: true });
      const tabList = envGetter.doc.createElement('ul');
      ctrlG.renderRightTabs(tabList);
      assert.strictEqual(tabList.children[0].dataset.agentSessionId, 'agy-g1');
    }

    passed++;
    console.log('PASS: zero-copy bridge selection, idle right-click fast-bail, non-loop PTY bypass, and trimIdleMemory cleanup');
  }

  // Test: interactive CLI idle prompt-return auto-nudges once and transitions on second idle
  {
    const envIdle = makeMockEnv();
    const writesIdle = [];
    let spawnSeq = 0;
    const ctrlIdle = TP.createController({
      win: envIdle.win,
      doc: envIdle.doc,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      verdictDebounceMs: 0,
      idleTurnMs: 25,
      getDefaultAgent: () => 'agy',
      backend: {
        ptyAvailablePresets: async () => JSON.stringify(['agy', 'codex']),
        ptyPrepareWorktree: async (dir) => JSON.stringify({ ok: true, worktreePath: dir, isWorktree: false }),
        ptyDetectGate: async () => 'echo ok',
        ptyStartWithOptions: async (_eid, preset, dir) => JSON.stringify({ id: `${preset}-idle-${++spawnSeq}`, preset, dir }),
        ptyWrite: async (id, b64) => {
          writesIdle.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') });
        },
        ptyResize: async () => {},
        ptyClose: async () => {}
      }
    });
    await ctrlIdle.openPane(envIdle.root, { skipLauncher: true });
    const loop = await ctrlIdle.startLoop({
      heading: '## [ ] Idle fallback test',
      title: 'Idle fallback test',
      criteria: []
    }, {
      workDir: '/repo',
      container: envIdle.root,
      maxRounds: 2
    });
    assert.strictEqual(loop.phase, 'maker');
    const makerId = loop.makerSessionId;
    const writesBeforeNudge = writesIdle.length;

    const filler = '確認結果: 作業ツリーはクリーンでテストもすべて通過しています。実装すべき具体的なタスク内容をご指示ください。\n';
    envIdle.win.__onPtyData(makerId, Buffer.from(filler + '> Auto mode: edits & safe commands auto-approved\n? for shortcuts\n', 'utf8').toString('base64'));
    await new Promise((r) => setTimeout(r, 60));

    // 1st idle: auto-nudged once, still in maker phase
    let snap = ctrlIdle.getLoopsMeta()[0];
    assert.strictEqual(snap.phase, 'maker');
    assert.ok(writesIdle.length > writesBeforeNudge, 'expected auto-nudge write on first idle');
    assert.ok(writesIdle.slice(writesBeforeNudge).some((w) => w.id === makerId && w.text.includes('まだ終了マーカーがありません')));

    // 2nd idle without STAGE_DONE: READY -> proceeds to checker
    envIdle.win.__onPtyData(makerId, Buffer.from(filler + '? for shortcuts\n', 'utf8').toString('base64'));
    await new Promise((r) => setTimeout(r, 60));
    snap = ctrlIdle.getLoopsMeta()[0];
    assert.strictEqual(snap.phase, 'checker');
    assert.ok(snap.checkerSessionId, 'expected checker session started on second idle');

    // Checker finishes with VERDICT: PASS
    envIdle.win.__onPtyData(snap.checkerSessionId, Buffer.from('VERDICT: PASS\n', 'utf8').toString('base64'));
    await new Promise((r) => setTimeout(r, 20));
    snap = ctrlIdle.getLoopsMeta()[0];
    assert.strictEqual(snap.phase, 'done');

    passed++;
    console.log('PASS: interactive CLI idle prompt-return auto-nudges once and proceeds to checker');
  }

  // Test: starting loop from plain line or - [ ] bullet promotes it in-place with progress tracking
  {
    const envProm = makeMockEnv();
    let bridgeRef = null;
    const ctrlProm = TP.createController({
      doc: envProm.doc,
      win: envProm.win,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      getDefaultAgent: () => 'agy',
      onLoopStateChanged: (loop) => {
        if (bridgeRef) bridgeRef.handleLoopStateChanged(loop);
      },
      backend: {
        ptyAvailablePresets: async () => JSON.stringify(['agy', 'codex']),
        ptyPrepareWorktree: async (dir) => JSON.stringify({ ok: true, worktreePath: dir, isWorktree: false }),
        ptyDetectGate: async () => 'npm test',
        ptyStartWithOptions: async (_e, preset, dir) => JSON.stringify({ id: `${preset}-p1`, preset, dir }),
        ptyWrite: async () => {},
        ptyResize: async () => {}
      }
    });
    const ctxHandlers = {};
    const makeBtn = (id) => ({
      id,
      classList: createMockClassList(),
      addEventListener(ev, fn) { ctxHandlers[id + ':' + ev] = fn; }
    });
    const startBtn = makeBtn('ctx-harness-start');
    const promDoc = {
      getElementById: (id) => (id === 'ctx-harness-start' ? startBtn : null),
      addEventListener() {}
    };
    let noteText = '# Notes\n- [ ] fix bug\nbottom line';
    const tabObj = { id: 't-prom', path: '', content: noteText };
    const promEd = {
      get value() { return noteText; },
      set value(v) { noteText = v; },
      selectionStart: noteText.indexOf('fix bug'),
      selectionEnd: noteText.indexOf('fix bug'),
      scrollTop: 0,
      setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
    };
    bridgeRef = TP.createWorkspaceBridge({
      doc: promDoc,
      win: envProm.win,
      editorEl: promEd,
      secondaryAgentPane: envProm.root,
      getController: () => ctrlProm,
      ensureController: () => ctrlProm,
      getActiveTab: () => tabObj,
      getTab: (id) => (id === 't-prom' ? tabObj : null),
      getTabs: () => [tabObj],
      getActiveTabId: () => 't-prom',
      getLanguage: () => 'ja',
      onTabTextReplaced: (tab, res) => { tab.content = res.text; }
    });
    await startBtn.onclick();
    assert.ok(noteText.includes('## [ ] fix bug'), 'expected in-place ## [ ] heading promotion');
    assert.ok(noteText.includes('- 進捗: 1/3 実行中 (agy)'), 'expected live progress tracking line');
    assert.strictEqual((noteText.match(/fix bug/g) || []).length, 1, 'must not duplicate task block');
    assert.ok(noteText.indexOf('## [ ] fix bug') < noteText.indexOf('bottom line'), 'must replace in-place, not append to bottom');

    passed++;
    console.log('PASS: plain/bullet task promotes in-place to tracked harness block on loop start');
  }

  // Test: irregular scenarios (duplicate titles, working indicator guard, checker crash, IME defer, prompt cap)
  {
    // 1. Duplicate title: prefer unchecked block over completed block
    const dupNote = '## [x] Same Task\n- 進捗: PASS\n---\n\n## [ ] Same Task\n- 進捗: 未着手\n---';
    const updated = TP.applyHarnessMetadataUpdate(dupNote, { title: 'Same Task' }, {
      statusText: '1/3 Maker実行中 (agy)',
      makerId: 'agy-dup'
    });
    assert.ok(updated.text.startsWith('## [x] Same Task\n- 進捗: PASS'), 'completed block must remain untouched');
    assert.ok(updated.text.includes('## [ ] Same Task\n- ゲート(検証): 自動\n- 体制: 実装[#agy-dup]'), 'unchecked block must be updated');

    // 2. Prompt length cap for Codex safety
    const longPrompt = TP.buildCheckerPrompt(
      { title: 'Long Task', criteria: ['c1', 'c2'] },
      'npm test',
      'line\n'.repeat(500),
      1,
      3
    );
    assert.ok(longPrompt.length <= 920, 'checker prompt must stay compact (got ' + longPrompt.length + ')');

    // 3. Working indicator guard + Checker non-zero exit + IME defer
    const envIrr = makeMockEnv();
    const writesIrr = [];
    let isComposing = true;
    let spawnIrr = 0;
    let bridgeIrr = null;
    const ctrlIrr = TP.createController({
      doc: envIrr.doc,
      win: envIrr.win,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      idleTurnMs: 25,
      getDefaultAgent: () => 'agy',
      onLoopStateChanged: (loop) => {
        if (bridgeIrr) bridgeIrr.handleLoopStateChanged(loop);
      },
      backend: {
        ptyAvailablePresets: async () => JSON.stringify(['agy', 'codex']),
        ptyPrepareWorktree: async (dir) => JSON.stringify({ ok: true, worktreePath: dir, isWorktree: false }),
        ptyDetectGate: async () => 'npm test',
        ptyStartWithOptions: async (_e, preset, dir) => JSON.stringify({ id: `${preset}-irr-${++spawnIrr}`, preset, dir }),
        ptyWrite: async (id, b64) => {
          writesIrr.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') });
        },
        ptyResize: async () => {}
      }
    });
    let irrNote = '## [ ] Irr Task\n- 進捗: 未着手\n---';
    const irrTab = { id: 't-irr', path: '', content: irrNote };
    const irrEd = {
      get value() { return irrNote; },
      set value(v) { irrNote = v; },
      selectionStart: 0,
      selectionEnd: 0,
      scrollTop: 0,
      setSelectionRange() {}
    };
    bridgeIrr = TP.createWorkspaceBridge({
      doc: envIrr.doc,
      win: envIrr.win,
      editorEl: irrEd,
      secondaryAgentPane: envIrr.root,
      getController: () => ctrlIrr,
      ensureController: () => ctrlIrr,
      getActiveTab: () => irrTab,
      getTab: (id) => (id === 't-irr' ? irrTab : null),
      getTabs: () => [irrTab],
      getActiveTabId: () => 't-irr',
      getIsComposing: () => isComposing,
      onTabTextReplaced: (tab, res) => { tab.content = res.text; }
    });
    await ctrlIrr.openPane(envIrr.root, { skipLauncher: true });
    const loopIrr = await ctrlIrr.startLoop({ heading: '## [ ] Irr Task', title: 'Irr Task', criteria: [] }, {
      workDir: '/repo',
      noteTabId: 't-irr',
      container: envIrr.root
    });
    // During IME composition, note must not be mutated yet
    assert.ok(irrNote.includes('- 進捗: 未着手'), 'must defer note mutation while IME composing');
    isComposing = false;
    bridgeIrr.flushPendingLoopNoteSyncs();
    assert.ok(irrNote.includes('- 進捗: 1/3 実行中 (agy)'), 'must flush deferred sync after IME commit');

    // Working indicator in tail must NOT trigger idle nudge
    const writesBeforeWork = writesIrr.length;
    envIrr.win.__onPtyData(loopIrr.makerSessionId, Buffer.from('x'.repeat(100) + '\nWorking...\n>\nesc to cancel\n', 'utf8').toString('base64'));
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(writesIrr.length, writesBeforeWork, 'Working.../esc to cancel must suppress idle nudge');

    // Maker completes -> Checker starts -> Checker crashes (exit 1) -> loop must fail cleanly without hanging
    envIrr.win.__onPtyData(loopIrr.makerSessionId, Buffer.from('\nSTAGE_DONE: READY\n', 'utf8').toString('base64'));
    await new Promise((r) => setTimeout(r, 20));
    const midSnap = ctrlIrr.getLoopsMeta()[0];
    assert.strictEqual(midSnap.phase, 'checker');
    envIrr.win.__onPtyExit(midSnap.checkerSessionId, 1, 'crash');
    const endSnap = ctrlIrr.getLoopsMeta()[0];
    assert.strictEqual(endSnap.phase, 'failed');
    assert.ok(endSnap.statusText.includes('1'));
    assert.ok(irrNote.includes('検証が判定前に終了しました (終了コード 1)'));

    passed++;
    console.log('PASS: irregular scenarios (duplicate title, prompt cap, working guard, IME defer, checker crash)');

    // 4. Cursor-positioning CSI sequences must preserve line breaks for VERDICT/STAGE_DONE detection
    const tuiOut = TP.stripAnsi('差分を確認し、テスト成功を確認しました。\x1b[20;1HVERDICT: PASS\x1b[21;1HWorked for 10s');
    const tuiSig = TP.parseLoopSignal(tuiOut);
    assert.ok(tuiSig && tuiSig.type === 'verdict' && tuiSig.verdict === 'PASS', 'expected VERDICT: PASS after cursor move');

    // 5. Impossible preset combo: only shell installed -> startLoop fails cleanly with message
    const envNoAi = makeMockEnv();
    const ctrlNoAi = TP.createController({
      doc: envNoAi.doc,
      win: envNoAi.win,
      backend: {
        ptyAvailablePresets: async () => JSON.stringify(['shell']),
        ptyStartWithOptions: async () => { throw new Error('must not spawn shell for loop'); }
      }
    });
    const noAiRes = await ctrlNoAi.startLoop({ title: 'Test', criteria: [] }, { workDir: '/repo' });
    assert.strictEqual(noAiRes.phase, 'failed');
    assert.ok(noAiRes.statusText.includes('AI エージェント'));

    passed++;
    console.log('PASS: TUI cursor-move verdict detection and no-AI-preset error guard');

    // 6. Default verdictDebounceMs waits past 350ms so streamed REASON lines are not truncated mid-sentence
    const envStream = makeMockEnv();
    let seqStream = 0;
    const streamBackend = {
      ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
      ptyPrepareWorktree: async (dir, id) => JSON.stringify({ ok: true, worktreePath: dir + '/.worktrees/' + id, isWorktree: true }),
      ptyDetectGate: async () => 'npm test',
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        seqStream += 1;
        return JSON.stringify({ id: 'pty-stream-' + seqStream, preset, dir, label });
      },
      ptyWrite: async () => {},
      ptyResize: async () => {},
      ptyKill: async () => {}
    };
    const ctrlStream = TP.createController({ doc: envStream.doc, win: envStream.win, backend: streamBackend, submitDelayMs: 0 });
    const streamLoop = await ctrlStream.startLoop({ title: 'StreamReason', criteria: [] }, { workDir: '/repo', container: envStream.root });
    await new Promise((r) => setTimeout(r, 10));
    envStream.win.__onPtyData(streamLoop.makerSessionId, TP.encodeUtf8Base64('\nSTAGE_DONE: READY\n'));
    await new Promise((r) => setTimeout(r, 20));
    const midStream = ctrlStream.getLoopsMeta()[0];
    assert.strictEqual(midStream.phase, 'checker', 'expected checker phase, got ' + midStream.phase + ' status=' + midStream.statusText);
    const checkerIdStream = midStream.checkerSessionId;
    assert.ok(checkerIdStream, 'expected checkerSessionId');
    envStream.win.__onPtyData(checkerIdStream, TP.encodeUtf8Base64('\nVERDICT: FAIL\nREASON: TestFoo'));
    await new Promise((r) => setTimeout(r, 350));
    envStream.win.__onPtyData(checkerIdStream, TP.encodeUtf8Base64(' (app_slot.go) failed\n'));
    await new Promise((r) => setTimeout(r, 1550));
    const afterStream = ctrlStream.getLoopsMeta()[0];
    assert.strictEqual(afterStream.round, 2, 'expected round 2, got phase=' + afterStream.phase + ' status=' + afterStream.statusText);
    assert.strictEqual(afterStream.failedMemory[0], '[1回目NG] TestFoo (app_slot.go) failed');

    const makerPromptText = TP.buildMakerPrompt({ title: 'T', criteria: ['C'] }, 'go test ./...', 1, 3);
    assert.ok(makerPromptText.includes('-run 等で通るテストだけに絞って成功扱いにしない'));
    assert.ok(!/STAGE_DONE:\s*READY/i.test(makerPromptText), 'maker prompt must remain echo-safe');
    const checkerPromptText = TP.buildCheckerPrompt({ title: 'T', criteria: ['C'] }, 'go test ./...', 'out', 1, 3);
    assert.ok(checkerPromptText.includes('失敗したテスト名/ファイル名と原因の1行要約'));

    passed++;
    console.log('PASS: streamed REASON survives chunk delay and prompts enforce strict test reporting');
  }

  // Test: workspaceBridge listLoops / startHarnessLoop / stopHarnessLoop (RPC loop bridge)
  {
    const envRpc = makeMockEnv();
    let seqRpc = 0;
    const ctrlRpc = TP.createController({
      doc: envRpc.doc,
      win: envRpc.win,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      backend: {
        ptyAvailablePresets: async () => JSON.stringify(['agy', 'codex']),
        ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
        ptyDetectGate: async () => 'go test ./...',
        ptyStartWithOptions: async (_e, preset, dir) => JSON.stringify({ id: `${preset}-rpc-${++seqRpc}`, preset, dir }),
        ptyWrite: async () => {},
        ptyResize: async () => {}
      }
    });
    const noteRpc = '## [ ] RPC Loop Task\n- 条件・評価軸:\n  - keep tests green\n- 進捗: 未着手\n---';
    const tabRpc = { id: 'tab-rpc-1', path: '/repo/note.md', content: noteRpc };
    const bridgeRpc = TP.createWorkspaceBridge({
      doc: envRpc.doc,
      win: envRpc.win,
      editorEl: { value: '', selectionStart: 0, selectionEnd: 0 },
      secondaryAgentPane: envRpc.root,
      getController: () => ctrlRpc,
      ensureController: () => ctrlRpc,
      getActiveTab: () => null,
      getTab: (id) => (id === 'tab-rpc-1' ? tabRpc : null),
      getTabs: () => [tabRpc],
      getActiveTabId: () => 'other-tab',
      onTabTextReplaced: (tab, res) => { tab.content = res.text; }
    });
    assert.deepStrictEqual(bridgeRpc.listLoops(), []);
    const started = await bridgeRpc.startHarnessLoop({ tabId: 'tab-rpc-1', line: 1 });
    assert.strictEqual(started.title, 'RPC Loop Task');
    assert.strictEqual(started.phase, 'maker');
    assert.strictEqual(bridgeRpc.listLoops().length, 1);

    const stopRes = bridgeRpc.stopHarnessLoop(started.id, true);
    assert.strictEqual(stopRes.ok, true);
    assert.strictEqual(stopRes.stopped, true);
    assert.strictEqual(bridgeRpc.listLoops()[0].phase, 'stopped');

    let missingErr = null;
    try {
      await bridgeRpc.startHarnessLoop({ tabId: 'tab-missing' });
    } catch (e) {
      missingErr = e;
    }
    assert.ok(missingErr && missingErr.message.includes('no such tab'), 'expected no such tab error');

    passed++;
    console.log('PASS: workspaceBridge harness loop RPC methods (list/start/stop)');
  }

  // Test: terminal copy/paste keyboard shortcuts and context menu actions
  {
    const envCp = makeMockEnv();
    const copied = [];
    const ptyWrites = [];
    let clipboardText = 'hello pasted';
    let selText = 'selected terminal text';
    let keyHandler = null;

    const BaseTerm = envCp.win.Terminal;
    envCp.win.Terminal = function () {
      const t = new BaseTerm();
      t.hasSelection = () => !!selText;
      t.getSelection = () => selText;
      t.attachCustomKeyEventHandler = (fn) => { keyHandler = fn; };
      return t;
    };
    envCp.win.navigator = {
      clipboard: {
        writeText: async (txt) => { copied.push(txt); },
        readText: async () => clipboardText
      }
    };

    const menuItems = {};
    const makeMenuItem = () => ({
      classList: createMockClassList(),
      onclick: null
    });
    menuItems['agent-ctx-copy'] = makeMenuItem();
    menuItems['agent-ctx-paste'] = makeMenuItem();
    const origGetById = envCp.doc.getElementById;
    envCp.doc.getElementById = (id) => menuItems[id] || (typeof origGetById === 'function' ? origGetById(id) : null);

    const backend = {
      ptyStartWithOptions: async (id, preset, dir) => JSON.stringify({ id: id || 'cc-cp', title: 'cc', preset, dir }),
      ptyClose: async () => {},
      ptyRename: async () => {},
      ptyWrite: async (id, b64) => { ptyWrites.push([id, Buffer.from(b64, 'base64').toString('utf8')]); },
      ptyResize: async () => {}
    };

    const ctrlCp = TP.createController({
      doc: envCp.doc,
      win: envCp.win,
      backend,
      copyTextToClipboard: async (txt) => { copied.push(txt); return true; }
    });
    await ctrlCp.openPane(envCp.root);
    const sCp = await ctrlCp.startSession('cc', '/repo', { explicitId: 'cc-cp' });
    assert.strictEqual(typeof keyHandler, 'function');

    // Ctrl+C with selection copies and consumes key (does not send SIGINT)
    assert.strictEqual(keyHandler({ type: 'keydown', key: 'c', ctrlKey: true }), false);
    // Ctrl+C without selection passes through for SIGINT
    selText = '';
    assert.strictEqual(keyHandler({ type: 'keydown', key: 'c', ctrlKey: true }), true);
    // Ctrl+Shift+C with selection copies and consumes key
    selText = 'shift copied';
    assert.strictEqual(keyHandler({ type: 'keydown', key: 'C', ctrlKey: true, shiftKey: true }), false);
    // Ctrl+V and Ctrl+Shift+V paste via bracketedPaste
    assert.strictEqual(keyHandler({ type: 'keydown', key: 'v', ctrlKey: true, preventDefault() {} }), false);
    assert.strictEqual(keyHandler({ type: 'keydown', key: 'V', ctrlKey: true, shiftKey: true, preventDefault() {} }), false);
    await new Promise((r) => setTimeout(r, 10));

    assert.deepStrictEqual(copied, ['selected terminal text', 'shift copied']);
    assert.strictEqual(ptyWrites.length, 2);
    assert.strictEqual(ptyWrites[0][0], sCp.id);
    assert.strictEqual(ptyWrites[0][1], '\x1b[200~hello pasted\x1b[201~');

    // Context menu sync + copy/paste clicks
    const agentMenuEl = makeMenuItem();
    const bridgeCp = TP.createWorkspaceBridge({
      doc: envCp.doc,
      win: envCp.win,
      editorEl: { value: '', selectionStart: 0, selectionEnd: 0 },
      secondaryAgentPane: envCp.root,
      agentTabContextMenu: agentMenuEl,
      getController: () => ctrlCp,
      ensureController: () => ctrlCp,
      copyTextToClipboard: async (txt) => { copied.push(txt); return true; },
      hideAllContextMenus: () => {}
    });

    selText = '';
    bridgeCp.openAgentTabContextMenu({
      clientX: 10,
      clientY: 20,
      target: { closest: (sel) => (sel.includes('#secondary-agent-pane') ? envCp.root : null) }
    }, () => {});
    assert.strictEqual(menuItems['agent-ctx-copy'].classList.contains('disabled'), true);
    assert.strictEqual(menuItems['agent-ctx-paste'].classList.contains('disabled'), false);

    selText = 'ctx copied';
    bridgeCp.openAgentTabContextMenu({
      clientX: 10,
      clientY: 20,
      target: { closest: (sel) => (sel.includes('#secondary-agent-pane') ? envCp.root : null) }
    }, () => {});
    assert.strictEqual(menuItems['agent-ctx-copy'].classList.contains('disabled'), false);

    await menuItems['agent-ctx-copy'].onclick();
    clipboardText = 'ctx pasted';
    await menuItems['agent-ctx-paste'].onclick();
    assert.strictEqual(copied[copied.length - 1], 'ctx copied');
    assert.strictEqual(ptyWrites[ptyWrites.length - 1][1], '\x1b[200~ctx pasted\x1b[201~');

    passed++;
    console.log('PASS: agent pane copy/paste keyboard shortcuts and context menu actions');
  }

  // Test: host exit shortcuts release from xterm custom key handler & ensureTerminalDescribedBy before term.focus
  {
    const envExit = makeMockEnv();
    const callOrder = [];
    let keyHandlerDefault = null;
    const origTermCtor = envExit.win.Terminal;
    envExit.win.Terminal = function (opts) {
      const t = new origTermCtor(opts);
      const origOpen = t.open.bind(t);
      const origFocus = t.focus.bind(t);
      t.open = (el) => {
        callOrder.push('open');
        return origOpen(el);
      };
      t.focus = () => {
        callOrder.push('focus');
        return origFocus();
      };
      t.hasSelection = () => false;
      t.attachCustomKeyEventHandler = (fn) => { keyHandlerDefault = fn; };
      return t;
    };
    envExit.win.A11y = {
      ensureTerminalDescribedBy(docArg, rootArg) {
        callOrder.push('ensureTerminalDescribedBy');
        assert.strictEqual(docArg, envExit.doc);
        assert.ok(rootArg, 'ensureTerminalDescribedBy should receive the terminal wrapper element');
      }
    };

    const backendExit = {
      ptyStartWithOptions: async (id, preset, dir) => JSON.stringify({ id: id || 'cc-exit', title: 'cc', preset, dir }),
      ptyClose: async () => {},
      ptyRename: async () => {},
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };

    // Default fallback (no shouldPassKeyToHost): F6, Shift+F6, Ctrl/Cmd+Alt+T, Ctrl/Cmd+1 return false
    const ctrlDefault = TP.createController({
      doc: envExit.doc,
      win: envExit.win,
      backend: backendExit
    });
    await ctrlDefault.openPane(envExit.root);
    await ctrlDefault.startSession('cc', '/repo', { explicitId: 'cc-exit' });
    assert.strictEqual(typeof keyHandlerDefault, 'function');
    assert.ok(
      callOrder.indexOf('open') !== -1 &&
      callOrder.indexOf('ensureTerminalDescribedBy') > callOrder.indexOf('open') &&
      callOrder.indexOf('ensureTerminalDescribedBy') < callOrder.indexOf('focus'),
      'ensureTerminalDescribedBy should run after term.open and before term.focus: ' + JSON.stringify(callOrder)
    );

    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: 'F6', code: 'F6' }), false);
    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: 'F6', code: 'F6', shiftKey: true }), false);
    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: 't', code: 'KeyT', ctrlKey: true, altKey: true }), false);
    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: 't', code: 'KeyT', metaKey: true, altKey: true }), false);
    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: '1', code: 'Digit1', ctrlKey: true }), false);
    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: '1', code: 'Digit1', metaKey: true }), false);

    // Terminal input keys stay handled by xterm.js
    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: 'Tab', code: 'Tab' }), true);
    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: 'Tab', code: 'Tab', shiftKey: true }), true);
    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: 'Escape', code: 'Escape' }), true);
    assert.strictEqual(keyHandlerDefault({ type: 'keydown', key: 'c', code: 'KeyC', ctrlKey: true }), true);

    // Custom focusChrome via shouldPassKeyToHost releases custom chord and frees plain F6 for PTY apps
    let keyHandlerCustom = null;
    envExit.win.Terminal = function (opts) {
      const t = new origTermCtor(opts);
      t.hasSelection = () => false;
      t.attachCustomKeyEventHandler = (fn) => { keyHandlerCustom = fn; };
      return t;
    };
    const ctrlCustom = TP.createController({
      doc: envExit.doc,
      win: envExit.win,
      backend: backendExit,
      shouldPassKeyToHost: (e) => Boolean(e && e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'F6' || e.code === 'F6'))
    });
    await ctrlCustom.openPane(envExit.root);
    await ctrlCustom.startSession('cc', '/repo', { explicitId: 'cc-exit-custom' });
    assert.strictEqual(typeof keyHandlerCustom, 'function');
    assert.strictEqual(keyHandlerCustom({ type: 'keydown', key: 'F6', code: 'F6', altKey: true }), false);
    assert.strictEqual(keyHandlerCustom({ type: 'keydown', key: 'F6', code: 'F6', altKey: true, shiftKey: true }), false);
    assert.strictEqual(keyHandlerCustom({ type: 'keydown', key: 'F6', code: 'F6' }), true);
    assert.strictEqual(keyHandlerCustom({ type: 'keydown', key: 't', code: 'KeyT', ctrlKey: true, altKey: true }), false);
    assert.strictEqual(keyHandlerCustom({ type: 'keydown', key: '1', code: 'Digit1', ctrlKey: true }), false);
    assert.strictEqual(keyHandlerCustom({ type: 'keydown', key: 'Tab', code: 'Tab' }), true);
    assert.strictEqual(keyHandlerCustom({ type: 'keydown', key: 'Escape', code: 'Escape' }), true);

    passed++;
    console.log('PASS: agent terminal releases host exit shortcuts and wires aria-describedby before focus');
  }

  // Test: incremental PTY decoding & scanning (split CSI/OSC, unterminated OSC bound, split UTF-8, split signals, round reset)
  {
    const envInc = makeMockEnv();
    let seqInc = 0;
    const incBackend = {
      ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
      ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
      ptyDetectGate: async () => 'npm test',
      ptyStartWithOptions: async (_e, preset, dir) => JSON.stringify({ id: `${preset}-inc-${++seqInc}`, preset, dir }),
      ptyWrite: async () => {},
      ptyResize: async () => {},
      ptyKill: async () => {}
    };
    const ctrlInc = TP.createController({
      doc: envInc.doc,
      win: envInc.win,
      backend: incBackend,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      verdictDebounceMs: 40,
      idleTurnMs: 0
    });
    await ctrlInc.openPane(envInc.root, { skipLauncher: true });
    const loopInc = await ctrlInc.startLoop({ title: 'IncrementalPtyTest', criteria: [] }, {
      workDir: '/repo',
      container: envInc.root
    });
    const makerId = loopInc.makerSessionId;
    // Settle startup ready
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('ready\n'));

    // 1. Split CSI cursor-move + split OSC (BEL and ST) + malformed unterminated OSC (>512 chars) + split STAGE_DONE: READY
    // Send an unterminated OSC longer than 512 chars to ensure it flushes instead of buffering forever
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('\x1b]0;' + 'x'.repeat(600)));
    // Split BEL-terminated OSC across two chunks
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('\nhello\x1b]0;Window '));
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('Title\x07'));
    // Split ST-terminated OSC right between \x1b and \\
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('world\x1b]2;TabTitle\x1b'));
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('\\done'));
    // Split CSI cursor move \x1b[20;1H across chunks, followed by split STAGE_DONE: READY
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('\x1b[20;'));
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('1HSTAGE_'));
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('DONE: '));
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('READY\n'));
    await new Promise((r) => setTimeout(r, 20));

    let snap = ctrlInc.getLoopsMeta()[0];
    assert.strictEqual(snap.phase, 'checker', 'split CSI/OSC + split STAGE_DONE: READY must transition to checker');
    const checkerId = snap.checkerSessionId;
    assert.ok(checkerId, 'expected checkerSessionId');
    envInc.win.__onPtyData(checkerId, TP.encodeUtf8Base64('checker ready\n'));

    // 2. Split VERDICT: FAIL + split multi-byte UTF-8 characters in REASON across chunks
    const reasonBuf = Buffer.from('日本語テスト失敗', 'utf8');
    // Split right in the middle of the first 3-byte UTF-8 character ('日' = E6 97 A5)
    const part1 = Buffer.concat([Buffer.from('\x1b[10;1HVERDICT: ', 'utf8')]);
    const part2 = Buffer.concat([Buffer.from('FAIL\nREASON: ', 'utf8'), reasonBuf.subarray(0, 2)]);
    const part3 = Buffer.concat([reasonBuf.subarray(2), Buffer.from('\n', 'utf8')]);
    // Also append a dangling incomplete ANSI escape and dangling UTF-8 lead byte after newline before debounce fires
    const part4 = Buffer.concat([Buffer.from('\x1b[31', 'utf8'), Buffer.from([0xe3])]);

    envInc.win.__onPtyData(checkerId, part1.toString('base64'));
    envInc.win.__onPtyData(checkerId, part2.toString('base64'));
    envInc.win.__onPtyData(checkerId, part3.toString('base64'));
    envInc.win.__onPtyData(checkerId, part4.toString('base64'));
    await new Promise((r) => setTimeout(r, 80));

    snap = ctrlInc.getLoopsMeta()[0];
    assert.strictEqual(snap.round, 2, 'expected round 2 after split VERDICT: FAIL');
    assert.strictEqual(snap.phase, 'maker', 'expected phase maker in round 2');
    assert.strictEqual(snap.failedMemory[0], '[1回目NG] 日本語テスト失敗', 'split UTF-8 REASON must decode without replacement chars');

    // 3. Round 2: verify leftover dangling ANSI/UTF-8 state was reset cleanly between rounds
    // Send a dangling ANSI + incomplete UTF-8 byte on maker before finishing round 2
    envInc.win.__onPtyData(makerId, Buffer.concat([Buffer.from('\x1b]0;leftover', 'utf8')]).toString('base64'));
    envInc.win.__onPtyData(makerId, TP.encodeUtf8Base64('\x07\nSTAGE_DONE: READY\n'));
    await new Promise((r) => setTimeout(r, 20));

    snap = ctrlInc.getLoopsMeta()[0];
    assert.strictEqual(snap.phase, 'checker', 'round 2 maker must transition cleanly to checker');
    // Checker in round 2 must NOT be corrupted by part4's dangling '\x1b[31' + 0xe3 from round 1
    envInc.win.__onPtyData(checkerId, TP.encodeUtf8Base64('\x1b'));
    envInc.win.__onPtyData(checkerId, TP.encodeUtf8Base64('[12;1HVERDICT: PASS\n'));
    await new Promise((r) => setTimeout(r, 20));

    snap = ctrlInc.getLoopsMeta()[0];
    assert.strictEqual(snap.phase, 'done', 'round 2 checker must detect VERDICT: PASS after round buffer reset');

    passed++;
    console.log('PASS: incremental PTY decoding handles split CSI/OSC, unterminated OSC, split UTF-8, split signals, and round resets');
  }

  // Test: syncHarnessContextMenuItems gates all 7 agent items on session/loop presence and collapses orphaned dividers
  {
    const mkClassList = (initial = []) => {
      const s = new Set(initial);
      return {
        add(c) { s.add(c); },
        remove(c) { s.delete(c); },
        contains(c) { return s.has(c); },
        toggle(c, f) { const want = f === undefined ? !s.has(c) : !!f; if (want) s.add(c); else s.delete(c); return want; }
      };
    };
    const mkNode = (id, classes) => ({ id, classList: mkClassList(classes) });
    const coreItem = mkNode('ctx-toggle-preview', ['menu-item']);
    const divBeforeAgent = mkNode('', ['menu-divider']);
    const agentIds = [
      'ctx-harness-template', 'ctx-harness-start', 'ctx-harness-stop',
      'ctx-session-dispatch', 'ctx-session-continue-existing', 'ctx-session-continue-new', 'ctx-session-review'
    ];
    const agentEls = Object.fromEntries(agentIds.map((id) => [id, mkNode(id, ['menu-item'])]));
    const divAfterAgent = mkNode('', ['menu-divider']);
    const settingsItem = mkNode('ctx-settings', ['menu-item']);
    const menu = {
      id: 'context-menu',
      children: [coreItem, divBeforeAgent, ...agentIds.map((id) => agentEls[id]), divAfterAgent, settingsItem]
    };
    const byId = new Map([['context-menu', menu], ['ctx-toggle-preview', coreItem], ['ctx-settings', settingsItem], ...agentIds.map((id) => [id, agentEls[id]])]);
    const gateDoc = { getElementById: (id) => byId.get(id) || null, addEventListener() {} };

    let sessionsMeta = [];
    let loopsMeta = [];
    const mockCtrl = { getSessionsMeta: () => sessionsMeta, getLoopsMeta: () => loopsMeta };
    const gateBridge = TP.createWorkspaceBridge({
      doc: gateDoc,
      win: { addEventListener() {} },
      getController: () => mockCtrl,
      ensureController: () => mockCtrl,
      getActiveTab: () => ({ id: 'tab-1', path: '', content: '' })
    });

    // 1. No session and no active loop: all 7 agent items hidden, only 1 divider between coreItem and settingsItem
    gateBridge.syncHarnessContextMenuItems();
    for (const id of agentIds) {
      assert.strictEqual(agentEls[id].classList.contains('hidden'), true, `${id} must be hidden when no agent session exists`);
    }
    const visibleDivsNoSession = [divBeforeAgent, divAfterAgent].filter((d) => !d.classList.contains('layout-hidden'));
    assert.strictEqual(visibleDivsNoSession.length, 1, 'duplicate adjacent dividers must collapse to one');

    // 2. Open an Agent Terminal session: 6 non-stop agent items become visible, ctx-harness-stop stays hidden, both dividers visible
    sessionsMeta = [{ id: 'cc-1', running: true }];
    gateBridge.syncHarnessContextMenuItems();
    for (const id of agentIds) {
      if (id === 'ctx-harness-stop') {
        assert.strictEqual(agentEls[id].classList.contains('hidden'), true, 'ctx-harness-stop stays hidden without active loop');
      } else {
        assert.strictEqual(agentEls[id].classList.contains('hidden'), false, `${id} must become visible when a session opens`);
      }
    }
    assert.strictEqual(divBeforeAgent.classList.contains('layout-hidden'), false, 'divider before agent group visible');
    assert.strictEqual(divAfterAgent.classList.contains('layout-hidden'), false, 'divider after agent group visible');

    // 3. Close all sessions while settingsItem is also layout-hidden (calm preset): all 7 hidden and zero trailing dividers
    sessionsMeta = [];
    settingsItem.classList.add('layout-hidden');
    gateBridge.syncHarnessContextMenuItems();
    for (const id of agentIds) {
      assert.strictEqual(agentEls[id].classList.contains('hidden'), true, `${id} must hide again after sessions close`);
    }
    assert.strictEqual(divBeforeAgent.classList.contains('layout-hidden'), true, 'no trailing divider before hidden agent group');
    assert.strictEqual(divAfterAgent.classList.contains('layout-hidden'), true, 'no trailing divider after hidden agent group');

    passed++;
    console.log('PASS: syncHarnessContextMenuItems gates all 7 agent items and collapses orphaned dividers');
  }

  // Test: launcher exposes group labels, aria-pressed states, folder focus restoration, and session-specific Resume aria-labels
  {
    const env = makeMockEnv();
    const origCreate = env.doc.createElement;
    env.doc.activeElement = env.doc.body;
    let initialFocusCalls = 0;
    env.doc.createElement = (tag) => {
      const el = origCreate(tag);
      el.focusCalls = 0;
      el.focus = () => {
        el.focusCalls++;
        env.doc.activeElement = el;
      };
      return el;
    };
    const backend = {
      ptySuggestDirs: async () => [
        { path: '/repo/alpha', label: 'alpha', reason: 'workspace' },
        { path: '/repo/beta', label: 'beta', reason: 'recent' }
      ],
      ptyRecentSessions: async () => [
        { id: 'cc-1', preset: 'cc', dir: '/repo/syki-sok', label: 'auth-fix', status: 'closed' },
        { id: 'codex-2', preset: 'codex', dir: '', label: '', status: 'dormant' }
      ]
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root);

    const launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
    assert.ok(launcherEl, 'launcher element should be mounted');
    const card = launcherEl.children[0];
    const cliLabel = card.children.find((c) => c.id === 'agent-launcher-cli-label');
    const cliRow = card.children.find((c) => c.className === 'agent-preset-grid');
    assert.ok(cliLabel, 'cliLabel should have stable id');
    assert.strictEqual(cliRow._attrs.role, 'group');
    assert.strictEqual(cliRow._attrs['aria-labelledby'], cliLabel.id);

    const presetBtns = cliRow.children;
    assert.strictEqual(presetBtns.length, TP.DEFAULT_PRESETS.length);
    assert.strictEqual(presetBtns.filter((b) => b._attrs['aria-pressed'] === 'true').length, 1);
    assert.strictEqual(presetBtns.filter((b) => b._attrs['aria-pressed'] === 'false').length, presetBtns.length - 1);
    const nextPresetIdx = presetBtns[0]._attrs['aria-pressed'] === 'true' ? 1 : 0;
    presetBtns[nextPresetIdx].onclick();
    assert.strictEqual(presetBtns[nextPresetIdx]._attrs['aria-pressed'], 'true');
    for (let i = 0; i < presetBtns.length; i++) {
      if (i !== nextPresetIdx) {
        assert.strictEqual(presetBtns[i]._attrs['aria-pressed'], 'false');
      }
    }

    const dirLabel = card.children.find((c) => c.id === 'agent-launcher-dir-label');
    const dirList = card.children.find((c) => c.className === 'agent-dir-list');
    assert.ok(dirLabel, 'dirLabel should have stable id');
    assert.strictEqual(dirList._attrs.role, 'group');
    assert.strictEqual(dirList._attrs['aria-labelledby'], dirLabel.id);
    assert.strictEqual(dirList.children.length, 2);
    assert.strictEqual(dirList.children[0]._attrs['aria-pressed'], 'true');
    assert.strictEqual(dirList.children[1]._attrs['aria-pressed'], 'false');
    initialFocusCalls = dirList.children.reduce((sum, b) => sum + b.focusCalls, 0);
    assert.strictEqual(initialFocusCalls, 0, 'initial renderDirs() mount must not steal focus');

    // Clicking second folder option rebuilds list, updates aria-pressed, and restores focus to matching rebuilt button
    dirList.children[1].onclick();
    assert.strictEqual(dirList.children.length, 2);
    assert.strictEqual(dirList.children[0]._attrs['aria-pressed'], 'false');
    assert.strictEqual(dirList.children[1]._attrs['aria-pressed'], 'true');
    assert.strictEqual(dirList.children[1].focusCalls, 1, 'rebuilt selected folder button must receive focus');
    assert.strictEqual(env.doc.activeElement, dirList.children[1]);

    const histList = card.children.find((c) => c.className === 'agent-history-list');
    assert.ok(histList && histList.children.length === 2);
    const resumeBtnWithDir = histList.children[0].children[2];
    const resumeBtnWithoutDir = histList.children[1].children[2];
    assert.strictEqual(resumeBtnWithDir.textContent, 'Resume');
    assert.strictEqual(resumeBtnWithDir._attrs['aria-label'], 'Resume #cc-1 @auth-fix (syki-sok)');
    assert.strictEqual(resumeBtnWithoutDir.textContent, 'Resume');
    assert.strictEqual(resumeBtnWithoutDir._attrs['aria-label'], 'Resume #codex-2');

    passed++;
    console.log('PASS: launcher sets group labels, aria-pressed, folder focus restoration, and session-specific Resume aria-labels');
  }

  // Test: fallback PTY approval dialog wires aria-labelledby, A11y.registerDialog, Tab trap, and opener focus return
  {
    const env = makeMockEnv();
    const origCreate = env.doc.createElement;
    env.doc.createElement = (tag) => {
      const el = origCreate(tag);
      el.isConnected = true;
      el.getBoundingClientRect = () => ({ width: 80, height: 28 });
      el.focus = () => { env.doc.activeElement = el; };
      return el;
    };
    const keyListeners = [];
    env.win.addEventListener = (type, fn, capture) => {
      if (type === 'keydown') keyListeners.push({ fn, capture });
    };
    env.win.removeEventListener = (type, fn, capture) => {
      for (let i = keyListeners.length - 1; i >= 0; i--) {
        if (keyListeners[i].fn === fn && keyListeners[i].capture === capture) keyListeners.splice(i, 1);
      }
    };
    const registered = [];
    const A11y = require('./a11y.js');
    env.win.A11y = {
      nextTrapIndex: A11y.nextTrapIndex,
      registerDialog: (backdrop, opts) => {
        registered.push({ backdrop, opts });
        if (opts && opts.initialFocus && typeof opts.initialFocus.focus === 'function') {
          opts.initialFocus.focus();
        }
      }
    };
    const openerBtn = env.doc.createElement('button');
    env.doc.activeElement = openerBtn;

    const backend = {
      approvePty: async () => true,
      ptyStartWithOptions: async () => {
        throw new Error('PTY denied by policy (Ask): PTY creation requires explicit user approval');
      }
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend, getLanguage: () => 'en' });
    await ctrl.openPane(env.root, { skipLauncher: true });

    const p1 = ctrl.startSession('shell', '/repo').catch(() => 'cancelled');
    await new Promise((r) => setTimeout(r, 0));
    const modal1 = env.doc.body.children.find((el) => el._attrs['data-terminal-approve-modal'] === 'true');
    assert.ok(modal1);
    const card1 = modal1.children[0];
    const msgEl1 = card1.children[0].children[0];
    const btnCancel1 = card1.children[1].children[0];
    const btnAllow1 = card1.children[1].children[1];
    assert.ok(msgEl1.id, 'approval dialog message must have an id');
    assert.strictEqual(card1._attrs['aria-labelledby'], msgEl1.id);
    assert.strictEqual(registered.length, 1);
    assert.strictEqual(registered[0].backdrop, modal1);
    assert.strictEqual(registered[0].opts.opener, openerBtn);
    assert.strictEqual(registered[0].opts.initialFocus, btnAllow1);
    assert.strictEqual(env.doc.activeElement, btnAllow1);

    // Tab from btnAllow wraps to btnCancel
    let prevented = false;
    keyListeners[0].fn({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } });
    assert.strictEqual(prevented, true);
    assert.strictEqual(env.doc.activeElement, btnCancel1);

    // Forward Tab from btnCancel lets browser move naturally (no preventDefault)
    prevented = false;
    keyListeners[0].fn({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } });
    assert.strictEqual(prevented, false);

    // Shift+Tab from btnCancel wraps to btnAllow
    prevented = false;
    keyListeners[0].fn({ key: 'Tab', shiftKey: true, preventDefault: () => { prevented = true; } });
    assert.strictEqual(prevented, true);
    assert.strictEqual(env.doc.activeElement, btnAllow1);

    // Escape closes dialog and restores focus to openerBtn
    keyListeners[0].fn({ key: 'Escape', preventDefault: () => {} });
    assert.strictEqual(await p1, 'cancelled');
    assert.strictEqual(keyListeners.length, 0);
    assert.strictEqual(env.doc.activeElement, openerBtn);

    // Second dialog without win.A11y: local Tab wrap fallback, distinct msgEl.id, and skip focus restore for disconnected opener
    delete env.win.A11y;
    const staleOpener = env.doc.createElement('button');
    let staleFocusCalls = 0;
    staleOpener.focus = () => { staleFocusCalls++; env.doc.activeElement = staleOpener; };
    env.doc.activeElement = staleOpener;

    const p2 = ctrl.startSession('shell', '/repo').catch(() => 'cancelled');
    await new Promise((r) => setTimeout(r, 0));
    const modal2 = env.doc.body.children.find((el) => el._attrs['data-terminal-approve-modal'] === 'true');
    const card2 = modal2.children[0];
    const msgEl2 = card2.children[0].children[0];
    const btnCancel2 = card2.children[1].children[0];
    const btnAllow2 = card2.children[1].children[1];
    assert.notStrictEqual(msgEl2.id, msgEl1.id, 'each fallback approval dialog should have a unique msgEl id');
    assert.strictEqual(card2._attrs['aria-labelledby'], msgEl2.id);
    assert.strictEqual(env.doc.activeElement, btnAllow2);

    // Local Tab wrap without win.A11y
    keyListeners[0].fn({ key: 'Tab', shiftKey: false, preventDefault: () => {} });
    assert.strictEqual(env.doc.activeElement, btnCancel2);
    keyListeners[0].fn({ key: 'Tab', shiftKey: true, preventDefault: () => {} });
    assert.strictEqual(env.doc.activeElement, btnAllow2);

    // Disconnected opener must not be refocused
    staleOpener.isConnected = false;
    btnCancel2.onclick();
    assert.strictEqual(await p2, 'cancelled');
    assert.strictEqual(staleFocusCalls, 0, 'disconnected opener must not receive focus on close');

    passed++;
    console.log('PASS: fallback PTY approval dialog wires aria-labelledby, A11y.registerDialog, Tab wrap, and opener focus return');
  }

  // Test: classifyStartupError maps approval cancel, missing CLI, UAC cancel, xterm load, backend unavailable, and generic errors in EN & JA
  {
    for (const lang of ['en', 'ja']) {
      const tr = makeI18nT(lang);
      const c1 = TP.classifyStartupError(new Error('PTY denied by policy (Ask): requires explicit user approval'), 'cc', tr);
      assert.strictEqual(c1.code, 'approval_canceled');
      assert.strictEqual(c1.message, tr('agentErrApprovalCanceled'));

      const c2 = TP.classifyStartupError(new Error('CreateProcessW failed: The system cannot find the file specified (os error 2)'), 'cc', tr);
      assert.strictEqual(c2.code, 'missing_cli');
      assert.ok(c2.message.includes('Claude Code'));

      const c3 = TP.classifyStartupError(new Error('管理者権限での起動がキャンセルされました'), 'admin:shell', tr);
      assert.strictEqual(c3.code, 'uac_canceled');
      assert.strictEqual(c3.message, tr('agentErrUacCanceled'));

      const c4 = TP.classifyStartupError(new Error('Failed to load xterm.js'), 'codex', tr);
      assert.strictEqual(c4.code, 'xterm_load');
      assert.strictEqual(c4.message, tr('agentErrXtermLoad'));

      const c5 = TP.classifyStartupError(new Error('PTY backend unavailable'), 'shell', tr);
      assert.strictEqual(c5.code, 'backend_unavailable');
      assert.strictEqual(c5.message, tr('agentErrBackendUnavailable'));

      const c6 = TP.classifyStartupError(new Error('Unexpected pipe failure'), 'agy', tr);
      assert.strictEqual(c6.code, 'generic');
      assert.ok(c6.message.includes('Agy') && c6.message.includes('Unexpected pipe failure'));
    }

    passed++;
    console.log('PASS: classifyStartupError maps all startup error categories cleanly in EN and JA');
  }

  // Test: launcher defers hideLauncher until startSession resolves, disables buttons during startup, shows role="alert" banner with Retry/Dismiss, and retries cleanly
  {
    const env = makeMockEnv();
    const origCreate = env.doc.createElement;
    env.doc.createElement = (tag) => {
      const el = origCreate(tag);
      el.focusCalls = 0;
      el.focus = () => { el.focusCalls++; env.doc.activeElement = el; };
      return el;
    };

    let releaseFirstAttempt = null;
    let startAttempts = 0;
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['shell', 'cmd']),
      ptySuggestDirs: async () => [{ path: '/repo/syki', label: 'syki', reason: 'note' }],
      ptyRecentSessions: async () => [
        { id: 'shell-1', preset: 'shell', dir: '/repo/syki', label: 'fix', status: 'dormant' }
      ],
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        startAttempts++;
        if (startAttempts === 1) {
          await new Promise((r) => { releaseFirstAttempt = r; });
          throw new Error('PTY denied by policy (Ask): PTY creation requires explicit user approval');
        }
        return JSON.stringify({ id: explicitId || 's-ok', preset, dir, label });
      },
      approvePty: async () => true,
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };

    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend,
      getLanguage: () => 'en',
      confirm: async () => false
    });
    await ctrl.openPane(env.root);

    const launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
    const card = launcherEl.children[0];
    const errorBanner = card.children.find((c) => c.className && c.className.includes('agent-launcher-error'));
    const errorMsg = errorBanner.children[0];
    const retryBtn = errorBanner.children[1].children[0];
    const dismissBtn = errorBanner.children[1].children[1];
    const actions = card.children.find((c) => c.className === 'agent-launcher-actions');
    const startBtn = actions.children.find((c) => c.className && c.className.includes('primary'));
    const histList = card.children.find((c) => c.className === 'agent-history-list');
    const resumeBtn = histList.children[0].children[2];

    assert.strictEqual(errorBanner._attrs.role, 'alert');
    assert.strictEqual(errorBanner.classList.contains('hidden'), true);
    assert.strictEqual(launcherEl.classList.contains('hidden'), false);

    // Click Launch -> launcher remains visible, buttons disabled, duplicate click ignored
    const pStart = startBtn.onclick();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(launcherEl.classList.contains('hidden'), false, 'launcher must stay visible while starting');
    assert.strictEqual(startBtn.disabled, true, 'Launch button must be disabled during startup');
    assert.strictEqual(resumeBtn.disabled, true, 'Resume button must be disabled during startup');
    assert.strictEqual(startBtn.textContent, 'Starting...');

    // Duplicate click while starting must be ignored
    await startBtn.onclick();
    assert.strictEqual(startAttempts, 1, 'duplicate click must not spawn concurrent session');

    // Release first attempt -> user declines approval -> error banner shown, launcher stays visible, focus moves to Retry
    releaseFirstAttempt();
    await pStart;
    assert.strictEqual(launcherEl.classList.contains('hidden'), false, 'launcher must stay open after failure');
    assert.strictEqual(errorBanner.classList.contains('hidden'), false, 'error banner must be visible after failure');
    assert.ok(errorMsg.textContent.includes('approval'), 'error banner should explain approval cancellation');
    assert.strictEqual(startBtn.disabled, false, 'Launch button re-enabled after failure');
    assert.strictEqual(resumeBtn.disabled, false, 'Resume button re-enabled after failure');
    assert.strictEqual(startBtn.textContent, 'Launch');
    assert.strictEqual(env.doc.activeElement, retryBtn, 'focus should move to Retry button after failure');

    // Clicking Retry repeats the failed launch and hides launcher when it succeeds
    await retryBtn.onclick();
    assert.strictEqual(startAttempts, 2, 'Retry must repeat the failed launch');
    assert.strictEqual(launcherEl.classList.contains('hidden'), true, 'launcher must hide after Retry succeeds');
    assert.strictEqual(ctrl.hasRunningSession(), true);

    // Re-open launcher and verify Dismiss hides error banner and restores focus
    await ctrl.showLauncher(env.root, { error: new Error('CreateProcessW failed: not found'), presetId: 'cc' });
    const card2 = launcherEl.children[0];
    const banner2 = card2.children.find((c) => c.className && c.className.includes('agent-launcher-error'));
    const dismissBtn2 = banner2.children[1].children[1];
    const actions2 = card2.children.find((c) => c.className === 'agent-launcher-actions');
    const startBtn2 = actions2.children.find((c) => c.className && c.className.includes('primary'));
    assert.strictEqual(banner2.classList.contains('hidden'), false);
    dismissBtn2.onclick();
    assert.strictEqual(banner2.classList.contains('hidden'), true);
    assert.strictEqual(env.doc.activeElement, startBtn2);

    passed++;
    console.log('PASS: launcher defers hideLauncher, guards concurrent starts, shows role="alert" error banner, and supports Retry/Dismiss');
  }

  // Test: Resume button defers hideLauncher, shows inline error on failure, and retries cleanly
  {
    const env = makeMockEnv();
    let resumeCalls = 0;
    const backend = {
      ptyRecentSessions: async () => [
        { id: 'cc-hist-1', preset: 'cc', dir: '/repo/syki', label: 'old', status: 'dormant' }
      ],
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        resumeCalls++;
        if (resumeCalls === 1) throw new Error('ENOENT: claude not found');
        return JSON.stringify({ id: explicitId || 'cc-hist-1', preset, dir, label });
      },
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root);

    const { launcherEl, errorBanner, histList } = getLauncherParts(env.root);
    const retryBtn = errorBanner.children[1].children[0];
    const resumeBtn = histList.children[0].children[2];

    await resumeBtn.onclick();
    assert.strictEqual(resumeCalls, 1);
    assert.strictEqual(launcherEl.classList.contains('hidden'), false, 'launcher must remain visible when Resume fails');
    assert.strictEqual(errorBanner.classList.contains('hidden'), false, 'error banner must be shown when Resume fails');
    assert.ok(errorBanner.children[0].textContent.includes('Claude Code'));

    await retryBtn.onclick();
    assert.strictEqual(resumeCalls, 2);
    assert.strictEqual(launcherEl.classList.contains('hidden'), true, 'launcher hides after Resume retry succeeds');
    assert.strictEqual(ctrl.hasRunningSession(), true);

    passed++;
    console.log('PASS: launcher Resume button defers hideLauncher and supports inline Retry on failure');
  }

  // Test: preset availability badges render in EN and JA from ensureAvailablePresets()
  {
    for (const [lang, expectedBadge] of [['en', 'Not installed'], ['ja', '未インストール']]) {
      const env = makeMockEnv();
      const backend = {
        ptyAvailablePresets: async () => JSON.stringify(['agy', 'shell', 'cmd'])
      };
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        t: makeI18nT(lang)
      });
      await ctrl.openPane(env.root);
      const { cliRow } = getLauncherParts(env.root);
      const btns = cliRow.children;

      // cc and codex are unavailable; agy, shell, cmd are available
      assert.strictEqual(btns[0]._attrs['data-available'], 'false');
      assert.ok(btns[0].className.includes('unavailable'));
      assert.strictEqual(btns[0].children.length, 2);
      assert.strictEqual(btns[0].children[0].textContent, 'Claude Code');
      assert.strictEqual(btns[0].children[1].textContent, expectedBadge);

      assert.strictEqual(btns[1]._attrs['data-available'], 'false');
      assert.strictEqual(btns[1].children[1].textContent, expectedBadge);

      assert.strictEqual(btns[2]._attrs['data-available'], 'true');
      assert.strictEqual(btns[2].children.length, 1);
      assert.strictEqual(btns[2].children[0].textContent, 'Agy');
    }

    passed++;
    console.log('PASS: preset availability badges render localized Not installed indicators in EN and JA');
  }

  // Test: ptyAvailablePresets object array payload ({ id, available }) normalizes properly
  {
    const env = makeMockEnv();
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify([
        { id: 'cc', label: 'Claude Code', short: 'cc', available: false },
        { id: 'codex', label: 'Codex', short: 'codex', available: true },
        { id: 'agy', label: 'Agy', short: 'agy', available: false },
        { id: 'shell', label: 'PS', short: 'ps', available: true },
        { id: 'cmd', label: 'CMD', short: 'cmd', available: true }
      ])
    };
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend
    });
    await ctrl.openPane(env.root);
    const { cliRow, startBtn } = getLauncherParts(env.root);
    const btns = cliRow.children;

    assert.strictEqual(btns[0]._attrs['data-available'], 'false');
    assert.strictEqual(btns[1]._attrs['data-available'], 'true');
    assert.strictEqual(btns[2]._attrs['data-available'], 'false');
    assert.strictEqual(btns[3]._attrs['data-available'], 'true');
    assert.strictEqual(btns[4]._attrs['data-available'], 'true');
    assert.strictEqual(startBtn.disabled, false);

    passed++;
    console.log('PASS: ptyAvailablePresets object array payload normalizes availability and enables launch');
  }

  // Test: openOrReviveById surfaces error in launcher when no session active, and via toast when another session is running
  {
    const env = makeMockEnv();
    const messages = [];
    let failRevive = true;
    const backend = {
      ptyRecentSessions: async () => [
        { id: 'cc-dead', preset: 'cc', dir: '/repo', label: 'old', status: 'closed' }
      ],
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        if (explicitId === 'cc-dead' && failRevive) {
          throw new Error('CreateProcessW failed: file not found');
        }
        return JSON.stringify({ id: explicitId || 'shell-1', preset, dir, label });
      },
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend,
      showMessage: (msg) => messages.push(msg)
    });
    await ctrl.openPane(env.root);

    // No running session: openOrReviveById failure keeps launcher visible with error banner
    const ok1 = await ctrl.openOrReviveById('cc-dead', env.root);
    assert.strictEqual(ok1, false);
    const launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
    assert.strictEqual(launcherEl.classList.contains('hidden'), false, 'launcher must remain visible on revive failure');
    const banner = launcherEl.children[0].children.find((c) => c.className && c.className.includes('agent-launcher-error'));
    assert.strictEqual(banner.classList.contains('hidden'), false);
    assert.strictEqual(messages.length, 0);

    // With another running session: openOrReviveById failure notifies via toast without opening launcher
    await ctrl.startSession('shell', '/repo');
    ctrl.hideLauncher();
    const ok2 = await ctrl.openOrReviveById('cc-dead', env.root);
    assert.strictEqual(ok2, false);
    assert.strictEqual(launcherEl.classList.contains('hidden'), true, 'active session must not be covered by launcher');
    assert.strictEqual(messages.length, 1);
    assert.ok(messages[0].includes('Claude Code'));

    passed++;
    console.log('PASS: openOrReviveById shows inline error when idle and toast when another session is active');
  }

  // Test: context-menu agent-ctx-admin-shell and agent-ctx-review catch startup errors cleanly (toast when active, launcher banner when idle)
  {
    const env = makeMockEnv();
    const byId = {};
    const addBtn = (id) => {
      const el = env.doc.createElement('button');
      el.id = id;
      byId[id] = el;
      return el;
    };
    ['agent-ctx-admin-shell', 'agent-ctx-review'].forEach(addBtn);
    env.doc.getElementById = (id) => byId[id] || null;

    const toasts = [];
    const backend = {
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        if (preset === 'admin:shell') throw new Error('管理者権限での起動がキャンセルされました');
        if (preset === 'codex') throw new Error('ENOENT: codex not found');
        return JSON.stringify({ id: explicitId || 'cc-live', preset, dir, label });
      },
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root);

    TP.createWorkspaceBridge({
      doc: env.doc,
      win: env.win,
      secondaryAgentPane: env.root,
      agentTabContextMenu: env.doc.createElement('div'),
      getController: () => ctrl,
      ensureController: () => ctrl,
      showToast: (msg) => toasts.push(msg),
      hideAllContextMenus: () => {}
    });

    // Case 1: no running session -> agent-ctx-admin-shell failure re-opens launcher with UAC error banner
    await byId['agent-ctx-admin-shell'].onclick();
    const launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
    assert.strictEqual(launcherEl.classList.contains('hidden'), false);
    const banner1 = launcherEl.children[0].children.find((c) => c.className && c.className.includes('agent-launcher-error'));
    assert.strictEqual(banner1.classList.contains('hidden'), false);
    assert.ok(banner1.children[0].textContent.includes('UAC'));
    assert.strictEqual(toasts.length, 0);

    // Case 2: active session running -> agent-ctx-admin-shell and agent-ctx-review failures show toast without collapsing pane
    await ctrl.startSession('cc', '/repo');
    ctrl.hideLauncher();

    await byId['agent-ctx-admin-shell'].onclick();
    assert.strictEqual(launcherEl.classList.contains('hidden'), true);
    assert.strictEqual(toasts.length, 1);
    assert.ok(toasts[0].includes('UAC'));

    await byId['agent-ctx-review'].onclick();
    assert.strictEqual(launcherEl.classList.contains('hidden'), true);
    assert.strictEqual(toasts.length, 2);
    assert.ok(toasts[1].includes('Codex'));

    passed++;
    console.log('PASS: agent-ctx-admin-shell and agent-ctx-review catch startup errors with toast or launcher banner');
  }

  {
    // insertTextIntoLeftNote delegates to cfg.mutateEditorRange when provided, and uses incremental execCommand / fallback otherwise
    const mutateCalls = [];
    let focusedCount = 0;
    let primaryFocused = 0;
    const editor = {
      value: 'hello',
      selectionStart: 5,
      selectionEnd: 5,
      focus() { focusedCount++; },
      setRangeText() { throw new Error('must not call setRangeText when mutateEditorRange is provided'); },
      dispatchEvent() { throw new Error('must not dispatch duplicate input event when mutateEditorRange is provided'); }
    };
    const bridgeWithHelper = TP.createWorkspaceBridge({
      doc: { getElementById: () => null },
      win: { Event: function (t, o) { this.type = t; Object.assign(this, o || {}); } },
      editorEl: editor,
      mutateEditorRange(ed, start, end, text) {
        mutateCalls.push({ ed, start, end, text });
        ed.value = ed.value.slice(0, start) + text + ed.value.slice(end);
        ed.selectionStart = ed.selectionEnd = start + text.length;
        return true;
      },
      focusPrimaryEditor() { primaryFocused++; }
    });
    bridgeWithHelper.insertTextIntoLeftNote('from terminal');
    assert.strictEqual(focusedCount, 1);
    assert.strictEqual(primaryFocused, 1);
    assert.strictEqual(mutateCalls.length, 1);
    assert.strictEqual(mutateCalls[0].ed, editor);
    assert.strictEqual(mutateCalls[0].start, 5);
    assert.strictEqual(mutateCalls[0].end, 5);
    assert.strictEqual(mutateCalls[0].text, '\nfrom terminal\n');
    assert.strictEqual(editor.value, 'hello\nfrom terminal\n');

    // Fallback when cfg.mutateEditorRange is absent: uses execCommand('insertText') when focused and deduplicates input
    const fallbackEvents = [];
    const execCmds = [];
    const handlers = [];
    const fallbackDoc = {
      activeElement: null,
      getElementById: () => null,
      execCommand(cmd, ui, val) {
        execCmds.push({ cmd, ui, val });
        if (cmd === 'insertText') {
          fallbackEd.value = fallbackEd.value.slice(0, fallbackEd.selectionStart) + val + fallbackEd.value.slice(fallbackEd.selectionEnd);
          fallbackEd.selectionStart = fallbackEd.selectionEnd = fallbackEd.selectionStart + val.length;
          fallbackEd.dispatchEvent({ type: 'input', bubbles: true });
          return true;
        }
        return false;
      }
    };
    const fallbackEd = {
      value: 'line1\n',
      selectionStart: 6,
      selectionEnd: 6,
      ownerDocument: fallbackDoc,
      focus() { fallbackDoc.activeElement = fallbackEd; },
      setSelectionRange(s, e) { fallbackEd.selectionStart = s; fallbackEd.selectionEnd = e; },
      addEventListener(type, fn) { if (type === 'input') handlers.push(fn); },
      removeEventListener(type, fn) { const i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1); },
      dispatchEvent(ev) { fallbackEvents.push(ev); handlers.slice().forEach((fn) => fn(ev)); return true; }
    };
    const bridgeFallback = TP.createWorkspaceBridge({
      doc: fallbackDoc,
      win: { Event: function (t, o) { this.type = t; Object.assign(this, o || {}); } },
      editorEl: fallbackEd
    });
    bridgeFallback.insertTextIntoLeftNote('line2');
    assert.strictEqual(execCmds.length, 1);
    assert.strictEqual(execCmds[0].cmd, 'insertText');
    assert.strictEqual(fallbackEd.value, 'line1\nline2\n');
    assert.strictEqual(fallbackEvents.length, 1, 'deduplicates native input event on fallback path');

    passed++;
    console.log('PASS: insertTextIntoLeftNote delegates to mutateEditorRange and falls back incrementally');
  }

  function makeDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function collectText(node) {
    if (!node) return '';
    let out = node.textContent || '';
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        out += ' ' + collectText(node.children[i]);
      }
    }
    return out;
  }

  // Test: showLauncher dispatches presets, suggestDirs, and history concurrently, keeps DOM populated until ready, and isolates per-fetch errors
  {
    const env = makeMockEnv();
    const presetsDef = makeDeferred();
    const suggestDef = makeDeferred();
    const historyDef = makeDeferred();
    const calls = [];
    const backend = {
      ptyAvailablePresets: () => { calls.push('presets'); return presetsDef.promise; },
      ptySuggestDirs: () => { calls.push('suggest'); return suggestDef.promise; },
      ptyRecentSessions: () => { calls.push('history'); return historyDef.promise; }
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root, { skipLauncher: true });
    const launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
    const sentinel = env.doc.createElement('div');
    sentinel.textContent = 'existing-launcher-content';
    launcherEl.appendChild(sentinel);

    const showPromise = ctrl.showLauncher(env.root);
    assert.deepStrictEqual(calls, ['presets', 'suggest', 'history'], 'all three launcher IPCs must be dispatched concurrently');
    assert.strictEqual(launcherEl.children.length, 1, 'launcherEl must stay populated while IPC calls are in flight');
    assert.strictEqual(launcherEl.children[0].textContent, 'existing-launcher-content');

    // Isolate a failure in ptySuggestDirs while presets and history succeed
    suggestDef.reject(new Error('suggestDirs boom'));
    presetsDef.resolve(JSON.stringify(['cc', 'codex', 'shell']));
    historyDef.resolve([{ id: 'cc-hist-1', preset: 'cc', dir: '/repo/hist', status: 'closed' }]);
    await showPromise;

    assert.strictEqual(launcherEl.classList.contains('hidden'), false);
    const renderedText = collectText(launcherEl);
    assert.ok(renderedText.includes('hist'), 'history entry must render even when ptySuggestDirs rejects');
    passed++;
    console.log('PASS: showLauncher dispatches IPC concurrently, preserves DOM until ready, and isolates fetch failures');
  }

  // Test: showLauncher aborts stale renders when hideLauncher is called or a newer showLauncher supersedes it
  {
    const env = makeMockEnv();
    const historyDefs = [];
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['cc', 'shell']),
      ptySuggestDirs: async () => [],
      ptyRecentSessions: () => {
        const def = makeDeferred();
        historyDefs.push(def);
        return def.promise;
      }
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root, { skipLauncher: true });
    const launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));

    // Case A: hideLauncher cancels in-flight showLauncher
    const pHidden = ctrl.showLauncher(env.root);
    assert.strictEqual(historyDefs.length, 1);
    ctrl.hideLauncher();
    historyDefs[0].resolve([{ id: 'cc-cancel', preset: 'cc', dir: '/cancelled-repo', status: 'closed' }]);
    await pHidden;
    assert.strictEqual(launcherEl.classList.contains('hidden'), true, 'stale showLauncher must not unhide launcher after hideLauncher');
    assert.strictEqual(launcherEl.children.length, 0, 'stale showLauncher must not write DOM after hideLauncher');

    // Case B: newer showLauncher supersedes older in-flight showLauncher
    const pOld = ctrl.showLauncher(env.root);
    const pNew = ctrl.showLauncher(env.root);
    assert.strictEqual(historyDefs.length, 3);
    historyDefs[2].resolve([{ id: 'cc-new', preset: 'cc', dir: '/fresh-repo', status: 'closed' }]);
    await pNew;
    assert.ok(collectText(launcherEl).includes('fresh-repo'));

    historyDefs[1].resolve([{ id: 'cc-old', preset: 'cc', dir: '/stale-repo', status: 'closed' }]);
    await pOld;
    const finalText = collectText(launcherEl);
    assert.ok(finalText.includes('fresh-repo'), 'latest launcher render must be preserved');
    assert.ok(!finalText.includes('stale-repo'), 'superseded showLauncher must not overwrite newer DOM');
    passed++;
    console.log('PASS: showLauncher generation guard cancels stale renders on hideLauncher and overlapping calls');
  }

  // Test: ensureDefaultLiveSession dispatches ptySuggestDirs and ptyAvailablePresets concurrently
  {
    const env = makeMockEnv();
    const byId = {};
    const dispatchBtn = env.doc.createElement('button');
    dispatchBtn.id = 'ctx-session-dispatch';
    byId[dispatchBtn.id] = dispatchBtn;
    env.doc.getElementById = (id) => byId[id] || null;

    const suggestDef = makeDeferred();
    const presetsDef = makeDeferred();
    const calls = [];
    const started = [];
    const backend = {
      ptySuggestDirs: () => { calls.push('suggest'); return suggestDef.promise; },
      ptyAvailablePresets: () => { calls.push('presets'); return presetsDef.promise; },
      ptyStartWithOptions: async (explicitId, preset, dir) => {
        started.push({ preset, dir });
        return JSON.stringify({ id: explicitId || 'codex-live-1', preset, dir });
      },
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    env.win.backend = backend;
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root, { skipLauncher: true });

    TP.createWorkspaceBridge({
      doc: env.doc,
      win: env.win,
      secondaryAgentPane: env.root,
      agentTabContextMenu: env.doc.createElement('div'),
      getController: () => ctrl,
      ensureController: () => ctrl,
      getActiveTab: () => ({ id: 'tab-1', path: '/workspace/note.md' }),
      editorEl: { value: 'run tests', selectionStart: 0, selectionEnd: 9 },
      hideAllContextMenus: () => {}
    });

    const clickPromise = dispatchBtn.onclick();
    assert.deepStrictEqual(calls, ['suggest', 'presets'], 'ensureDefaultLiveSession must dispatch dir and preset lookups concurrently');

    presetsDef.resolve(JSON.stringify(['codex', 'shell']));
    suggestDef.resolve([{ path: '/workspace', label: 'workspace', reason: 'note' }]);
    await clickPromise;
    assert.deepStrictEqual(started, [{ preset: 'codex', dir: '/workspace' }]);
    passed++;
    console.log('PASS: ensureDefaultLiveSession runs directory and preset lookups in parallel');
  }

  // Test: startLoop dispatches ptyAvailablePresets and ptySuggestDirs concurrently when baseDir is empty
  {
    const env = makeMockEnv();
    const presetsDef = makeDeferred();
    const suggestDef = makeDeferred();
    const calls = [];
    let seq = 0;
    const backend = {
      ptyAvailablePresets: () => { calls.push('presets'); return presetsDef.promise; },
      ptySuggestDirs: () => { calls.push('suggest'); return suggestDef.promise; },
      ptyStartWithOptions: async (explicitId, preset, dir, label) => JSON.stringify({
        id: explicitId || (preset + '-' + (++seq)),
        preset,
        dir,
        label
      }),
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root, { skipLauncher: true });

    const loopPromise = ctrl.startLoop(
      { title: 'Concurrent loop', criteria: ['passes'] },
      { notePath: '/repo/task.md', skipWorktree: true, gateCmd: 'npm test', container: env.root }
    );
    assert.deepStrictEqual(calls, ['presets', 'suggest'], 'startLoop must dispatch presets and suggestDirs concurrently when baseDir is empty');

    suggestDef.resolve([{ path: '/repo', label: 'repo', reason: 'note' }]);
    presetsDef.resolve(JSON.stringify(['cc', 'codex', 'shell']));
    const loop = await loopPromise;
    assert.strictEqual(loop.phase, 'maker');
    assert.strictEqual(loop.workDir, '/repo');
    ctrl.stopLoop(loop.id, true);
    passed++;
    console.log('PASS: startLoop runs preset and directory lookups in parallel when baseDir is empty');
  }

  // Test: closeOtherSessions dispatches ptyClose concurrently, handles out-of-order/rejected resolutions safely, and notifies once
  {
    const env = makeMockEnv();
    const closeDeferreds = {};
    const closeCalls = [];
    const changeEvents = [];
    const backend = {
      ptyStartWithOptions: async (explicitId, preset, dir, label) => JSON.stringify({
        id: explicitId,
        preset,
        dir,
        label
      }),
      ptyClose: (id) => {
        closeCalls.push(id);
        const def = makeDeferred();
        closeDeferreds[id] = def;
        return def.promise;
      },
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend,
      onSessionsChanged: (meta) => changeEvents.push(meta.map((m) => m.id))
    });
    await ctrl.openPane(env.root, { skipLauncher: true });
    await ctrl.startSession('cc', '/repo-1', { explicitId: 'cc-1' });
    await ctrl.startSession('codex', '/repo-2', { explicitId: 'codex-2' });
    await ctrl.startSession('agy', '/repo-3', { explicitId: 'agy-3' });
    await ctrl.startSession('shell', '/repo-4', { explicitId: 'shell-4' });
    // Active session is currently shell-4; keep codex-2 so active session is also closed.
    changeEvents.length = 0;

    const closePromise = ctrl.closeOtherSessions('codex-2');
    assert.deepStrictEqual(closeCalls, ['cc-1', 'agy-3', 'shell-4'], 'closeOtherSessions must dispatch all ptyClose IPCs concurrently');

    // Settle out of order with one rejection to verify post-await index re-lookup and Promise.allSettled
    closeDeferreds['shell-4'].resolve();
    closeDeferreds['cc-1'].reject(new Error('ptyClose transient error'));
    closeDeferreds['agy-3'].resolve();
    await closePromise;

    assert.deepStrictEqual(ctrl.getSessionsMeta().map((m) => m.id), ['codex-2']);
    assert.strictEqual(ctrl.getActiveSession().id, 'codex-2');
    assert.strictEqual(env.disposed.length, 3, 'all closed sessions must be disposed cleanly');
    assert.strictEqual(changeEvents.length, 1, 'onSessionsChanged must fire exactly once after bulk close');
    assert.deepStrictEqual(changeEvents[0], ['codex-2']);
    passed++;
    console.log('PASS: closeOtherSessions closes concurrently, splices safely out-of-order, and emits one refresh');
  }

  // Test: resolveAgentLang, bilingual formatDoneNextBlock, bilingual prompts, and parseLoopSignal fallback
  check('bilingual helpers resolve language cleanly, format Done/Next blocks, build echo-safe EN/JA prompts, and localize fallback reasons', () => {
    const jpCharRe = /[\u3040-\u30ff\u4e00-\u9faf]/;
    const enNote = TP.formatHarnessTemplate('en');
    const jaNote = TP.formatHarnessTemplate('ja');
    const enBlock = TP.parseHarnessBlock(enNote, 0);
    const jaBlock = TP.parseHarnessBlock(jaNote, 0);
    const plainBlock = TP.parseHarnessBlock('- [ ] Plain task without metadata\n', 0);

    assert.strictEqual(enBlock.isEnglish, true);
    assert.strictEqual(enBlock.hasExplicitLang, true);
    assert.strictEqual(jaBlock.isEnglish, false);
    assert.strictEqual(jaBlock.hasExplicitLang, true);
    assert.strictEqual(plainBlock.hasExplicitLang, false);

    assert.strictEqual(TP.resolveAgentLang(enBlock, 'ja'), 'en', 'explicit EN block overrides JA fallback');
    assert.strictEqual(TP.resolveAgentLang(jaBlock, 'en'), 'ja', 'explicit JA block overrides EN fallback');
    assert.strictEqual(TP.resolveAgentLang(plainBlock, 'en'), 'en', 'plain block falls back to EN UI locale');
    assert.strictEqual(TP.resolveAgentLang(plainBlock, 'ja'), 'ja', 'plain block falls back to JA UI locale');

    // Fallback via SykiI18n.getUILang when no explicit fallbackLang is passed
    const prevI18n = globalThis.SykiI18n;
    const prevDoc = globalThis.document;
    try {
      const i18nMod = require('./i18n.js');
      globalThis.SykiI18n = i18nMod;
      globalThis.document = { documentElement: { lang: 'en-US' } };
      assert.strictEqual(TP.resolveAgentLang(plainBlock), 'en', 'plain block uses SykiI18n.getUILang() when EN');
      globalThis.document = { documentElement: { lang: 'ja-JP' } };
      assert.strictEqual(TP.resolveAgentLang(plainBlock), 'ja', 'plain block uses SykiI18n.getUILang() when JA');
    } finally {
      globalThis.SykiI18n = prevI18n;
      globalThis.document = prevDoc;
    }

    // formatDoneNextBlock EN vs JA + round-trip parseHarnessBlock
    const sess = { id: 'cc-9', label: 'bilingual', dir: '/repo/syki' };
    const enDone = TP.formatDoneNextBlock(sess, 'all green', {
      isEnglish: true,
      failedMemory: ['[Round 1 FAIL] missing guard'],
      statusText: 'PASS (approved on round 2/3)'
    });
    assert.ok(enDone.includes('- Failed Memory:'), 'EN Done/Next must use - Failed Memory:');
    assert.ok(enDone.includes('- Status: PASS (approved on round 2/3)'), 'EN Done/Next must use - Status:');
    assert.strictEqual(jpCharRe.test(enDone), false, 'EN Done/Next must contain zero Japanese characters');
    const enParsedDone = TP.parseHarnessBlock(enDone, 0);
    assert.ok(enParsedDone && enParsedDone.isEnglish === true);
    assert.deepStrictEqual(enParsedDone.failedMemory, ['[Round 1 FAIL] missing guard']);
    assert.strictEqual(enParsedDone.statusText, 'PASS (approved on round 2/3)');

    const jaDone = TP.formatDoneNextBlock(sess, 'all green', {
      isEnglish: false,
      failedMemory: ['[1回目NG] ガード漏れ'],
      statusText: 'PASS (2/3回目で承認済み)'
    });
    assert.ok(jaDone.includes('- 失敗記憶:'), 'JA Done/Next must preserve - 失敗記憶:');
    assert.ok(jaDone.includes('- 進捗: PASS (2/3回目で承認済み)'), 'JA Done/Next must preserve - 進捗:');
    const jaParsedDone = TP.parseHarnessBlock(jaDone, 0);
    assert.ok(jaParsedDone && jaParsedDone.isEnglish === false);
    assert.deepStrictEqual(jaParsedDone.failedMemory, ['[1回目NG] ガード漏れ']);
    assert.strictEqual(jaParsedDone.statusText, 'PASS (2/3回目で承認済み)');

    // Bilingual prompts (Maker, Checker, Continuation) with default criteria & echo-safety
    const enEmptyBlock = { title: 'Fix Auth', criteria: [], failedMemory: ['[Round 1 FAIL] timeout'], statusText: '1/3 Maker running', isEnglish: true };
    const enMaker = TP.buildMakerPrompt(enEmptyBlock, 'npm test', 2, 3);
    assert.ok(enMaker.includes('[Autonomous Loop Round 2/3 - Maker]'));
    assert.ok(enMaker.includes('Meet the requirements without breaking existing behavior'));
    assert.strictEqual(jpCharRe.test(enMaker), false, 'EN Maker prompt must contain zero Japanese characters');
    assert.strictEqual(TP.parseLoopSignal(enMaker, 'en'), null, 'EN Maker prompt must be echo-safe');
    assert.strictEqual(/STAGE_DONE:\s*READY/i.test(enMaker), false, 'EN Maker prompt must not contain literal STAGE_DONE: READY');

    const enChecker = TP.buildCheckerPrompt(enEmptyBlock, 'npm test', 'line\n'.repeat(400), 2, 3);
    assert.ok(enChecker.includes('[Autonomous Loop Round 2/3 - Independent Checker]'));
    assert.ok(enChecker.includes('Meet the requirements without breaking existing behavior'));
    assert.strictEqual(jpCharRe.test(enChecker), false, 'EN Checker prompt must contain zero Japanese characters');
    assert.strictEqual(TP.parseLoopSignal(enChecker, 'en'), null, 'EN Checker prompt must be echo-safe');
    assert.ok(enChecker.length <= 920, 'EN Checker prompt must stay compact (got ' + enChecker.length + ')');

    const enContExisting = TP.buildContinuationPrompt(enEmptyBlock, false);
    const enContNew = TP.buildContinuationPrompt(enEmptyBlock, true);
    assert.ok(enContExisting.includes('[Continue in Existing Session]'));
    assert.ok(enContNew.includes('[Handoff Continuation in New Session]'));
    assert.ok(enContNew.includes('Previous status: 1/3 Maker running'));
    assert.strictEqual(jpCharRe.test(enContExisting), false);
    assert.strictEqual(jpCharRe.test(enContNew), false);

    // parseLoopSignal fallback failure reason in EN vs JA
    const failEn = TP.parseLoopSignal('VERDICT: FAIL\n', 'en');
    assert.deepStrictEqual(failEn, { type: 'verdict', verdict: 'FAIL', reason: 'Verification test or criteria not met' });
    const failJa = TP.parseLoopSignal('VERDICT: FAIL\n', 'ja');
    assert.deepStrictEqual(failJa, { type: 'verdict', verdict: 'FAIL', reason: '検収テストまたは評価軸が未達成' });
  });

  // Test: full English loop lifecycle (EN prompts, EN idle nudges, EN Checker timeout, EN missing REASON, EN/JA stop-resume, EN no-AI error)
  {
    const jpCharRe = /[\u3040-\u30ff\u4e00-\u9faf]/;
    const envEn = makeMockEnv();
    const writesEn = [];
    let seqEn = 0;
    const ctrlEn = TP.createController({
      doc: envEn.doc,
      win: envEn.win,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      verdictDebounceMs: 0,
      idleTurnMs: 20,
      getLanguage: () => 'en',
      backend: {
        ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
        ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
        ptyDetectGate: async () => 'npm test',
        ptyStartWithOptions: async (_e, preset, dir) => JSON.stringify({ id: `${preset}-en-${++seqEn}`, preset, dir }),
        ptyWrite: async (id, b64) => { writesEn.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') }); },
        ptyResize: async () => {}
      }
    });
    await ctrlEn.openPane(envEn.root, { skipLauncher: true });

    const enBlock = TP.parseHarnessBlock([
      '## [ ] Harden Login Flow',
      '- Criteria:',
      '  - Reject empty password',
      '- Gate: auto',
      '- Status: pending',
      '---'
    ].join('\n'), 0);

    const loopEn = await ctrlEn.startLoop(enBlock, { workDir: '/repo', container: envEn.root, maxRounds: 3 });
    assert.strictEqual(loopEn.isEnglish, true);
    assert.strictEqual(loopEn.statusText, '1/3 Worker running (cc)');
    assert.strictEqual(jpCharRe.test(writesEn[0].text), false, 'EN Maker prompt write must have zero Japanese chars');

    // Maker 1st idle -> EN nudge, 2nd idle -> Checker
    const idleFiller = 'x'.repeat(90) + '\n? for shortcuts\n';
    const wBeforeMakerNudge = writesEn.length;
    envEn.win.__onPtyData(loopEn.makerSessionId, TP.encodeUtf8Base64(idleFiller));
    await new Promise((r) => setTimeout(r, 50));
    const makerNudges = writesEn.slice(wBeforeMakerNudge).filter((w) => w.id === loopEn.makerSessionId);
    assert.ok(makerNudges.some((w) => w.text.includes('No completion marker detected yet.')), 'expected EN Maker idle nudge');
    assert.strictEqual(makerNudges.some((w) => jpCharRe.test(w.text)), false);

    envEn.win.__onPtyData(loopEn.makerSessionId, TP.encodeUtf8Base64(idleFiller));
    await new Promise((r) => setTimeout(r, 50));
    let snap = ctrlEn.getLoopsMeta()[0];
    assert.strictEqual(snap.phase, 'checker');
    assert.strictEqual(snap.statusText, '1/3 Reviewer verifying (codex)');

    // Checker 1st idle -> EN nudge, 2nd idle -> EN timeout failure reason -> Round 2 Maker
    const wBeforeCheckerNudge = writesEn.length;
    envEn.win.__onPtyData(snap.checkerSessionId, TP.encodeUtf8Base64(idleFiller));
    await new Promise((r) => setTimeout(r, 50));
    const checkerNudges = writesEn.slice(wBeforeCheckerNudge).filter((w) => w.id === snap.checkerSessionId);
    assert.ok(checkerNudges.some((w) => w.text.includes('No verdict marker detected yet.')), 'expected EN Checker idle nudge');
    assert.strictEqual(checkerNudges.some((w) => jpCharRe.test(w.text)), false);

    envEn.win.__onPtyData(snap.checkerSessionId, TP.encodeUtf8Base64(idleFiller));
    await new Promise((r) => setTimeout(r, 50));
    snap = ctrlEn.getLoopsMeta()[0];
    assert.strictEqual(snap.phase, 'maker');
    assert.strictEqual(snap.round, 2);
    assert.deepStrictEqual(snap.failedMemory, ['[Round 1 FAIL] Reviewer returned to idle without a pass/fail decision']);

    // Round 2: Maker completes -> Checker outputs VERDICT: FAIL without REASON -> EN fallback reason
    envEn.win.__onPtyData(snap.makerSessionId, TP.encodeUtf8Base64('\nSTAGE_DONE: READY\n'));
    await new Promise((r) => setTimeout(r, 20));
    snap = ctrlEn.getLoopsMeta()[0];
    envEn.win.__onPtyData(snap.checkerSessionId, TP.encodeUtf8Base64('\nVERDICT: FAIL\n'));
    await new Promise((r) => setTimeout(r, 20));
    snap = ctrlEn.getLoopsMeta()[0];
    assert.strictEqual(snap.round, 3);
    assert.strictEqual(snap.failedMemory[1], '[Round 2 FAIL] Verification test or criteria not met');

    // Round 3: PASS -> EN statusText
    envEn.win.__onPtyData(snap.makerSessionId, TP.encodeUtf8Base64('\nSTAGE_DONE: READY\n'));
    await new Promise((r) => setTimeout(r, 20));
    envEn.win.__onPtyData(ctrlEn.getLoopsMeta()[0].checkerSessionId, TP.encodeUtf8Base64('\nVERDICT: PASS\n'));
    await new Promise((r) => setTimeout(r, 20));
    snap = ctrlEn.getLoopsMeta()[0];
    assert.strictEqual(snap.phase, 'done');
    assert.strictEqual(snap.statusText, 'Approved (round 3/3)');

    // Resume-round detection for both EN and JA stopped statusText
    const resumedEn = await ctrlEn.startLoop({
      title: 'Resume EN Task',
      criteria: [],
      isEnglish: true,
      round: 2,
      maxRounds: 3,
      statusText: 'Stopped safely by user (2/3)'
    }, { workDir: '/repo', container: envEn.root });
    assert.strictEqual(resumedEn.round, 2, 'EN stopped loop must resume at round 2');
    ctrlEn.stopLoop(resumedEn.id, true);
    assert.strictEqual(ctrlEn.getLoopsMeta().find((l) => l.id === resumedEn.id).statusText, 'Stopped immediately (2/3)');

    const resumedJa = await ctrlEn.startLoop({
      title: 'Resume JA Task',
      criteria: [],
      isEnglish: false,
      round: 2,
      maxRounds: 3,
      statusText: 'ユーザーにより安全中断 (2/3)'
    }, { workDir: '/repo', container: envEn.root });
    assert.strictEqual(resumedJa.round, 2, 'JA stopped loop must resume at round 2');
    ctrlEn.stopLoop(resumedJa.id, true);

    // No-AI-preset error in EN
    const envNoAiEn = makeMockEnv();
    const ctrlNoAiEn = TP.createController({
      doc: envNoAiEn.doc,
      win: envNoAiEn.win,
      getLanguage: () => 'en',
      backend: { ptyAvailablePresets: async () => JSON.stringify(['shell']) }
    });
    const noAiEnRes = await ctrlNoAiEn.startLoop({ title: 'EN No AI', criteria: [], isEnglish: true }, { workDir: '/repo' });
    assert.strictEqual(noAiEnRes.phase, 'failed');
    assert.strictEqual(noAiEnRes.statusText, 'No available AI agent (agy / codex / claude) found');

    passed++;
    console.log('PASS: English loop lifecycle, idle nudges, timeout/missing REASON, stop-resume, and no-AI error localize cleanly');
  }

  // Test: all five PTY context-menu error toasts localize in both EN and JA via t() while preserving err.message
  {
    const fs = require('fs');
    const path = require('path');
    const vm = require('vm');
    const i18nSrc = ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
    const i18nBox = { globalThis: {} };
    vm.runInNewContext(i18nSrc + '\nglobalThis.__I18N__ = I18N;', i18nBox);
    const dict = i18nBox.globalThis.__I18N__;
    const SykiI18n = i18nBox.globalThis.SykiI18n;

    for (const lang of ['en', 'ja']) {
      const toasts = [];
      const btns = {};
      const ids = [
        'ctx-harness-start',
        'ctx-session-dispatch',
        'ctx-session-continue-existing',
        'ctx-session-continue-new',
        'ctx-session-review'
      ];
      for (const id of ids) {
        btns[id] = { id, onclick: null, classList: createMockClassList() };
      }
      const fakeDoc = {
        documentElement: { lang },
        getElementById: (id) => btns[id] || null,
        addEventListener() {}
      };
      const fakeEd = { value: '## [ ] Fix bug\n- Criteria:\n  - pass\n---', selectionStart: 0, selectionEnd: 14, scrollTop: 0 };
      const failingCtrl = {
        startLoop: async () => { throw new Error('boom-loop'); },
        getActiveSession: () => null,
        getSessionsMeta: () => [],
        resolvePreferredAgentPreset: async () => 'cc',
        ensureAvailablePresets: async () => ['cc', 'codex'],
        startSession: async () => { throw new Error('boom-session'); }
      };
      TP.createWorkspaceBridge({
        doc: fakeDoc,
        win: { backend: {} },
        editorEl: fakeEd,
        getController: () => failingCtrl,
        ensureController: () => failingCtrl,
        getActiveTab: () => ({ id: 'tab-1', path: '', content: fakeEd.value }),
        getLanguage: () => lang,
        t: (key, params) => SykiI18n.translate(key, { dict, lang, params: typeof params === 'object' ? params : undefined }),
        showToast: (msg) => toasts.push(msg),
        hideAllContextMenus: () => {}
      });

      await btns['ctx-harness-start'].onclick();
      await btns['ctx-session-dispatch'].onclick();
      await btns['ctx-session-continue-existing'].onclick();
      await btns['ctx-session-continue-new'].onclick();
      await btns['ctx-session-review'].onclick();

      assert.strictEqual(toasts.length, 5, `expected 5 error toasts for ${lang}`);
      if (lang === 'en') {
        assert.strictEqual(toasts[0], 'Loop start failed: boom-loop');
        assert.strictEqual(toasts[1], 'Session dispatch failed: boom-session');
        assert.strictEqual(toasts[2], 'Session continue failed: boom-session');
        assert.strictEqual(toasts[3], 'New session failed: boom-session');
        assert.strictEqual(toasts[4], 'Review session failed: boom-session');
      } else {
        assert.strictEqual(toasts[0], 'ループの開始に失敗しました: boom-loop');
        assert.strictEqual(toasts[1], 'セッションへの送信に失敗しました: boom-session');
        assert.strictEqual(toasts[2], 'セッションの継続に失敗しました: boom-session');
        assert.strictEqual(toasts[3], '新規セッションの起動に失敗しました: boom-session');
        assert.strictEqual(toasts[4], 'レビューセッションの起動に失敗しました: boom-session');
      }
    }

    passed++;
    console.log('PASS: all five PTY context-menu error toasts localize in EN and JA via t() with err.message preserved');
  }

  // Test: readActiveOutput and getLatestMermaids share active buffer reading while preserving selection-first behavior
  {
    const env = makeMockEnv();
    let mockSelection = '';
    let mockLines = null;
    env.win.Terminal = function MockBufTerm() {
      this.cols = 80;
      this.rows = 24;
      this.loadAddon = () => {};
      this.open = () => {};
      this.onData = () => {};
      this.focus = () => {};
      this.write = () => {};
      this.dispose = () => env.disposed.push(this);
      this.hasSelection = () => mockSelection.length > 0;
      this.getSelection = () => mockSelection;
      Object.defineProperty(this, 'buffer', {
        get: () => {
          if (!mockLines) return null;
          return {
            active: {
              length: mockLines.length,
              getLine: (i) => mockLines[i]
            }
          };
        }
      });
    };
    const backend = {
      ptyStartWithOptions: async (explicitId, preset, dir, label) => JSON.stringify({
        id: explicitId || 'buf-sess-1',
        preset,
        dir,
        label
      }),
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root, { skipLauncher: true });

    // No active session
    assert.strictEqual(ctrl.readActiveOutput(), '');
    assert.deepStrictEqual(ctrl.getLatestMermaids(), []);
    assert.strictEqual(ctrl.getLatestMermaid(), '');

    await ctrl.startSession('shell', '/repo', { explicitId: 'buf-sess-1' });

    // Missing buffer.active returns safe empty values
    mockLines = null;
    assert.strictEqual(ctrl.readActiveOutput(), '');
    assert.deepStrictEqual(ctrl.getLatestMermaids(), []);
    assert.strictEqual(ctrl.getLatestMermaid(), '');

    // Buffer with lines (including null and non-translatable entries) and two mermaid blocks
    const mkLine = (txt) => ({ translateToString: (trimRight) => (trimRight ? txt.replace(/\s+$/, '') : txt) });
    mockLines = [
      mkLine('line-1   '),
      null,
      {},
      mkLine('```mermaid'),
      mkLine('graph TD'),
      mkLine('  A --> B'),
      mkLine('```'),
      mkLine('middle output'),
      mkLine('```mermaid'),
      mkLine('sequenceDiagram'),
      mkLine('  Alice->>Bob: Hi'),
      mkLine('```'),
      mkLine('tail-1'),
      mkLine('tail-2'),
      mkLine('   ')
    ];

    // Selection-first behavior in readActiveOutput
    mockSelection = '  selected snippet  ';
    assert.strictEqual(ctrl.readActiveOutput(2), 'selected snippet', 'non-empty selection must take precedence over buffer');

    // Whitespace-only selection falls back to active buffer lines
    mockSelection = '   \n\t  ';
    assert.strictEqual(ctrl.readActiveOutput(2), 'tail-1\ntail-2', 'whitespace-only selection must fall back to active buffer');

    // getLatestMermaids / getLatestMermaid scan active buffer lines cleanly
    mockSelection = '';
    const diagrams = ctrl.getLatestMermaids();
    assert.strictEqual(diagrams.length, 2);
    assert.ok(diagrams[0].includes('A --> B'));
    assert.ok(diagrams[1].includes('Alice->>Bob: Hi'));
    assert.strictEqual(ctrl.getLatestMermaid(), diagrams[1]);

    passed++;
    console.log('PASS: readActiveOutput and getLatestMermaids handle selection-first, missing buffers, and active buffer scans');
  }

  async function createLoopTestController(env, opts = {}) {
    const presets = opts.presets || ['cc', 'codex'];
    let seq = 0;
    const writes = opts.writes || [];
    const started = opts.started || [];
    const backend = Object.assign({
      ptyAvailablePresets: async () => JSON.stringify(presets),
      ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
      ptyDetectGate: async () => opts.gate || 'npm test',
      ptyStartWithOptions: async (_e, preset, dir, label) => {
        const id = `${preset}-${opts.idPrefix || 'loop'}-${++seq}`;
        started.push({ id, preset, dir, label });
        return JSON.stringify({ id, preset, dir, label });
      },
      ptyWrite: async (id, b64) => {
        const text = Buffer.from(b64, 'base64').toString('utf8');
        writes.push(opts.objectWrites ? { id, text } : [id, text]);
      },
      ptyResize: async () => {},
      ptyKill: async () => {}
    }, opts.backendOverrides || {});
    const ctrl = TP.createController(Object.assign({
      doc: env.doc,
      win: env.win,
      backend,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      verdictDebounceMs: 10,
      idleTurnMs: 0
    }, opts.ctrlOverrides || {}));
    await ctrl.openPane(env.root, { skipLauncher: true });
    return { ctrl, backend, writes, started };
  }

  // Test: stopRequested safe-stop transitions cleanly stop during Maker->Checker and Checker->Maker handoffs
  {
    const env = makeMockEnv();
    const { ctrl, writes, started } = await createLoopTestController(env, { idPrefix: 'stop' });

    const loop = await ctrl.startLoop(
      { title: 'SafeStopMakerToChecker', criteria: ['works'] },
      { workDir: '/repo', skipWorktree: true, maxRounds: 3, container: env.root }
    );
    assert.strictEqual(started.length, 1);
    const makerId = loop.makerSessionId;
    const writesBeforeStop = writes.length;

    // Request soft stop while Maker is running, then complete Maker
    ctrl.stopLoop(loop.id, false);
    env.win.__onPtyData(makerId, TP.encodeUtf8Base64('STAGE_DONE: READY\n'));
    await new Promise((r) => setTimeout(r, 20));

    const snap = ctrl.getLoopsMeta().find((m) => m.id === loop.id);
    assert.strictEqual(snap.phase, 'stopped', 'soft-stopped loop must enter stopped phase instead of Checker');
    assert.strictEqual(snap.statusText, 'ユーザーにより安全中断 (1/3)');
    assert.strictEqual(started.length, 1, 'Checker session must not be started after stopRequested');
    assert.strictEqual(writes.length, writesBeforeStop, 'no Checker prompt may be written after stopRequested');

    passed++;
    console.log('PASS: stopRequested safe-stop cleanly halts Maker->Checker transition without starting Checker');
  }

  // Test: Maker and Checker startup failure recovery sets failed phase, clears transitioning, and notifies listeners
  {
    // Case 1: Maker startup failure
    {
      const env = makeMockEnv();
      const loopEvents = [];
      const backend = {
        ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
        ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
        ptyDetectGate: async () => 'npm test',
        ptyStartWithOptions: async () => { throw new Error('maker spawn boom'); },
        ptyWrite: async () => {},
        ptyResize: async () => {}
      };
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        startupReadyDelayMs: 0,
        submitDelayMs: 0,
        onLoopStateChanged: (meta) => loopEvents.push({ phase: meta.phase, statusText: meta.statusText })
      });
      await ctrl.openPane(env.root, { skipLauncher: true });

      const loop = await ctrl.startLoop(
        { title: 'MakerFailRecovery', criteria: [] },
        { workDir: '/repo', skipWorktree: true, container: env.root }
      );
      assert.strictEqual(loop.phase, 'failed');
      assert.strictEqual(loop.statusText, '実行の起動に失敗しました: maker spawn boom');
      const lastEvent = loopEvents[loopEvents.length - 1];
      assert.ok(lastEvent && lastEvent.phase === 'failed');
    }

    // Case 2: Checker startup failure
    {
      const env = makeMockEnv();
      const loopEvents = [];
      let starts = 0;
      const backend = {
        ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
        ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
        ptyDetectGate: async () => 'npm test',
        ptyStartWithOptions: async (_e, preset, dir, label) => {
          starts++;
          if (starts === 2) throw new Error('checker spawn boom');
          return JSON.stringify({ id: `${preset}-ok-${starts}`, preset, dir, label });
        },
        ptyWrite: async () => {},
        ptyResize: async () => {}
      };
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        startupReadyDelayMs: 0,
        submitDelayMs: 0,
        verdictDebounceMs: 10,
        idleTurnMs: 0,
        onLoopStateChanged: (meta) => loopEvents.push({ phase: meta.phase, statusText: meta.statusText })
      });
      await ctrl.openPane(env.root, { skipLauncher: true });

      const loop = await ctrl.startLoop(
        { title: 'CheckerFailRecovery', criteria: [] },
        { workDir: '/repo', skipWorktree: true, container: env.root }
      );
      env.win.__onPtyData(loop.makerSessionId, TP.encodeUtf8Base64('STAGE_DONE: READY\n'));
      await new Promise((r) => setTimeout(r, 20));

      const snap = ctrl.getLoopsMeta().find((m) => m.id === loop.id);
      assert.strictEqual(snap.phase, 'failed');
      assert.strictEqual(snap.statusText, '検証の起動に失敗しました: checker spawn boom');
      const lastEvent = loopEvents[loopEvents.length - 1];
      assert.ok(lastEvent && lastEvent.phase === 'failed');
    }

    passed++;
    console.log('PASS: Maker and Checker startup failures transition to failed with localized status and notifications');
  }

  // Test: Checker never reuses Maker PTY session and pendingInstructionUpdate survives Checker until next Maker round
  {
    const env = makeMockEnv();
    const { ctrl, writes } = await createLoopTestController(env, { presets: ['cc'], idPrefix: 'sep' });

    // Single preset forces makerPreset === checkerPreset ('cc') to verify session separation
    const loop = await ctrl.startLoop(
      { title: 'SessionSeparation', criteria: ['initial criterion'] },
      { workDir: '/repo', skipWorktree: true, maxRounds: 3, container: env.root }
    );
    const makerId = loop.makerSessionId;
    assert.ok(makerId);

    // Update instructions during Maker phase
    assert.strictEqual(ctrl.updateLoopInstructions(loop.id, { criteria: ['updated criterion'] }), true);
    let snap = ctrl.getLoopsMeta().find((m) => m.id === loop.id);
    assert.strictEqual(snap.pendingInstructionUpdate, true);

    // Transition Maker -> Checker
    env.win.__onPtyData(makerId, TP.encodeUtf8Base64('STAGE_DONE: READY\n'));
    await new Promise((r) => setTimeout(r, 20));

    snap = ctrl.getLoopsMeta().find((m) => m.id === loop.id);
    assert.strictEqual(snap.phase, 'checker');
    assert.ok(snap.checkerSessionId, 'Checker must start its own session');
    assert.notStrictEqual(snap.checkerSessionId, makerId, 'Checker must never reuse the Maker PTY session');
    assert.strictEqual(snap.pendingInstructionUpdate, true, 'pendingInstructionUpdate must be preserved during Checker phase');

    // Checker fails -> Round 2 Maker consumes and clears pendingInstructionUpdate
    env.win.__onPtyData(snap.checkerSessionId, TP.encodeUtf8Base64('VERDICT: FAIL\nREASON: needs retry\n'));
    await new Promise((r) => setTimeout(r, 30));

    snap = ctrl.getLoopsMeta().find((m) => m.id === loop.id);
    assert.strictEqual(snap.phase, 'maker');
    assert.strictEqual(snap.round, 2);
    assert.strictEqual(snap.pendingInstructionUpdate, false, 'Maker transition must clear pendingInstructionUpdate');
    const makerPromptWrites = writes.filter(([id]) => id === makerId).map(([, text]) => text);
    assert.ok(makerPromptWrites.some((t) => t.includes('updated criterion')), 'round 2 Maker prompt must include updated instructions');

    ctrl.stopLoop(loop.id, true);
    passed++;
    console.log('PASS: Maker/Checker keep distinct PTY sessions and pendingInstructionUpdate clears only on Maker transitions');
  }

  // Test: updateHeaderUI announces discrete loop transitions via A11y.announce and keeps #btn-pty-loop-stop ARIA labels synced
  {
    const makeHeaderEl = (id) => createMockNode('div', null, { id, classes: ['hidden'] });

    const byId = {
      'pty-loop-badge': makeHeaderEl('pty-loop-badge'),
      'btn-pty-loop-stop': makeHeaderEl('btn-pty-loop-stop'),
      'btn-pty-copy-to-left': makeHeaderEl('btn-pty-copy-to-left'),
      'btn-pty-summarize-to-left': makeHeaderEl('btn-pty-summarize-to-left')
    };
    const fakeDoc = { getElementById: (id) => byId[id] || null };
    const announcements = [];
    const fakeWin = {
      A11y: {
        announce: (msg, politeness) => { announcements.push({ msg, politeness }); }
      }
    };

    let activeSession = { id: 'sess-1', title: 'Agent 1', dir: '/repo' };
    const loopsBySession = {
      'sess-1': { id: 'loop-1', phase: 'maker', round: 1, maxRounds: 3, stopRequested: false, statusText: '1/3 working' }
    };
    const fakeCtrl = {
      getActiveSession: () => activeSession,
      getLoopForSession: (sid) => loopsBySession[sid] || null
    };

    const bridge = TP.createWorkspaceBridge({
      doc: fakeDoc,
      win: fakeWin,
      getController: () => fakeCtrl,
      t: (key) => key
    });

    const badge = byId['pty-loop-badge'];
    const stopBtn = byId['btn-pty-loop-stop'];

    // 1. Maker round 1 announces once and syncs default stop label (aligned English fallback)
    bridge.updateHeaderUI(true);
    assert.strictEqual(badge.textContent, 'Loop 1/3 · Worker');
    assert.strictEqual(badge.classList.contains('hidden'), false);
    assert.strictEqual(stopBtn.classList.contains('hidden'), false);
    assert.strictEqual(stopBtn.classList.contains('stop-pending'), false);
    assert.strictEqual(stopBtn.title, 'Stop autonomous task loop (Click again to interrupt immediately)');
    assert.strictEqual(stopBtn.getAttribute('aria-label'), 'Stop autonomous task loop (Click again to interrupt immediately)');
    assert.strictEqual(stopBtn.getAttribute('data-i18n-title'), 'agentLoopStopTitle');
    assert.strictEqual(stopBtn.getAttribute('data-i18n-aria-label'), 'agentLoopStopTitle');
    assert.deepStrictEqual(announcements, [{ msg: 'Loop 1/3 · Worker', politeness: 'polite' }]);

    // 2. Duplicate updateHeaderUI for unchanged state does not re-announce
    bridge.updateHeaderUI(true);
    assert.strictEqual(announcements.length, 1);

    // 3. Maker -> Checker transition announces once
    loopsBySession['sess-1'] = { id: 'loop-1', phase: 'checker', round: 1, maxRounds: 3, stopRequested: false, statusText: '1/3 checking' };
    bridge.updateHeaderUI(true);
    bridge.updateHeaderUI(true);
    assert.strictEqual(badge.textContent, 'Loop 1/3 · Reviewer');
    assert.deepStrictEqual(announcements[1], { msg: 'Loop 1/3 · Reviewer', politeness: 'polite' });
    assert.strictEqual(announcements.length, 2);

    // 4. Stop escalation updates stop button aria-label/data-i18n keys and announces Stopping once
    loopsBySession['sess-1'] = { id: 'loop-1', phase: 'checker', round: 1, maxRounds: 3, stopRequested: true, statusText: 'Stopping after round 1/3' };
    bridge.updateHeaderUI(true);
    bridge.updateHeaderUI(true);
    assert.strictEqual(badge.textContent, 'Stopping 1/3');
    assert.strictEqual(stopBtn.classList.contains('stop-pending'), true);
    assert.strictEqual(stopBtn.title, 'Force Interrupt Current Step (ESC + Ctrl+C)');
    assert.strictEqual(stopBtn.getAttribute('aria-label'), 'Force Interrupt Current Step (ESC + Ctrl+C)');
    assert.strictEqual(stopBtn.getAttribute('data-i18n-title'), 'agentLoopStopImmediateTitle');
    assert.strictEqual(stopBtn.getAttribute('data-i18n-aria-label'), 'agentLoopStopImmediateTitle');
    assert.deepStrictEqual(announcements[2], { msg: 'Stopping 1/3', politeness: 'polite' });
    assert.strictEqual(announcements.length, 3);

    // 5. Switching out of agent mode hides and resets stop button attributes to agentLoopStopTitle
    bridge.updateHeaderUI(false);
    assert.strictEqual(stopBtn.classList.contains('hidden'), true);
    assert.strictEqual(stopBtn.classList.contains('stop-pending'), false);
    assert.strictEqual(stopBtn.getAttribute('data-i18n-title'), 'agentLoopStopTitle');
    assert.strictEqual(stopBtn.getAttribute('data-i18n-aria-label'), 'agentLoopStopTitle');
    assert.strictEqual(stopBtn.getAttribute('aria-label'), 'Stop autonomous task loop (Click again to interrupt immediately)');
    assert.strictEqual(announcements.length, 3);

    // Returning to agent mode with same state does not duplicate announcement, but restores stop-pending
    bridge.updateHeaderUI(true);
    assert.strictEqual(announcements.length, 3);
    assert.strictEqual(stopBtn.getAttribute('data-i18n-aria-label'), 'agentLoopStopImmediateTitle');

    // 6. Terminal states (stopped, done, failed) announce once and reset stop button
    loopsBySession['sess-1'] = { id: 'loop-1', phase: 'stopped', round: 1, maxRounds: 3, stopRequested: true, statusText: 'Stopped immediately (1/3)' };
    bridge.updateHeaderUI(true);
    bridge.updateHeaderUI(true);
    assert.strictEqual(badge.classList.contains('hidden'), true);
    assert.strictEqual(stopBtn.classList.contains('hidden'), true);
    assert.strictEqual(stopBtn.getAttribute('data-i18n-title'), 'agentLoopStopTitle');
    assert.strictEqual(stopBtn.getAttribute('data-i18n-aria-label'), 'agentLoopStopTitle');
    assert.strictEqual(stopBtn.getAttribute('aria-label'), 'Stop autonomous task loop (Click again to interrupt immediately)');
    assert.deepStrictEqual(announcements[3], { msg: 'Stopped immediately (1/3)', politeness: 'polite' });
    assert.strictEqual(announcements.length, 4);

    // Per-session tracking: switch to session 2 with done/failed loops
    activeSession = { id: 'sess-2', title: 'Agent 2', dir: '/repo' };
    loopsBySession['sess-2'] = { id: 'loop-2', phase: 'done', round: 2, maxRounds: 3, stopRequested: false, statusText: 'PASS (approved on round 2/3)' };
    bridge.updateHeaderUI(true);
    assert.deepStrictEqual(announcements[4], { msg: 'PASS (approved on round 2/3)', politeness: 'polite' });

    loopsBySession['sess-2'] = { id: 'loop-3', phase: 'failed', round: 3, maxRounds: 3, stopRequested: false, statusText: 'Max rounds reached (3/3 FAIL)' };
    bridge.updateHeaderUI(true);
    assert.deepStrictEqual(announcements[5], { msg: 'Max rounds reached (3/3 FAIL)', politeness: 'polite' });

    // Switching back to sess-1 does not re-announce its unchanged stopped state
    activeSession = { id: 'sess-1', title: 'Agent 1', dir: '/repo' };
    bridge.updateHeaderUI(true);
    assert.strictEqual(announcements.length, 6);

    // Guard when window.A11y is unavailable
    const noA11yBridge = TP.createWorkspaceBridge({
      doc: fakeDoc,
      win: {},
      getController: () => fakeCtrl,
      t: (key) => key
    });
    loopsBySession['sess-1'] = { id: 'loop-4', phase: 'maker', round: 1, maxRounds: 2, stopRequested: false, statusText: '' };
    noA11yBridge.updateHeaderUI(true);
    assert.strictEqual(badge.textContent, 'Loop 1/2 · Worker');

    passed++;
    console.log('PASS: updateHeaderUI deduplicates A11y.announce across loop transitions and syncs #btn-pty-loop-stop ARIA labels');
  }

  // Test: left-note loop execution reuses active running agy/shell session without spawning a new terminal or worktree
  {
    const env = makeMockEnv();
    const spawned = [];
    const writes = [];
    let worktreeCalled = 0;
    const { ctrl } = await createLoopTestController(env, {
      presets: ['agy', 'codex', 'shell'],
      gate: 'cargo test',
      writes,
      started: spawned,
      objectWrites: true,
      backendOverrides: {
        ptyPrepareWorktree: async (dir) => {
          worktreeCalled += 1;
          return JSON.stringify({ dir: dir + '/.worktrees/loop-1', isolated: true });
        }
      },
      ctrlOverrides: { verdictDebounceMs: undefined, idleTurnMs: undefined }
    });
    const activeSess = await ctrl.startSession('shell', '/repo');
    assert.strictEqual(spawned.length, 1);
    const tab = {
      id: 'tab-reuse-1',
      path: '/repo/note.md',
      content: '## [ ] Reuse Active Session\n- 条件・評価軸:\n  - keep running in existing pane\n---'
    };
    const bridge = TP.createWorkspaceBridge({
      doc: env.doc,
      win: env.win,
      editorEl: { value: tab.content, selectionStart: 0, selectionEnd: 0 },
      secondaryAgentPane: env.root,
      getController: () => ctrl,
      ensureController: () => ctrl,
      getActiveTab: () => tab,
      getTab: (id) => (id === tab.id ? tab : null),
      getTabs: () => [tab],
      getActiveTabId: () => tab.id,
      onTabTextReplaced: (t, res) => { t.content = res.text; }
    });
    const started = await bridge.startHarnessLoop({ tabId: tab.id, line: 1 });
    assert.strictEqual(started.phase, 'maker');
    assert.strictEqual(started.makerSessionId, activeSess.id, 'must reuse active running session');
    assert.strictEqual(spawned.length, 1, 'must not spawn a new terminal session when active session is running');
    assert.strictEqual(worktreeCalled, 0, 'must not create a separate worktree when reusing active session');
    assert.ok(writes.some((w) => w.id === activeSess.id && w.text.includes('Reuse Active Session')));
    ctrl.stopLoop(started.id, true);
    passed++;
    console.log('PASS: left-note loop execution reuses active running session without spawning a new terminal');
  }

  // Test: parseSuggestedDirs accepts native object arrays, string arrays, and JSON strings without throwing
  {
    const fromObjects = TP.parseSuggestedDirs([
      { path: 'C:\\repo\\syki', label: 'syki', reason: 'note' },
      { path: 'C:\\repo\\syki\\', label: 'syki', reason: 'cwd' },
      { path: 'C:\\Users\\dev', label: 'dev', reason: 'home' }
    ]);
    assert.strictEqual(fromObjects.length, 2);
    assert.deepStrictEqual(fromObjects[0], { path: 'C:\\repo\\syki', label: 'syki', reason: 'note' });
    assert.deepStrictEqual(fromObjects[1], { path: 'C:\\Users\\dev', label: 'dev', reason: 'home' });

    const fromStrings = TP.parseSuggestedDirs(['C:\\work\\app', 'C:\\Users\\dev']);
    assert.deepStrictEqual(fromStrings, [
      { path: 'C:\\work\\app', label: 'app', reason: '' },
      { path: 'C:\\Users\\dev', label: 'dev', reason: '' }
    ]);

    const fromJson = TP.parseSuggestedDirs(JSON.stringify([{ path: '/tmp/a', label: 'a', reason: 'cwd' }]));
    assert.deepStrictEqual(fromJson, [{ path: '/tmp/a', label: 'a', reason: 'cwd' }]);
    assert.deepStrictEqual(TP.parseSuggestedDirs(null), []);
    assert.deepStrictEqual(TP.parseSuggestedDirs('{bad-json'), []);
    passed++;
    console.log('PASS: parseSuggestedDirs handles native object/string arrays, JSON strings, and deduplication');
  }

  // Test: empty Working Folder list renders guided empty state in EN and JA
  {
    for (const [lang, expectedTitle, expectedHint] of [
      ['en', 'No suggested or recent folders yet.', 'Browse...'],
      ['ja', '候補フォルダや履歴はまだありません。', '参照...']
    ]) {
      const env = makeMockEnv();
      const backend = {
        ptyAvailablePresets: async () => JSON.stringify(['shell', 'cmd']),
        ptySuggestDirs: async () => [],
        ptyRecentSessions: async () => []
      };
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        t: makeI18nT(lang)
      });
      await ctrl.openPane(env.root);
      const { dirList } = getLauncherParts(env.root);
      assert.strictEqual(dirList.children.length, 1);
      assert.strictEqual(dirList.children[0].className, 'agent-dir-empty');
      const text = collectText(dirList);
      assert.ok(text.includes(expectedTitle), `expected ${lang} empty title in "${text}"`);
      assert.ok(text.includes(expectedHint), `expected ${lang} Browse hint in "${text}"`);
    }
    passed++;
    console.log('PASS: launcher renders localized empty state with fallback path and Browse guidance in EN and JA');
  }

  // Test: unavailable CLI auto-selects first available preset, blocks Launch with inline guidance, and keeps PowerShell/CMD launchable
  {
    const env = makeMockEnv();
    const launched = [];
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['shell', 'cmd']),
      ptySuggestDirs: async () => [{ path: '/repo/demo', label: 'demo', reason: 'cwd' }],
      ptyRecentSessions: async () => [],
      ptyStartWithOptions: async (explicitId, preset, dir) => {
        launched.push({ preset, dir });
        return JSON.stringify({ id: explicitId || 's-1', preset, dir, label: preset });
      },
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root);

    const { cliRow, guideEl, startBtn } = getLauncherParts(env.root);

    // Auto-selects PowerShell ('shell') when all AI CLIs are uninstalled
    const psBtn = cliRow.children[3];
    const ccBtn = cliRow.children[0];
    assert.strictEqual(psBtn._attrs['aria-pressed'], 'true', 'must auto-select PowerShell when AI CLIs are unavailable');
    assert.strictEqual(startBtn.disabled, false, 'PowerShell must remain launchable when AI CLIs are uninstalled');
    assert.strictEqual(guideEl.classList.contains('hidden'), true);

    // Inspecting unavailable Claude Code shows inline installation guidance and disables Launch
    ccBtn.onclick();
    assert.strictEqual(guideEl.classList.contains('hidden'), false, 'guidance must appear for unavailable preset');
    assert.ok(collectText(guideEl).includes('Claude Code'), 'guidance must name the selected CLI');
    assert.ok(collectText(guideEl).includes('@anthropic-ai/claude-code'), 'guidance must include install command');
    assert.strictEqual(startBtn.disabled, true, 'Launch must be disabled for unavailable CLI');
    await startBtn.onclick();
    assert.strictEqual(launched.length, 0, 'clicking Launch on unavailable CLI must not spawn a session');

    // Switching back to PowerShell hides guidance and allows launch
    psBtn.onclick();
    assert.strictEqual(guideEl.classList.contains('hidden'), true);
    assert.strictEqual(startBtn.disabled, false);
    await startBtn.onclick();
    assert.deepStrictEqual(launched, [{ preset: 'shell', dir: '/repo/demo' }]);
    passed++;
    console.log('PASS: unavailable CLI auto-selects installed shell, shows inline guidance, blocks Launch, and allows PowerShell');
  }

  // Test: agent-ctx-review passes availPresets into pickCrossModelPreset so it never selects an uninstalled CLI
  {
    const env = makeMockEnv();
    const byId = {};
    const reviewBtn = env.doc.createElement('button');
    reviewBtn.id = 'agent-ctx-review';
    byId[reviewBtn.id] = reviewBtn;
    env.doc.getElementById = (id) => byId[id] || null;

    const started = [];
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['cc', 'agy', 'shell']),
      ptySuggestDirs: async () => [{ path: '/repo/app', label: 'app', reason: 'note' }],
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        started.push({ preset, dir, label });
        return JSON.stringify({ id: explicitId || `${preset}-1`, preset, dir, label });
      },
      ptyDetectGate: async () => 'npm test',
      ptyWrite: async () => {},
      ptyResize: async () => {}
    };
    env.win.backend = backend;
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root, { skipLauncher: true });
    await ctrl.startSession('cc', '/repo/app');
    started.length = 0;

    TP.createWorkspaceBridge({
      doc: env.doc,
      win: env.win,
      secondaryAgentPane: env.root,
      agentTabContextMenu: env.doc.createElement('div'),
      getController: () => ctrl,
      ensureController: () => ctrl,
      getActiveTab: () => ({ id: 'tab-1', path: '/repo/app/note.md' }),
      editorEl: { value: '', selectionStart: 0, selectionEnd: 0 },
      hideAllContextMenus: () => {}
    });

    await reviewBtn.onclick();
    assert.strictEqual(started.length, 1);
    assert.strictEqual(started[0].preset, 'agy', 'agent-ctx-review must pick installed agy instead of uninstalled codex');
    passed++;
    console.log('PASS: agent-ctx-review passes availPresets to pickCrossModelPreset and avoids uninstalled CLIs');
  }

  // Test: Japanese UI language translates CLI heading, folder reason tags, and loop badges
  {
    const tJa = makeI18nT('ja');

    const env = makeMockEnv();
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['cc', 'shell']),
      ptySuggestDirs: async () => [
        { path: '/repo/note-dir', label: 'note-dir', reason: 'note' },
        { path: '/repo/cwd-dir', label: 'cwd-dir', reason: 'cwd' },
        { path: '/home/dev', label: 'dev', reason: 'home' }
      ],
      ptyRecentSessions: async () => []
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend, t: tJa });
    await ctrl.openPane(env.root);

    const launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
    const card = launcherEl.children[0];
    const cliLabel = card.children.find((c) => c.id === 'agent-launcher-cli-label');
    const dirList = card.children.find((c) => c.className === 'agent-dir-list');
    assert.strictEqual(cliLabel.textContent, 'CLI ツール');
    assert.strictEqual(dirList.children[0].children[1].textContent, 'ノート');
    assert.strictEqual(dirList.children[1].children[1].textContent, '作業中');
    assert.strictEqual(dirList.children[2].children[1].textContent, 'ホーム');
    assert.strictEqual(TP.formatDirReasonLabel('recent', tJa), '最近');
    assert.strictEqual(TP.formatDirReasonLabel('picked', tJa), '選択済み');

    // Verify Japanese loop badges and terminal announcements
    const announcements = [];
    const byId = {
      'pty-loop-badge': env.doc.createElement('span'),
      'btn-pty-loop-stop': env.doc.createElement('button')
    };
    env.doc.getElementById = (id) => byId[id] || null;
    env.win.A11y = { announce: (msg) => announcements.push(msg) };
    let currentLoop = { id: 'l-ja', phase: 'maker', round: 1, maxRounds: 3, stopRequested: false };
    const bridge = TP.createWorkspaceBridge({
      doc: env.doc,
      win: env.win,
      t: tJa,
      getLanguage: () => 'ja',
      getController: () => ({
        getActiveSession: () => ({ id: 's-ja', preset: 'cc', dir: '/repo' }),
        getLoopForSession: () => currentLoop
      }),
      ensureController: () => null
    });
    bridge.updateHeaderUI(true);
    assert.strictEqual(byId['pty-loop-badge'].textContent, 'ループ 1/3 · 実行');

    currentLoop = { id: 'l-ja', phase: 'checker', round: 1, maxRounds: 3, stopRequested: false };
    bridge.updateHeaderUI(true);
    assert.strictEqual(byId['pty-loop-badge'].textContent, 'ループ 1/3 · 検証');

    currentLoop = { id: 'l-ja', phase: 'checker', round: 1, maxRounds: 3, stopRequested: true };
    bridge.updateHeaderUI(true);
    assert.strictEqual(byId['pty-loop-badge'].textContent, '停止中 1/3');

    currentLoop = { id: 'l-ja', phase: 'done', round: 2, maxRounds: 3, stopRequested: false };
    bridge.updateHeaderUI(true);
    assert.strictEqual(announcements[announcements.length - 1], 'ループ 2/3 · 完了');

    currentLoop = { id: 'l-ja', phase: 'stopped', round: 2, maxRounds: 3, stopRequested: true };
    bridge.updateHeaderUI(true);
    assert.strictEqual(announcements[announcements.length - 1], 'ループ 2/3 · 停止');

    currentLoop = { id: 'l-ja', phase: 'failed', round: 2, maxRounds: 3, stopRequested: false };
    bridge.updateHeaderUI(true);
    assert.strictEqual(announcements[announcements.length - 1], 'ループ 2/3 · 失敗');

    passed++;
    console.log('PASS: Japanese localization translates CLI heading, folder reason tags, and loop badges');
  }

  // Test: concurrent loops never share PTY sessions across maker or checker phases and route PTY output exclusively
  {
    const env = makeMockEnv();
    const spawned = [];
    const writes = [];
    const worktrees = [];
    const ctxStartBtn = { onclick: null };
    const fakeDoc = {
      ...env.doc,
      getElementById: (id) => {
        if (id === 'ctx-harness-start') return ctxStartBtn;
        return env.doc.getElementById ? env.doc.getElementById(id) : null;
      }
    };
    const { ctrl } = await createLoopTestController(env, {
      presets: ['agy', 'codex', 'shell'],
      gate: 'cargo test',
      writes,
      started: spawned,
      objectWrites: true,
      backendOverrides: {
        ptySuggestDirs: async () => JSON.stringify([{ path: '/repo' }]),
        ptyPrepareWorktree: async (dir, loopId) => {
          const wtDir = `${dir}/.worktrees/${loopId}`;
          worktrees.push({ dir, loopId, wtDir });
          return JSON.stringify({ dir: wtDir, isolated: true });
        },
        ptyStartWithOptions: async (_e, preset, dir) => {
          const id = `${preset}-${spawned.length + 1}`;
          spawned.push({ id, preset, dir });
          return JSON.stringify({ id, preset, dir });
        }
      },
      ctrlOverrides: { verdictDebounceMs: undefined, idleTurnMs: undefined }
    });
    // Start an idle, unowned agent session in /repo
    const idleAgent = await ctrl.startSession('agy', '/repo');
    assert.strictEqual(ctrl.isSessionOwnedByActiveLoop(idleAgent.id), false);

    const tab1 = {
      id: 'tab-conc-1',
      path: '/repo/task1.md',
      content: '## [ ] Task One\n- Criteria:\n  - finish task one\n---'
    };
    const tab2 = {
      id: 'tab-conc-2',
      path: '/repo/task2.md',
      content: '## [ ] Task Two\n- Criteria:\n  - finish task two\n---'
    };
    const tab3 = {
      id: 'tab-conc-3',
      path: '/repo/task3.md',
      content: '## [ ] Task Three\n- Criteria:\n  - finish task three\n---'
    };
    let activeTab = tab1;
    const editorEl = { value: tab1.content, selectionStart: 0, selectionEnd: 0 };
    const bridge = TP.createWorkspaceBridge({
      doc: fakeDoc,
      win: env.win,
      editorEl,
      secondaryAgentPane: env.root,
      getController: () => ctrl,
      ensureController: () => ctrl,
      getActiveTab: () => activeTab,
      getTab: (id) => [tab1, tab2, tab3].find((t) => t.id === id) || null,
      getTabs: () => [tab1, tab2, tab3],
      getActiveTabId: () => activeTab.id,
      onTabTextReplaced: (t, res) => { t.content = res.text; if (activeTab === t) editorEl.value = res.text; }
    });

    // 1. Loop 1 reuses idle unowned agent terminal in matching directory without creating a worktree
    const loop1 = await bridge.startHarnessLoop({ tabId: tab1.id, line: 1 });
    assert.strictEqual(loop1.phase, 'maker');
    assert.strictEqual(loop1.makerSessionId, idleAgent.id, 'Loop 1 should reuse idle unowned agent session');
    assert.strictEqual(spawned.length, 1, 'Loop 1 must not spawn an extra terminal');
    assert.strictEqual(worktrees.length, 0, 'Loop 1 must not create a worktree when reusing idle session');
    assert.strictEqual(ctrl.isSessionOwnedByActiveLoop(idleAgent.id), true);

    // 2. While Loop 1 is active in maker phase, starting Loop 2 via startHarnessLoop must skip reuse and isolate
    const loop2 = await bridge.startHarnessLoop({ tabId: tab2.id, line: 1 });
    assert.strictEqual(loop2.phase, 'maker');
    assert.notStrictEqual(loop2.makerSessionId, loop1.makerSessionId, 'Loop 2 must never hijack Loop 1 makerSessionId');
    assert.strictEqual(loop2.makerPreset, 'codex');
    assert.strictEqual(worktrees.length, 1, 'Loop 2 must create an isolated worktree');
    assert.strictEqual(spawned.length, 2, 'Loop 2 must spawn its own dedicated agent session');
    assert.strictEqual(ctrl.isSessionOwnedByActiveLoop(loop2.makerSessionId), true);

    // 3. Advance Loop 1 into checker phase; verify both makerSessionId and checkerSessionId are owned
    env.win.__onPtyData(loop1.makerSessionId, TP.encodeUtf8Base64('\nSTAGE_DONE: READY\n'));
    await new Promise((r) => setTimeout(r, 30));
    const loop1CheckerSnap = ctrl.getLoopsMeta().find((l) => l.id === loop1.id);
    const loop2StillMaker = ctrl.getLoopsMeta().find((l) => l.id === loop2.id);
    assert.strictEqual(loop1CheckerSnap.phase, 'checker', 'PTY output on Loop 1 must advance Loop 1 to checker');
    assert.ok(loop1CheckerSnap.checkerSessionId, 'Loop 1 must have a checkerSessionId');
    assert.strictEqual(loop2StillMaker.phase, 'maker', 'PTY output on Loop 1 must not affect Loop 2');
    assert.strictEqual(ctrl.isSessionOwnedByActiveLoop(loop1CheckerSnap.makerSessionId), true, 'Loop 1 in checker phase still owns makerSessionId');
    assert.strictEqual(ctrl.isSessionOwnedByActiveLoop(loop1CheckerSnap.checkerSessionId), true, 'Loop 1 in checker phase owns checkerSessionId');

    // 4. Focus Loop 1's makerSessionId (while Loop 1 is in checker phase) and trigger ctx-harness-start for Task 3
    ctrl.selectSession(loop1CheckerSnap.makerSessionId);
    activeTab = tab3;
    editorEl.value = tab3.content;
    editorEl.selectionStart = 0;
    editorEl.selectionEnd = 0;
    await ctxStartBtn.onclick();
    const loop3Snap = ctrl.getLoopsMeta().find((l) => l.title === 'Task Three');
    assert.ok(loop3Snap, 'ctx-harness-start should start Loop 3');
    assert.strictEqual(loop3Snap.phase, 'maker');
    assert.notStrictEqual(loop3Snap.makerSessionId, loop1CheckerSnap.makerSessionId, 'Loop 3 must not hijack Loop 1 makerSessionId while Loop 1 is in checker phase');
    assert.notStrictEqual(loop3Snap.makerSessionId, loop1CheckerSnap.checkerSessionId, 'Loop 3 must not hijack Loop 1 checkerSessionId');
    assert.notStrictEqual(loop3Snap.makerSessionId, loop2.makerSessionId, 'Loop 3 must not hijack Loop 2 makerSessionId');

    // 5. Direct startLoop explicitly targeting Loop 1's checkerSessionId must also refuse reuse
    const loop4 = await ctrl.startLoop(
      { title: 'Task Four', criteria: ['isolate checker'] },
      { makerSessionId: loop1CheckerSnap.checkerSessionId, workDir: '/repo', submitDelayMs: 0, verdictDebounceMs: 0 }
    );
    assert.strictEqual(loop4.phase, 'maker');
    assert.notStrictEqual(loop4.makerSessionId, loop1CheckerSnap.checkerSessionId, 'startLoop must reject loop-owned checkerSessionId');
    assert.notStrictEqual(loop4.makerSessionId, loop1CheckerSnap.makerSessionId);

    // 6. Complete Loop 1 and Loop 2 independently via PTY output
    env.win.__onPtyData(loop1CheckerSnap.checkerSessionId, TP.encodeUtf8Base64('\nVERDICT: PASS\n'));
    await new Promise((r) => setTimeout(r, 30));
    const loop1Done = ctrl.getLoopsMeta().find((l) => l.id === loop1.id);
    assert.strictEqual(loop1Done.phase, 'done');
    assert.strictEqual(ctrl.isSessionOwnedByActiveLoop(loop1Done.makerSessionId), false, 'finished loop releases makerSessionId ownership');
    assert.strictEqual(ctrl.isSessionOwnedByActiveLoop(loop1Done.checkerSessionId), false, 'finished loop releases checkerSessionId ownership');

    env.win.__onPtyData(loop2.makerSessionId, TP.encodeUtf8Base64('\nSTAGE_DONE: READY\n'));
    await new Promise((r) => setTimeout(r, 30));
    const loop2Checker = ctrl.getLoopsMeta().find((l) => l.id === loop2.id);
    assert.strictEqual(loop2Checker.phase, 'checker');
    env.win.__onPtyData(loop2Checker.checkerSessionId, TP.encodeUtf8Base64('\nVERDICT: PASS\n'));
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(ctrl.getLoopsMeta().find((l) => l.id === loop2.id).phase, 'done');

    ctrl.stopLoop(loop3Snap.id, true);
    ctrl.stopLoop(loop4.id, true);
    passed++;
    console.log('PASS: concurrent loops never share PTY sessions across maker or checker phases and route PTY output exclusively');
  }

  // Test: directory mismatch with active shell terminal enforces AI preset selection, worktree isolation, and missing-agent guard
  {
    const env = makeMockEnv();
    const spawned = [];
    const worktrees = [];
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      backend: {
        ptyAvailablePresets: async () => JSON.stringify(['agy', 'codex', 'shell']),
        ptyPrepareWorktree: async (dir, loopId) => {
          const wtDir = `${dir}/.worktrees/${loopId}`;
          worktrees.push({ dir, loopId, wtDir });
          return JSON.stringify({ dir: wtDir, isolated: true });
        },
        ptyDetectGate: async () => 'npm test',
        ptyStartWithOptions: async (_e, preset, dir) => {
          const id = `${preset}-${spawned.length + 1}`;
          spawned.push({ id, preset, dir });
          return JSON.stringify({ id, preset, dir });
        },
        ptyWrite: async () => {},
        ptyResize: async () => {}
      }
    });
    await ctrl.openPane(env.root, { skipLauncher: true });
    const shellSess = await ctrl.startSession('shell', '/repo-a');
    assert.strictEqual(spawned.length, 1);

    // Start loop for /repo-b while shell terminal is active in /repo-a
    const loop = await ctrl.startLoop(
      { title: 'Dir Mismatch Task', criteria: ['never spawn shell'] },
      { makerSessionId: shellSess.id, workDir: '/repo-b', submitDelayMs: 0 }
    );
    assert.strictEqual(loop.phase, 'maker');
    assert.notStrictEqual(loop.makerSessionId, shellSess.id, 'must not reuse shell session from different directory');
    assert.strictEqual(loop.makerPreset, 'codex', 'must resolve makerPreset to available AI agent preset');
    assert.strictEqual(worktrees.length, 1, 'must prepare a git worktree when reuse is rejected');
    assert.strictEqual(worktrees[0].dir, '/repo-b');
    assert.strictEqual(spawned.length, 2);
    assert.strictEqual(spawned[1].preset, 'codex', 'must never spawn a raw shell session on directory mismatch');
    assert.strictEqual(spawned[1].dir, worktrees[0].wtDir, 'new agent session must run inside the prepared worktree');
    ctrl.stopLoop(loop.id, true);

    // When no AI agent preset is available during a directory mismatch, startLoop must fail cleanly without spawning a shell
    const envNoAi = makeMockEnv();
    const spawnedNoAi = [];
    const ctrlNoAi = TP.createController({
      doc: envNoAi.doc,
      win: envNoAi.win,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      backend: {
        ptyAvailablePresets: async () => JSON.stringify(['shell']),
        ptyStartWithOptions: async (_e, preset, dir) => {
          const id = `${preset}-${spawnedNoAi.length + 1}`;
          spawnedNoAi.push({ id, preset, dir });
          return JSON.stringify({ id, preset, dir });
        },
        ptyWrite: async () => {},
        ptyResize: async () => {}
      }
    });
    await ctrlNoAi.openPane(envNoAi.root, { skipLauncher: true });
    const shellSessNoAi = await ctrlNoAi.startSession('shell', '/repo-a');
    assert.strictEqual(spawnedNoAi.length, 1);

    const failed = await ctrlNoAi.startLoop(
      { title: 'No AI Mismatch', criteria: ['fail cleanly'] },
      { makerSessionId: shellSessNoAi.id, workDir: '/repo-b', submitDelayMs: 0 }
    );
    assert.strictEqual(failed.phase, 'failed', 'must fail cleanly when no AI agent preset is available on directory mismatch');
    assert.strictEqual(failed.makerSessionId, '', 'failed loop must not bind a makerSessionId');
    assert.strictEqual(spawnedNoAi.length, 1, 'must not spawn a raw shell session when no AI agent is available');
    assert.match(failed.statusText, /AI|agent|エージェント/i);

    passed++;
    console.log('PASS: directory mismatch with active shell terminal enforces AI preset selection, worktree isolation, and missing-agent guard');
  }

  {
    const env = makeMockEnv();
    const writes = [];
    const shown = [];
    const copied = [];
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      startupReadyDelayMs: 0,
      submitDelayMs: 0,
      showMessage: (msg, duration, opts) => { shown.push({ msg, duration, opts }); },
      copyTextToClipboard: async (text) => { copied.push(text); return true; },
      backend: {
        ptyAvailablePresets: async () => JSON.stringify(['cc', 'shell']),
        ptyStartWithOptions: async (_e, preset, dir) => JSON.stringify({ id: 'sess-pending-1', preset, dir }),
        ptyWrite: async (id, b64) => { writes.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') }); },
        ptyResize: async () => {}
      }
    });

    const prompt = 'Fix failing intent router tests in frontend/js';
    await ctrl.openPane(env.root, { pendingPrompt: prompt });
    assert.strictEqual(ctrl.getPendingPrompt(), prompt, 'openPane must stage pendingPrompt when no session is running');

    // Launcher must render the pending prompt banner with Copy and Dismiss buttons
    const launcher = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
    assert.ok(launcher, 'launcher element must exist');
    const findByClass = (node, cls) => {
      if (!node) return null;
      if (node.className && String(node.className).split(/\s+/).includes(cls)) return node;
      for (const ch of (node.children || [])) {
        const hit = findByClass(ch, cls);
        if (hit) return hit;
      }
      return null;
    };
    const pendingTextEl = findByClass(launcher, 'agent-launcher-pending-text');
    assert.ok(pendingTextEl, 'launcher must show pending prompt text');
    assert.strictEqual(pendingTextEl.textContent, prompt);

    const copyBtn = findByClass(launcher, 'agent-launcher-pending-copy');
    assert.ok(copyBtn, 'launcher banner must include Copy button');
    copyBtn.onclick();
    assert.deepStrictEqual(copied, [prompt]);

    // Starting a session must NOT auto-inject into PTY, must clear pendingPrompt, and must show confirmation toast
    await ctrl.startSession('cc', '/repo');
    assert.strictEqual(writes.length, 0, 'must never auto-inject pending prompt into PTY on session start');
    assert.strictEqual(ctrl.getPendingPrompt(), '', 'pending prompt must be cleared once handed off to confirmation toast');
    assert.strictEqual(shown.length, 1);
    assert.strictEqual(shown[0].duration, 0);
    const sendAction = shown[0].opts && Array.isArray(shown[0].opts.actions) ? shown[0].opts.actions[0] : null;
    assert.ok(sendAction && typeof sendAction.onClick === 'function', 'confirmation toast must offer Send to Agent action');

    sendAction.onClick();
    assert.strictEqual(writes.length, 1);
    assert.strictEqual(writes[0].id, 'sess-pending-1');
    assert.strictEqual(writes[0].text, TP.bracketedPaste(prompt));

    passed++;
    console.log('PASS: openPane pendingPrompt stages in launcher and offers explicit Send to Agent confirmation after session start');
  }

  // Test: ensureAvailablePresets({ force: true }) bypasses cache, updates on success, and preserves cache on failure
  {
    const env = makeMockEnv();
    let probeCount = 0;
    let mode = 'initial';
    const backend = {
      ptyAvailablePresets: async () => {
        probeCount++;
        if (mode === 'initial') return JSON.stringify(['shell', 'cmd']);
        if (mode === 'fail') throw new Error('probe failed');
        return JSON.stringify(['cc', 'shell', 'cmd']);
      }
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });

    const first = await ctrl.ensureAvailablePresets();
    assert.deepStrictEqual(first, ['shell', 'cmd']);
    assert.strictEqual(probeCount, 1);

    // Non-forced call reuses cache
    const cached = await ctrl.ensureAvailablePresets();
    assert.deepStrictEqual(cached, ['shell', 'cmd']);
    assert.strictEqual(probeCount, 1);

    // Forced call that fails preserves previous cache
    mode = 'fail';
    const preserved = await ctrl.ensureAvailablePresets({ force: true });
    assert.deepStrictEqual(preserved, ['shell', 'cmd']);
    assert.strictEqual(probeCount, 2);

    // Forced call that succeeds updates cache
    mode = 'installed';
    const refreshed = await ctrl.ensureAvailablePresets({ force: true });
    assert.deepStrictEqual(refreshed, ['cc', 'shell', 'cmd']);
    assert.strictEqual(probeCount, 3);

    // Subsequent non-forced call returns updated cache
    const afterRefresh = await ctrl.ensureAvailablePresets();
    assert.deepStrictEqual(afterRefresh, ['cc', 'shell', 'cmd']);
    assert.strictEqual(probeCount, 3);

    passed++;
    console.log('PASS: ensureAvailablePresets({ force: true }) refreshes cache on success and preserves previous cache on failure');
  }

  // Test: reopening showLauncher forces fresh availability check so newly installed CLI becomes launchable
  {
    const env = makeMockEnv();
    let available = ['shell', 'cmd'];
    let probeCount = 0;
    const backend = {
      ptyAvailablePresets: async () => {
        probeCount++;
        return JSON.stringify(available);
      },
      ptySuggestDirs: async () => [{ path: '/repo/app', label: 'app', reason: 'cwd' }],
      ptyRecentSessions: async () => []
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.showLauncher(env.root);
    assert.strictEqual(probeCount, 1);

    let launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
    let card = launcherEl.children[0];
    let cliRow = card.children.find((c) => c.className === 'agent-preset-grid');
    let guideEl = card.children.find((c) => c.className && c.className.includes('agent-preset-guidance'));
    let startBtn = card.children.find((c) => c.className === 'agent-launcher-actions')
      .children.find((c) => c.className && c.className.includes('primary'));

    // Select unavailable Claude Code -> guidance shown, Launch disabled
    cliRow.children[0].onclick();
    assert.strictEqual(cliRow.children[0]._attrs['data-available'], 'false');
    assert.strictEqual(guideEl.classList.contains('hidden'), false);
    assert.strictEqual(startBtn.disabled, true);

    // User installs Claude Code and reopens launcher without restarting app
    ctrl.hideLauncher();
    available = ['cc', 'shell', 'cmd'];
    await ctrl.showLauncher(env.root);
    assert.strictEqual(probeCount, 2, 'reopening showLauncher must force a fresh ptyAvailablePresets probe');

    card = launcherEl.children[0];
    cliRow = card.children.find((c) => c.className === 'agent-preset-grid');
    guideEl = card.children.find((c) => c.className && c.className.includes('agent-preset-guidance'));
    startBtn = card.children.find((c) => c.className === 'agent-launcher-actions')
      .children.find((c) => c.className && c.className.includes('primary'));

    assert.strictEqual(cliRow.children[0]._attrs['data-available'], 'true');
    assert.strictEqual(guideEl.classList.contains('hidden'), true, 'guidance must hide once selected preset is installed');
    assert.strictEqual(startBtn.disabled, false, 'Launch must be enabled once preset is installed');

    passed++;
    console.log('PASS: reopening showLauncher refreshes availability and enables newly installed CLI');
  }

  // Test: Copy button copies runnable install commands with EN/JA feedback and hides for non-command prose (agy)
  {
    for (const [lang, expectedCopy, expectedCopied] of [
      ['en', 'Copy', 'Copied'],
      ['ja', 'コピー', 'コピーしました']
    ]) {
      const env = makeMockEnv();
      const copied = [];
      const backend = {
        ptyAvailablePresets: async () => JSON.stringify(['shell', 'cmd']),
        ptySuggestDirs: async () => [],
        ptyRecentSessions: async () => []
      };
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        copyTextToClipboard: async (text) => { copied.push(text); return true; },
        t: makeI18nT(lang)
      });
      await ctrl.showLauncher(env.root);

      const launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
      const card = launcherEl.children[0];
      const cliRow = card.children.find((c) => c.className === 'agent-preset-grid');
      const guideEl = card.children.find((c) => c.className && c.className.includes('agent-preset-guidance'));
      const guideActions = guideEl.children.find((c) => c.className === 'agent-preset-guidance-actions');
      const copyBtn = guideActions.children[0];

      // Claude Code has runnable install command -> Copy visible and copies command
      cliRow.children[0].onclick();
      assert.strictEqual(copyBtn.classList.contains('hidden'), false, 'Copy button must be visible for cc');
      assert.strictEqual(copyBtn.textContent, expectedCopy);
      await copyBtn.onclick();
      assert.deepStrictEqual(copied, ['npm install -g @anthropic-ai/claude-code']);
      assert.strictEqual(copyBtn.textContent, expectedCopied, `Copy button must show ${lang} copied feedback`);

      // Switching to Codex resets copied label and copies Codex command
      cliRow.children[1].onclick();
      assert.strictEqual(copyBtn.classList.contains('hidden'), false, 'Copy button must be visible for codex');
      assert.strictEqual(copyBtn.textContent, expectedCopy, 'switching preset must reset copied feedback');
      await copyBtn.onclick();
      assert.strictEqual(copied[1], 'npm install -g @openai/codex');
      assert.strictEqual(copyBtn.textContent, expectedCopied);

      // Switching to Agy (prose instruction) hides Copy button
      cliRow.children[2].onclick();
      assert.strictEqual(copyBtn.classList.contains('hidden'), true, 'Copy button must be hidden for non-command prose (agy)');
    }

    passed++;
    console.log('PASS: Copy button copies runnable install commands with EN/JA feedback and hides for agy prose');
  }

  // Test: Re-check updates presets, guide, Launch, and Resume rows in place, preserves dir/error, and guards stale responses
  {
    const env = makeMockEnv();
    let probeCount = 0;
    let releaseRecheck = null;
    let nextPresets = ['shell', 'cmd'];
    const backend = {
      ptyAvailablePresets: () => {
        probeCount++;
        if (probeCount === 2) {
          return new Promise((resolve) => {
            releaseRecheck = () => resolve(JSON.stringify(nextPresets));
          });
        }
        return Promise.resolve(JSON.stringify(nextPresets));
      },
      ptySuggestDirs: async () => [
        { path: '/repo/first', label: 'first', reason: 'cwd' },
        { path: '/repo/second', label: 'second', reason: 'note' }
      ],
      ptyRecentSessions: async () => [
        { id: 'cc-1', preset: 'cc', dir: '/repo/second', label: 'work', status: 'dormant' }
      ]
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.showLauncher(env.root, { error: new Error('previous notice'), presetId: 'cc' });

    const launcherEl = env.root.children.find((c) => c.className && c.className.includes('agent-launcher'));
    const card = launcherEl.children[0];
    const errorBanner = card.children.find((c) => c.className && c.className.includes('agent-launcher-error'));
    const cliRow = card.children.find((c) => c.className === 'agent-preset-grid');
    const guideEl = card.children.find((c) => c.className && c.className.includes('agent-preset-guidance'));
    const recheckBtn = guideEl.children.find((c) => c.className === 'agent-preset-guidance-actions').children[1];
    const dirList = card.children.find((c) => c.className === 'agent-dir-list');
    const histList = card.children.find((c) => c.className === 'agent-history-list');
    const resumeStateBadge = histList.children[0].children[1];
    const resumeBtn = histList.children[0].children[2];
    const startBtn = card.children.find((c) => c.className === 'agent-launcher-actions')
      .children.find((c) => c.className && c.className.includes('primary'));
    let startFocused = false;
    startBtn.focus = () => { startFocused = true; };

    // Pick second folder and select unavailable Claude Code
    dirList.children[1].onclick();
    cliRow.children[0].onclick();
    assert.strictEqual(guideEl.classList.contains('hidden'), false);
    assert.strictEqual(startBtn.disabled, true);
    assert.strictEqual(resumeBtn.disabled, true);
    assert.strictEqual(resumeStateBadge.textContent, 'Not installed');
    assert.strictEqual(errorBanner.classList.contains('hidden'), false);

    // Click Re-check -> button disables with Checking...
    nextPresets = ['cc', 'shell', 'cmd'];
    const pRecheck = recheckBtn.onclick();
    assert.strictEqual(recheckBtn.disabled, true, 'Re-check button must be disabled while checking');
    assert.strictEqual(recheckBtn.textContent, 'Checking...');
    assert.strictEqual(probeCount, 2);

    // Complete Re-check -> updates presets, hides guide, enables Launch & Resume, preserves folder & error banner
    releaseRecheck();
    await pRecheck;
    assert.strictEqual(recheckBtn.disabled, false);
    assert.strictEqual(recheckBtn.textContent, 'Re-check');
    assert.strictEqual(cliRow.children[0]._attrs['data-available'], 'true');
    assert.strictEqual(cliRow.children[0].children.length, 1, 'Not installed badge must be removed from preset button');
    assert.strictEqual(guideEl.classList.contains('hidden'), true, 'guide must hide after preset becomes available');
    assert.strictEqual(startBtn.disabled, false, 'Launch must enable after Re-check');
    assert.strictEqual(startFocused, true, 'focus should move to Launch when guide hides after Re-check');
    assert.strictEqual(resumeBtn.disabled, false, 'Resume row must re-enable after Re-check');
    assert.strictEqual(resumeStateBadge.textContent, 'dormant', 'Resume row badge must restore dormant status');
    assert.strictEqual(dirList.children[1]._attrs['aria-pressed'], 'true', 'selected folder must be preserved across Re-check');
    assert.strictEqual(errorBanner.classList.contains('hidden'), false, 'error banner state must be preserved across Re-check');

    // Stale Re-check response after hideLauncher must be ignored
    const envStale = makeMockEnv();
    let releaseStale = null;
    let staleCalls = 0;
    const ctrlStale = TP.createController({
      doc: envStale.doc,
      win: envStale.win,
      backend: {
        ptyAvailablePresets: () => {
          staleCalls++;
          if (staleCalls === 1) return Promise.resolve(JSON.stringify(['shell', 'cmd']));
          return new Promise((resolve) => {
            releaseStale = () => resolve(JSON.stringify(['cc', 'shell', 'cmd']));
          });
        }
      }
    });
    await ctrlStale.showLauncher(envStale.root);
    const staleCard = envStale.root.children.find((c) => c.className && c.className.includes('agent-launcher')).children[0];
    const staleCliRow = staleCard.children.find((c) => c.className === 'agent-preset-grid');
    const staleGuide = staleCard.children.find((c) => c.className && c.className.includes('agent-preset-guidance'));
    const staleRecheck = staleGuide.children.find((c) => c.className === 'agent-preset-guidance-actions').children[1];
    staleCliRow.children[0].onclick();
    const pStale = staleRecheck.onclick();
    ctrlStale.hideLauncher();
    releaseStale();
    await pStale;
    assert.strictEqual(staleCliRow.children[0]._attrs['data-available'], 'false', 'stale Re-check must not mutate closed launcher DOM');

    passed++;
    console.log('PASS: Re-check updates launcher in place, preserves folder/error, and ignores stale results after close');
  }

  // Test: unavailable recent session Resume stays disabled even after another launch attempt toggles setLauncherBusy(false)
  {
    const env = makeMockEnv();
    let spawnCount = 0;
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['shell', 'cmd']),
      ptySuggestDirs: async () => [{ path: '/repo/demo', label: 'demo', reason: 'cwd' }],
      ptyRecentSessions: async () => [
        { id: 'cc-1', preset: 'cc', dir: '/repo/demo', label: 'missing-cli', status: 'dormant' },
        { id: 'sh-1', preset: 'shell', dir: '/repo/demo', label: 'ok-cli', status: 'closed' }
      ],
      ptyStartWithOptions: async () => {
        spawnCount++;
        throw new Error('temporary launch failure');
      }
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.showLauncher(env.root);

    const card = env.root.children.find((c) => c.className && c.className.includes('agent-launcher')).children[0];
    const histList = card.children.find((c) => c.className === 'agent-history-list');
    const missingBadge = histList.children[0].children[1];
    const missingResumeBtn = histList.children[0].children[2];
    const okBadge = histList.children[1].children[1];
    const okResumeBtn = histList.children[1].children[2];
    const startBtn = card.children.find((c) => c.className === 'agent-launcher-actions')
      .children.find((c) => c.className && c.className.includes('primary'));

    assert.strictEqual(missingBadge.textContent, 'Not installed');
    assert.strictEqual(missingResumeBtn.disabled, true);
    assert.strictEqual(okBadge.textContent, 'closed');
    assert.strictEqual(okResumeBtn.disabled, false);

    // Clicking disabled Resume must not spawn
    await missingResumeBtn.onclick();
    assert.strictEqual(spawnCount, 0);

    // Failing Launch toggles setLauncherBusy(true) then setLauncherBusy(false): unavailable Resume must stay disabled
    await startBtn.onclick();
    assert.strictEqual(spawnCount, 1);
    assert.strictEqual(missingResumeBtn.disabled, true, 'unavailable Resume must remain disabled after setLauncherBusy(false)');
    assert.strictEqual(okResumeBtn.disabled, false, 'available Resume must re-enable after setLauncherBusy(false)');

    passed++;
    console.log('PASS: unavailable recent session Resume stays disabled across click and setLauncherBusy(false)');
  }

  // Test: rejected backend.ptyPickFolder displays error in errorBanner with Dismiss and Retry
  {
    const env = makeMockEnv();
    let pickAttempts = 0;
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['shell', 'cmd']),
      ptySuggestDirs: async () => [{ path: '/repo/init', label: 'init', reason: 'cwd' }],
      ptyRecentSessions: async () => [],
      ptyPickFolder: async () => {
        pickAttempts++;
        if (pickAttempts === 1) throw new Error('COM dialog unavailable');
        return '/repo/picked-retry';
      }
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.showLauncher(env.root);

    const card = env.root.children.find((c) => c.className && c.className.includes('agent-launcher')).children[0];
    const errorBanner = card.children.find((c) => c.className && c.className.includes('agent-launcher-error'));
    const errorMsg = errorBanner.children[0];
    const retryBtn = errorBanner.children[1].children[0];
    const actions = card.children.find((c) => c.className === 'agent-launcher-actions');
    const browseBtn = actions.children[0];
    const dirList = card.children.find((c) => c.className === 'agent-dir-list');

    await browseBtn.onclick();
    assert.strictEqual(pickAttempts, 1);
    assert.strictEqual(errorBanner.classList.contains('hidden'), false, 'errorBanner must appear when ptyPickFolder rejects');
    assert.ok(errorMsg.textContent.includes('Could not open the folder picker.'), 'errorBanner must show folder picker error');
    assert.ok(errorMsg.textContent.includes('COM dialog unavailable'), 'errorBanner should include error detail');

    // Retry succeeds, clears error banner, and adds picked folder
    await retryBtn.onclick();
    assert.strictEqual(pickAttempts, 2);
    assert.strictEqual(errorBanner.classList.contains('hidden'), true, 'errorBanner must clear after Retry succeeds');
    assert.ok(collectText(dirList).includes('/repo/picked-retry'), 'picked folder must be added after Retry succeeds');

    passed++;
    console.log('PASS: rejected ptyPickFolder surfaces error in errorBanner with working Retry');
  }

  // Test: agent-ctx-link-note, agent-ctx-done-next, and agent-ctx-relay execute directly without hidden header buttons and guard missing sessions
  {
    const env = makeMockEnv();
    const byId = {};
    const addBtn = (id) => {
      const el = env.doc.createElement('button');
      el.id = id;
      byId[id] = el;
      return el;
    };
    ['agent-ctx-link-note', 'agent-ctx-done-next', 'agent-ctx-relay'].forEach(addBtn);
    env.doc.getElementById = (id) => byId[id] || null;

    const inserted = [];
    const toasts = [];
    const writes = [];
    const termLines = ['Build succeeded: 42 tests passed'];
    env.win.Terminal = function MockCtxTerm() {
      Object.assign(this, {
        cols: 80, rows: 24,
        loadAddon: () => {}, open: () => {}, onData: () => {}, focus: () => {}, write: () => {},
        dispose: () => env.disposed.push(this),
        hasSelection: () => false, getSelection: () => '',
        buffer: {
          active: {
            get length() { return termLines.length; },
            getLine: (i) => ({ translateToString: () => termLines[i] || '' })
          }
        }
      });
    };
    let sessionSeq = 0;
    const backend = {
      ptyStartWithOptions: async (explicitId, preset, dir, label) => {
        sessionSeq++;
        return JSON.stringify({ id: explicitId || ('pty-' + sessionSeq), preset, dir, label });
      },
      ptyWrite: async (id, b64) => {
        writes.push({ id, data: Buffer.from(b64, 'base64').toString('utf8') });
      },
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({ doc: env.doc, win: env.win, backend });
    await ctrl.openPane(env.root);

    const editorEl = {
      value: '# Notes\n',
      selectionStart: 8,
      selectionEnd: 8,
      focus: () => {},
      setSelectionRange: () => {},
      dispatchEvent: () => {}
    };

    TP.createWorkspaceBridge({
      doc: env.doc,
      win: env.win,
      editorEl,
      secondaryAgentPane: env.root,
      agentTabContextMenu: env.doc.createElement('div'),
      getController: () => ctrl,
      ensureController: () => ctrl,
      mutateEditorRange: (_ed, _start, _end, text) => { inserted.push(text); return true; },
      showMessage: (msg) => toasts.push(msg),
      showToast: (msg) => toasts.push(msg),
      hideAllContextMenus: () => {}
    });

    // Confirm no hidden header buttons exist in the DOM
    assert.strictEqual(env.doc.getElementById('btn-pty-link-to-left'), null);
    assert.strictEqual(env.doc.getElementById('btn-pty-done-next'), null);
    assert.strictEqual(env.doc.getElementById('btn-pty-sleep'), null);
    assert.strictEqual(env.doc.getElementById('btn-pty-relay'), null);

    // Case 1: no active/target session -> all 3 context menu actions guard cleanly without crashing
    byId['agent-ctx-link-note'].onclick();
    byId['agent-ctx-done-next'].onclick();
    byId['agent-ctx-relay'].onclick();
    assert.strictEqual(inserted.length, 0, 'must not insert into note when no session exists');
    assert.strictEqual(toasts.length, 0, 'must not notify relay error when no target session exists');
    assert.strictEqual(writes.length, 0, 'must not write to PTY when no session exists');

    // Case 2: 1 running session -> link-note and done-next insert into left note; relay notifies no target
    const s1 = await ctrl.startSession('cc', '/repo/app');
    env.win.__onPtyData(s1.id, TP.encodeUtf8Base64('Build succeeded: 42 tests passed\n'));

    byId['agent-ctx-link-note'].onclick();
    assert.strictEqual(inserted.length, 1, 'agent-ctx-link-note must insert session anchor directly');
    assert.ok(inserted[0].includes(s1.id), 'inserted link must reference active session id');

    byId['agent-ctx-done-next'].onclick();
    assert.strictEqual(inserted.length, 2, 'agent-ctx-done-next must insert done/next block directly');
    assert.ok(inserted[1].includes('Build succeeded: 42 tests passed'), 'done/next block must include recent terminal output');

    byId['agent-ctx-relay'].onclick();
    assert.strictEqual(toasts.length, 1, 'agent-ctx-relay must notify when fewer than 2 running sessions exist');
    assert.ok(toasts[0].includes('Open another agent session'), 'relay notification must use agentRelayNoTarget message');
    assert.strictEqual(writes.length, 0, 'agent-ctx-relay must not relay when no other running session exists');

    // Case 3: 2 running sessions -> relay sends active session output to the other session
    const s2 = await ctrl.startSession('codex', '/repo/app');
    ctrl.selectSession(s1.id);
    byId['agent-ctx-relay'].onclick();
    assert.strictEqual(writes.length, 1, 'agent-ctx-relay must relay output to the other running session');
    assert.strictEqual(writes[0].id, s2.id, 'relayed output must target the other running session');
    assert.ok(writes[0].data.includes('Build succeeded: 42 tests passed'), 'relayed payload must include active session output');

    passed++;
    console.log('PASS: agent-ctx-link-note, agent-ctx-done-next, and agent-ctx-relay execute directly without hidden header buttons');
  }

  // Test: stopLoop(id, true/false) while startSession is pending prevents sendToSession and leaves loop stopped
  {
    for (const immediate of [true, false]) {
      const env = makeMockEnv();
      const writes = [];
      let resolveStart = null;
      const startStarted = new Promise((r) => {
        env._onStartCalled = r;
      });
      const backend = {
        ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
        ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
        ptyDetectGate: async () => 'npm test',
        ptyStartWithOptions: async (_e, preset, dir, label) => {
          env._onStartCalled();
          return new Promise((resolve) => {
            resolveStart = () => resolve(JSON.stringify({ id: `${preset}-pending-${immediate}`, preset, dir, label }));
          });
        },
        ptyWrite: async (id, b64) => { writes.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') }); },
        ptyResize: async () => {}
      };
      let seenLoopId = '';
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        startupReadyTimeoutMs: 5000,
        submitDelayMs: 0,
        onLoopStateChanged: (meta) => { if (!seenLoopId && meta && meta.id) seenLoopId = meta.id; }
      });
      await ctrl.openPane(env.root, { skipLauncher: true });

      const loopPromise = ctrl.startLoop(
        { title: `StopDuringStart-${immediate}`, criteria: ['ok'] },
        { workDir: '/repo', skipWorktree: true, maxRounds: 2, container: env.root }
      );
      await startStarted;
      assert.ok(seenLoopId, 'loop ID must be registered before startSession resolves');

      const stopped = ctrl.stopLoop(seenLoopId, immediate);
      assert.strictEqual(stopped, true);

      resolveStart();
      const result = await loopPromise;
      assert.strictEqual(result.phase, 'stopped', `phase must be stopped after stopLoop(..., ${immediate}) during startSession`);
      assert.strictEqual(writes.length, 0, `no prompt may be sent after stopLoop(..., ${immediate}) during startSession`);
      assert.strictEqual(ctrl.getSessionsMeta().length, 1, 'terminal tab must remain open after stopLoop');
    }

    passed++;
    console.log('PASS: stopLoop(true/false) during startSession cancels prompt dispatch and keeps loop stopped');
  }

  // Test: stopLoop(id, true) while waitForSessionReady is pending wakes immediately without waiting for timeout and sends no prompt
  {
    const env = makeMockEnv();
    const writes = [];
    let startedSessionId = '';
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
      ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
      ptyDetectGate: async () => 'npm test',
      ptyStartWithOptions: async (_e, preset, dir, label) => {
        startedSessionId = `${preset}-ready-stop`;
        return JSON.stringify({ id: startedSessionId, preset, dir, label });
      },
      ptyWrite: async (id, b64) => { writes.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') }); },
      ptyResize: async () => {}
    };
    let seenLoopId = '';
    const ctrl = TP.createController(Object.assign({
      doc: env.doc, win: env.win, backend,
      startupReadyTimeoutMs: 5000, submitDelayMs: 10
    }, { onLoopStateChanged: (m) => { if (!seenLoopId && m && m.id) seenLoopId = m.id; } }));
    await ctrl.openPane(env.root, { skipLauncher: true });

    const t0 = Date.now();
    const loopPromise = ctrl.startLoop(
      { title: 'StopDuringReady', criteria: ['ok'] },
      { workDir: '/repo', skipWorktree: true, maxRounds: 2, container: env.root }
    );
    // Wait a tick for startSession to finish and enter waitForSessionReady
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(startedSessionId, 'session should be started and awaiting readiness');
    assert.ok(seenLoopId, 'loop ID should be available');

    ctrl.stopLoop(seenLoopId, true);
    const result = await loopPromise;
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 1000, `stopLoop during waitForSessionReady must wake immediately (took ${elapsed}ms)`);
    assert.strictEqual(result.phase, 'stopped', 'loop must remain in stopped phase');
    const promptWrites = writes.filter((w) => w.text !== '\x1b\x03');
    assert.strictEqual(promptWrites.length, 0, 'no prompt may be sent when stopped during waitForSessionReady');

    passed++;
    console.log('PASS: stopLoop(true) during waitForSessionReady wakes immediately without sending a prompt');
  }

  // Test: early PTY exit during waitForSessionReady marks loop failed with exit code and allows retrying same heading
  {
    for (const lang of ['ja', 'en']) {
      const env = makeMockEnv();
      const writes = [];
      let spawnSeq = 0;
      const backend = {
        ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
        ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
        ptyDetectGate: async () => 'npm test',
        ptyStartWithOptions: async (_e, preset, dir, label) => {
          spawnSeq += 1;
          return JSON.stringify({ id: `${preset}-crash-${lang}-${spawnSeq}`, preset, dir, label });
        },
        ptyWrite: async (id, b64) => { writes.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') }); },
        ptyResize: async () => {}
      };
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        getLanguage: () => lang,
        startupReadyTimeoutMs: 5000,
        startupReadyDelayMs: 0,
        submitDelayMs: 10
      });
      await ctrl.openPane(env.root, { skipLauncher: true });

      const t0 = Date.now();
      const firstPromise = ctrl.startLoop(
        { title: 'CrashDuringReady', heading: '## [ ] CrashDuringReady', criteria: ['ok'] },
        { notePath: '/note.md', workDir: '/repo', skipWorktree: true, maxRounds: 2, container: env.root }
      );
      await new Promise((r) => setTimeout(r, 20));
      const crashedSessId = `cc-crash-${lang}-1`;
      env.win.__onPtyExit(crashedSessId, 1, 'crash');
      const firstLoop = await firstPromise;
      const elapsed = Date.now() - t0;

      assert.ok(elapsed < 1000, `early PTY exit must wake waitForSessionReady immediately (took ${elapsed}ms)`);
      assert.strictEqual(firstLoop.phase, 'failed', 'early PTY exit must mark loop as failed');
      assert.ok(firstLoop.statusText.includes('1'), `statusText must include exit code 1 (got: ${firstLoop.statusText})`);
      assert.strictEqual(writes.length, 0, 'no prompt may be sent to crashed session');
      assert.strictEqual(await ctrl.waitForSessionReady(crashedSessId), false, 'waitForSessionReady must resolve false for exited session');
      assert.strictEqual(await ctrl.waitForSessionReady('nonexistent-session'), false, 'waitForSessionReady must resolve false for missing session');

      // Starting a fresh loop for the same note and heading must succeed instead of returning the crashed loop
      const retryPromise = ctrl.startLoop(
        { title: 'CrashDuringReady', heading: '## [ ] CrashDuringReady', criteria: ['ok'] },
        { notePath: '/note.md', workDir: '/repo', skipWorktree: true, maxRounds: 2, container: env.root }
      );
      await new Promise((r) => setTimeout(r, 20));
      const retrySessId = `cc-crash-${lang}-2`;
      env.win.__onPtyData(retrySessId, TP.encodeUtf8Base64('ready> '));
      const retryLoop = await retryPromise;

      assert.notStrictEqual(retryLoop.id, firstLoop.id, 'retry must create a fresh loop rather than returning the failed one');
      assert.strictEqual(retryLoop.phase, 'maker', 'fresh loop must enter maker phase');
      assert.ok(writes.some((w) => w.id === retrySessId), 'fresh loop must dispatch prompt to new session');
    }

    passed++;
    console.log('PASS: early PTY exit during waitForSessionReady fails immediately with exit code and allows retry');
  }

  // Test: closing terminal session during waitForSessionReady invalidates transition token and exits cleanly
  {
    const env = makeMockEnv();
    const writes = [];
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
      ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
      ptyDetectGate: async () => 'npm test',
      ptyStartWithOptions: async (_e, preset, dir, label) => JSON.stringify({ id: `${preset}-close-ready`, preset, dir, label }),
      ptyClose: async () => {},
      ptyWrite: async (id, b64) => { writes.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') }); },
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend,
      startupReadyTimeoutMs: 5000,
      submitDelayMs: 10
    });
    await ctrl.openPane(env.root, { skipLauncher: true });

    const t0 = Date.now();
    const loopPromise = ctrl.startLoop(
      { title: 'CloseDuringReady', criteria: ['ok'] },
      { workDir: '/repo', skipWorktree: true, maxRounds: 2, container: env.root }
    );
    await new Promise((r) => setTimeout(r, 20));
    await ctrl.closeSession('cc-close-ready');
    const result = await loopPromise;
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 1000, `closeSession during waitForSessionReady must wake immediately (took ${elapsed}ms)`);
    assert.strictEqual(result.phase, 'stopped', 'closing session during readiness must leave loop stopped');
    assert.strictEqual(writes.length, 0, 'no prompt may be sent to closed session');

    passed++;
    console.log('PASS: closeSession during waitForSessionReady wakes readiness and cancels prompt dispatch');
  }

  // Test: sendToSession returning false marks loop failed and notifies loop state listeners
  {
    const env = makeMockEnv();
    const events = [];
    const backend = {
      ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
      ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
      ptyDetectGate: async () => 'npm test',
      ptyStartWithOptions: async (_e, preset, dir, label) => JSON.stringify({ id: `${preset}-send-fail`, preset, dir, label }),
      // Omit ptyWrite so sendToSession returns false
      ptyResize: async () => {}
    };
    const ctrl = TP.createController({
      doc: env.doc,
      win: env.win,
      backend,
      startupReadyTimeoutMs: 0,
      submitDelayMs: 0,
      onLoopStateChanged: (meta) => events.push({ phase: meta.phase, statusText: meta.statusText })
    });
    await ctrl.openPane(env.root, { skipLauncher: true });

    const loop = await ctrl.startLoop(
      { title: 'SendFailure', criteria: ['ok'] },
      { workDir: '/repo', skipWorktree: true, maxRounds: 2, container: env.root }
    );

    assert.strictEqual(loop.phase, 'failed', 'loop must transition to failed when sendToSession returns false');
    const last = events[events.length - 1];
    assert.ok(last && last.phase === 'failed', 'onLoopStateChanged must be notified with failed phase');

    passed++;
    console.log('PASS: sendToSession failure transitions loop to failed and notifies listeners');
  }

  // Test: workspace bridge error toasts route through showMessage with { important: true },
  // non-error hints stay non-important, and cfg.showToast fallback preserves opts forwarding
  {
    const makeBridgeHarness = ({ withShowMessage = true, withShowToast = true, hasRunning = true } = {}) => {
      const showMessageCalls = [];
      const showToastCalls = [];
      const btns = {};
      const ids = [
        'agent-ctx-admin-shell',
        'ctx-harness-start',
        'ctx-session-dispatch',
        'ctx-session-continue-existing',
        'ctx-session-continue-new',
        'ctx-session-review'
      ];
      for (const id of ids) {
        btns[id] = { id, onclick: null, classList: createMockClassList() };
      }
      const fakeDoc = {
        documentElement: { lang: 'en' },
        getElementById: (id) => btns[id] || null,
        addEventListener() {}
      };
      const fakeEd = { value: '## [ ] Fix bug\n- Criteria:\n  - pass\n---', selectionStart: 0, selectionEnd: 14, scrollTop: 0 };
      let loopMode = 'throw';
      const ctrl = {
        hasRunningSession: () => hasRunning,
        startLoop: async () => {
          if (loopMode === 'failed_status') return { phase: 'failed', statusText: 'Loop failed status' };
          throw new Error('boom-loop');
        },
        getActiveSession: () => null,
        getSessionsMeta: () => [],
        resolvePreferredAgentPreset: async () => 'cc',
        ensureAvailablePresets: async () => ['cc', 'codex'],
        startSession: async () => { throw new Error('boom-session'); }
      };
      const cfg = {
        doc: fakeDoc,
        win: { backend: {} },
        editorEl: fakeEd,
        agentTabContextMenu: { classList: createMockClassList() },
        getController: () => ctrl,
        ensureController: () => ctrl,
        getActiveTab: () => ({ id: 'tab-1', path: '', content: fakeEd.value }),
        getLanguage: () => 'en',
        t: (key, fallback, params) => {
          const p = (fallback && typeof fallback === 'object') ? fallback : params;
          const base = (typeof fallback === 'string') ? fallback : key;
          return p && p.err ? `${key}:${p.err}` : base;
        },
        hideAllContextMenus: () => {}
      };
      if (withShowMessage) cfg.showMessage = (msg, ms, opts) => showMessageCalls.push({ msg, ms, opts });
      if (withShowToast) cfg.showToast = (msg, ms, opts) => showToastCalls.push({ msg, ms, opts });

      TP.createWorkspaceBridge(cfg);
      return { btns, fakeEd, showMessageCalls, showToastCalls, setLoopMode: (m) => { loopMode = m; } };
    };

    // 1. Both showMessage and showToast provided (production app.js shape):
    //    showMessage wins, all error paths pass { important: true }, hints stay non-important.
    const h = makeBridgeHarness({ withShowMessage: true, withShowToast: true, hasRunning: true });

    await h.btns['agent-ctx-admin-shell'].onclick();
    assert.strictEqual(h.showMessageCalls.length, 1, 'handleContextStartError must route to showMessage even when showToast is present');
    assert.strictEqual(h.showToastCalls.length, 0, 'showMessage must take precedence over showToast');
    assert.strictEqual(h.showMessageCalls[0].ms, 4500);
    assert.deepStrictEqual(h.showMessageCalls[0].opts, { important: true });

    // Six context-menu error paths
    h.setLoopMode('failed_status');
    await h.btns['ctx-harness-start'].onclick();
    h.setLoopMode('throw');
    await h.btns['ctx-harness-start'].onclick();
    await h.btns['ctx-session-dispatch'].onclick();
    await h.btns['ctx-session-continue-existing'].onclick();
    await h.btns['ctx-session-continue-new'].onclick();
    await h.btns['ctx-session-review'].onclick();

    assert.strictEqual(h.showMessageCalls.length, 7, 'all six context-menu error paths must call showMessage');
    for (let i = 1; i < 7; i++) {
      assert.strictEqual(h.showMessageCalls[i].ms, 5000, `error call ${i} must use 5000ms duration`);
      assert.deepStrictEqual(h.showMessageCalls[i].opts, { important: true }, `error call ${i} must pass { important: true }`);
    }

    // Non-error hints must stay non-important
    h.fakeEd.value = '';
    h.fakeEd.selectionStart = 0;
    h.fakeEd.selectionEnd = 0;
    await h.btns['ctx-harness-start'].onclick();
    await h.btns['ctx-session-dispatch'].onclick();
    assert.strictEqual(h.showMessageCalls.length, 9, 'both non-error hints must call showMessage');
    assert.strictEqual(Boolean(h.showMessageCalls[7].opts && h.showMessageCalls[7].opts.important), false, 'agentHarnessNoTask must stay non-important');
    assert.strictEqual(Boolean(h.showMessageCalls[8].opts && h.showMessageCalls[8].opts.important), false, 'agentDispatchNoText must stay non-important');

    // 2. Fallback when only cfg.showToast is provided (no cfg.showMessage):
    //    handleContextStartError (no active session, no launcher) and context-menu errors still forward { important: true }.
    const fallbackH = makeBridgeHarness({ withShowMessage: false, withShowToast: true, hasRunning: false });
    await fallbackH.btns['agent-ctx-admin-shell'].onclick();
    await fallbackH.btns['ctx-harness-start'].onclick();
    assert.strictEqual(fallbackH.showToastCalls.length, 2, 'toast() must fall back to cfg.showToast when cfg.showMessage is absent');
    assert.deepStrictEqual(fallbackH.showToastCalls[0].opts, { important: true }, 'handleContextStartError fallback must forward { important: true }');
    assert.deepStrictEqual(fallbackH.showToastCalls[1].opts, { important: true }, 'context-menu error fallback must forward { important: true }');

    passed++;
    console.log('PASS: workspace bridge error toasts pass { important: true }, hints stay non-important, and showToast fallback forwards opts');
  }

  // Test: localized PTY exit notice (EN/JA with and without error) and Enter-to-restart in place
  {
    function makeInteractiveEnv() {
      const env = makeMockEnv();
      const terms = [];
      function InteractiveTerm() {
        this.cols = 80;
        this.rows = 24;
        this.writes = [];
        this.focused = 0;
        this.dataCb = null;
        this.keyCb = null;
        this.selection = '';
        this.loadAddon = () => {};
        this.open = () => {};
        this.onData = (cb) => { this.dataCb = cb; };
        this.attachCustomKeyEventHandler = (cb) => { this.keyCb = cb; };
        this.hasSelection = () => Boolean(this.selection);
        this.getSelection = () => this.selection;
        this.focus = () => { this.focused++; };
        this.write = (data) => { this.writes.push(String(data)); };
        this.dispose = () => { env.disposed.push(this); };
        terms.push(this);
      }
      env.win.Terminal = InteractiveTerm;
      env.terms = terms;
      return env;
    }

    // 1. EN exit notice + Enter restart in place + in-flight guard + non-Enter / modifier / copy ignore
    {
      const env = makeInteractiveEnv();
      const starts = [];
      const ptyWrites = [];
      const copied = [];
      let releaseSecondStart = null;
      const backend = {
        ptyStartWithOptions: (explicitId, preset, dir, label, cliSessionId, resume) => {
          starts.push({ explicitId, preset, dir, label, cliSessionId, resume });
          if (starts.length === 2) {
            return new Promise((resolve) => {
              releaseSecondStart = () => resolve(JSON.stringify({
                id: explicitId || 'cc-1',
                preset,
                dir,
                label,
                cliSessionId
              }));
            });
          }
          return Promise.resolve(JSON.stringify({
            id: explicitId || 'cc-1',
            preset,
            dir,
            label,
            cliSessionId: cliSessionId || 'cli-orig'
          }));
        },
        ptyWrite: (id, b64) => { ptyWrites.push({ id, text: Buffer.from(b64, 'base64').toString('utf8') }); },
        ptyResize: async () => {}
      };
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        getLanguage: () => 'en',
        t: makeI18nT('en'),
        copyTextToClipboard: async (txt) => { copied.push(txt); return true; }
      });
      await ctrl.openPane(env.root, { skipLauncher: true });
      await ctrl.startSession('cc', '/repo-en', { explicitId: 'cc-1', label: 'Fix Auth', cliSessionId: 'cli-42' });
      const firstTerm = env.terms[0];

      env.win.__onPtyExit('cc-1', 1, 'killed');
      assert.strictEqual(ctrl.hasRunningSession(), false);
      const exitOut = firstTerm.writes.join('');
      assert.ok(exitOut.includes('Process exited with code 1 (killed). Press Enter to restart.'), 'EN exit notice must include code, error, and Enter hint');
      assert.strictEqual(exitOut.includes('[process exited with code'), false, 'hardcoded English exit string must be removed');

      // Non-Enter keys and Ctrl+C copy must NOT restart or write to PTY
      firstTerm.selection = 'error log line';
      assert.strictEqual(firstTerm.keyCb({ type: 'keydown', key: 'c', ctrlKey: true }), false);
      assert.deepStrictEqual(copied, ['error log line']);
      firstTerm.dataCb('a');
      firstTerm.dataCb('\x03');
      // Modified Enter must be blocked by custom key handler
      assert.strictEqual(firstTerm.keyCb({ type: 'keydown', key: 'Enter', ctrlKey: true }), false);
      assert.strictEqual(firstTerm.keyCb({ type: 'keydown', key: 'Enter', shiftKey: true }), false);
      assert.strictEqual(starts.length, 1, 'non-Enter, copy, and modified Enter must not trigger restart');
      assert.strictEqual(ptyWrites.length, 0, 'closed PTY must not receive bytes');

      // Plain Enter triggers restart; repeated Enter while in flight is ignored
      assert.strictEqual(firstTerm.keyCb({ type: 'keydown', key: 'Enter' }), true);
      firstTerm.dataCb('\r');
      firstTerm.dataCb('\r');
      firstTerm.dataCb('\n');
      await new Promise((r) => setTimeout(r, 0));
      assert.strictEqual(starts.length, 2, 'repeated Enter while restarting must not duplicate launches');
      assert.deepStrictEqual(starts[1], {
        explicitId: 'cc-1',
        preset: 'cc',
        dir: '/repo-en',
        label: 'Fix Auth',
        cliSessionId: 'cli-42',
        resume: false
      });

      releaseSecondStart();
      await new Promise((r) => setTimeout(r, 10));
      const meta = ctrl.getSessionsMeta();
      assert.strictEqual(meta.length, 1, 'restart must replace exited tab in place without duplicates');
      assert.strictEqual(meta[0].id, 'cc-1');
      assert.strictEqual(meta[0].running, true);
      assert.strictEqual(meta[0].label, 'Fix Auth');
      assert.strictEqual(env.disposed.length, 1, 'old exited terminal must be disposed after replacement');
      assert.ok(env.terms[1].focused >= 1, 'restarted terminal must receive focus');
    }

    // 2. JA exit notice (no error detail) + restart failure keeps exited terminal visible and allows retry
    {
      const env = makeInteractiveEnv();
      const notifications = [];
      let attempts = 0;
      const backend = {
        ptyStartWithOptions: async (explicitId, preset, dir, label, cliSessionId) => {
          attempts++;
          if (attempts === 2) throw new Error('ENOENT: claude not found');
          return JSON.stringify({
            id: explicitId || 'cc-ja',
            preset,
            dir,
            label,
            cliSessionId
          });
        },
        ptyWrite: async () => {},
        ptyResize: async () => {}
      };
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        getLanguage: () => 'ja',
        t: makeI18nT('ja'),
        showMessage: (msg, ms, opts) => { notifications.push({ msg, ms, opts }); }
      });
      await ctrl.openPane(env.root, { skipLauncher: true });
      await ctrl.startSession('cc', '/repo-ja', { explicitId: 'cc-ja', label: 'JAタブ' });
      const firstTerm = env.terms[0];

      env.win.__onPtyExit('cc-ja', 0, '');
      const exitOut = firstTerm.writes.join('');
      assert.ok(exitOut.includes('プロセスが終了しました (終了コード 0)。Enter キーで再起動します。'), 'JA exit notice must be localized');

      // Enter triggers restart -> fails -> shows localized toast and keeps exited terminal intact
      firstTerm.dataCb('\n');
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(notifications.length, 1, 'failed restart must notify user');
      assert.strictEqual(notifications[0].opts && notifications[0].opts.important, true);
      assert.ok(notifications[0].msg.includes('見つかりません'), 'startup error toast must be localized in JA');
      assert.strictEqual(ctrl.getSessionsMeta().length, 1, 'exited session must stay open after restart failure');
      assert.strictEqual(ctrl.getSessionsMeta()[0].running, false);
      assert.strictEqual(env.disposed.includes(firstTerm), false, 'exited terminal view must remain undisposed for reading output');

      // Retrying with Enter succeeds after failure
      firstTerm.dataCb('\r');
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(ctrl.getSessionsMeta().length, 1);
      assert.strictEqual(ctrl.getSessionsMeta()[0].running, true);
      assert.strictEqual(env.disposed.includes(firstTerm), true, 'old exited terminal disposed once retry succeeds');
    }

    passed++;
    console.log('PASS: localized PTY exit notice (EN/JA) and Enter-to-restart handle in-place replace, guards, and failure recovery');
  }

  // Test: autonomous loop tooltips, announcements, TaskManager, and failure toasts contain zero Maker/Checker/VERDICT jargon in EN and JA
  {
    const jargonRe = /\b(Maker|Checker|VERDICT)\b/;
    for (const lang of ['en', 'ja']) {
      const env = makeMockEnv();
      const tLang = makeI18nT(lang);
      const taskUpdates = [];
      const announcements = [];
      const toasts = [];
      env.win.TaskManager = {
        snapshot: () => ({ running: [] }),
        addTask: (item) => { taskUpdates.push({ kind: 'add', item }); },
        updateTask: (id, patch) => { taskUpdates.push({ kind: 'update', id, patch }); }
      };
      env.win.A11y = {
        announce: (msg, politeness) => { announcements.push({ msg, politeness }); }
      };

      const byId = {
        'pty-loop-badge': createMockNode('span', null, { id: 'pty-loop-badge', className: 'hidden' }),
        'btn-pty-loop-stop': createMockNode('button', null, { id: 'btn-pty-loop-stop', className: 'hidden' }),
        'btn-pty-mermaid-preview': createMockNode('button', null, { id: 'btn-pty-mermaid-preview', className: 'hidden' }),
        'btn-pty-copy-to-left': createMockNode('button', null, { id: 'btn-pty-copy-to-left', className: 'hidden' }),
        'btn-pty-summarize-to-left': createMockNode('button', null, { id: 'btn-pty-summarize-to-left', className: 'hidden' })
      };
      const fakeDoc = {
        ...env.doc,
        getElementById: (id) => byId[id] || null
      };

      let seq = 0;
      let bridge = null;
      const ctrl = TP.createController({
        doc: fakeDoc,
        win: env.win,
        getLanguage: () => lang,
        t: tLang,
        startupReadyDelayMs: 0,
        submitDelayMs: 0,
        verdictDebounceMs: 0,
        idleTurnMs: 15,
        onLoopStateChanged: (meta) => {
          if (bridge) bridge.handleLoopStateChanged(meta);
        },
        backend: {
          ptyAvailablePresets: async () => JSON.stringify(['cc', 'codex']),
          ptyPrepareWorktree: async (dir) => JSON.stringify({ dir, isolated: false }),
          ptyDetectGate: async () => 'npm test',
          ptyStartWithOptions: async (_e, preset, dir, label) => JSON.stringify({ id: `${preset}-${lang}-${++seq}`, preset, dir, label }),
          ptyWrite: async () => {},
          ptyResize: async () => {}
        }
      });
      bridge = TP.createWorkspaceBridge({
        doc: fakeDoc,
        win: env.win,
        getLanguage: () => lang,
        t: tLang,
        getController: () => ctrl,
        ensureController: () => ctrl,
        showMessage: (msg, ms, opts) => { toasts.push({ msg, ms, opts }); }
      });

      await ctrl.openPane(env.root, { skipLauncher: true });
      const loop = await ctrl.startLoop(
        { title: 'Clean Loop Copy', criteria: ['pass'], isEnglish: lang === 'en' },
        { workDir: '/repo', container: env.root, maxRounds: 2 }
      );
      bridge.updateHeaderUI(true);
      assert.strictEqual(jargonRe.test(byId['pty-loop-badge'].textContent), false, `${lang} maker badge must not contain jargon`);
      assert.strictEqual(jargonRe.test(byId['pty-loop-badge'].title), false, `${lang} maker tooltip must not contain jargon`);

      // Transition to checker, then crash checker PTY to verify failure status
      env.win.__onPtyData(loop.makerSessionId, TP.encodeUtf8Base64('\nSTAGE_DONE: READY\n'));
      await new Promise((r) => setTimeout(r, 20));
      const checkerSnap = ctrl.getLoopsMeta()[0];
      ctrl.selectSession(checkerSnap.checkerSessionId);
      bridge.updateHeaderUI(true);
      assert.strictEqual(jargonRe.test(byId['pty-loop-badge'].textContent), false, `${lang} checker badge must not contain jargon`);
      assert.strictEqual(jargonRe.test(byId['pty-loop-badge'].title), false, `${lang} checker tooltip must not contain jargon`);
      assert.strictEqual(jargonRe.test(ctrl.getSessionById(checkerSnap.checkerSessionId).label), false, `${lang} checker session label must not contain jargon`);

      env.win.__onPtyExit(checkerSnap.checkerSessionId, 2, 'boom');
      bridge.updateHeaderUI(true);
      const failedSnap = ctrl.getLoopsMeta()[0];
      assert.strictEqual(failedSnap.phase, 'failed');
      assert.strictEqual(jargonRe.test(failedSnap.statusText), false, `${lang} failed statusText must not contain jargon: ${failedSnap.statusText}`);

      for (const a of announcements) {
        assert.strictEqual(jargonRe.test(a.msg), false, `${lang} announcement must not contain jargon: ${a.msg}`);
      }
      for (const u of taskUpdates) {
        const fields = u.kind === 'add'
          ? [u.item.badgeText, u.item.agent]
          : [u.patch.badgeText, u.patch.lastOutput, u.patch.error];
        for (const f of fields) {
          if (f) assert.strictEqual(jargonRe.test(f), false, `${lang} TaskManager field must not contain jargon: ${f}`);
        }
      }
    }

    passed++;
    console.log('PASS: autonomous loop tooltips, announcements, TaskManager, and failure statuses are localized without Maker/Checker/VERDICT jargon in EN and JA');
  }

  // Test: unified agent-ctx-loop-start error handling, ptyRename rejection rollback, and localized reveal-folder error
  {
    // 1. agent-ctx-loop-start handles phase: 'failed' and thrown errors via shared helper (showMessage + showToast fallback)
    const makeTerminalCtxHarness = ({ lang = 'en', withShowMessage = true, withShowToast = true, revealErr = null } = {}) => {
      const showMessageCalls = [];
      const showToastCalls = [];
      const btns = {};
      const ids = ['agent-ctx-loop-start', 'agent-ctx-reveal-explorer', 'ctx-harness-start'];
      for (const id of ids) {
        btns[id] = { id, onclick: null, classList: createMockClassList() };
      }
      const fakeDoc = {
        documentElement: { lang },
        getElementById: (id) => btns[id] || null,
        addEventListener() {}
      };
      const fakeEd = { value: '## [ ] Fix bug\n- Criteria:\n  - pass\n---', selectionStart: 0, selectionEnd: 14, scrollTop: 0 };
      let loopMode = 'failed_status';
      const targetSession = { id: 'cc-1', preset: 'cc', dir: '/missing/folder', running: true, label: 'Work' };
      const ctrl = {
        hasRunningSession: () => true,
        getActiveSession: () => targetSession,
        getSessionById: (id) => (id === targetSession.id ? targetSession : null),
        getSessionsMeta: () => [targetSession],
        startLoop: async () => {
          if (loopMode === 'failed_status') {
            return {
              phase: 'failed',
              statusText: lang === 'ja'
                ? '利用可能な AI エージェント (agy / codex / claude) が見つかりません'
                : 'No available AI agent (agy / codex / claude) found'
            };
          }
          throw new Error('backend loop crash');
        }
      };
      const cfg = {
        doc: fakeDoc,
        win: {
          backend: {
            showInFileExplorer: async () => {
              if (revealErr) throw revealErr;
            }
          }
        },
        editorEl: fakeEd,
        agentTabContextMenu: { classList: createMockClassList() },
        getController: () => ctrl,
        ensureController: () => ctrl,
        getActiveTab: () => ({ id: 'tab-1', path: '', content: fakeEd.value }),
        getLanguage: () => lang,
        t: makeI18nT(lang),
        hideAllContextMenus: () => {}
      };
      if (withShowMessage) cfg.showMessage = (msg, ms, opts) => showMessageCalls.push({ msg, ms, opts });
      if (withShowToast) cfg.showToast = (msg, ms, opts) => showToastCalls.push({ msg, ms, opts });
      TP.createWorkspaceBridge(cfg);
      return { btns, showMessageCalls, showToastCalls, setLoopMode: (m) => { loopMode = m; } };
    };

    for (const lang of ['en', 'ja']) {
      const h = makeTerminalCtxHarness({ lang, revealErr: new Error('ENOENT: path not found') });

      // agent-ctx-loop-start: phase === 'failed'
      h.setLoopMode('failed_status');
      await h.btns['agent-ctx-loop-start'].onclick();
      assert.strictEqual(h.showMessageCalls.length, 1, `${lang}: agent-ctx-loop-start phase:failed must notify user`);
      assert.strictEqual(h.showMessageCalls[0].ms, 5000);
      assert.deepStrictEqual(h.showMessageCalls[0].opts, { important: true });
      assert.ok(
        h.showMessageCalls[0].msg.includes(lang === 'ja' ? '利用可能な AI エージェント' : 'No available AI agent'),
        `${lang}: agent-ctx-loop-start phase:failed must show localized statusText`
      );

      // agent-ctx-loop-start: thrown error
      h.setLoopMode('throw');
      await h.btns['agent-ctx-loop-start'].onclick();
      assert.strictEqual(h.showMessageCalls.length, 2, `${lang}: agent-ctx-loop-start rejection must notify user`);
      assert.strictEqual(h.showMessageCalls[1].ms, 5000);
      assert.deepStrictEqual(h.showMessageCalls[1].opts, { important: true });
      assert.ok(
        h.showMessageCalls[1].msg.includes(lang === 'ja' ? 'ループの開始に失敗しました' : 'Loop start failed')
          && h.showMessageCalls[1].msg.includes('backend loop crash'),
        `${lang}: agent-ctx-loop-start rejection must use localized agentLoopStartFailed`
      );

      // agent-ctx-reveal-explorer: rejected showInFileExplorer shows localized wrapper, not raw error alone
      await h.btns['agent-ctx-reveal-explorer'].onclick();
      assert.strictEqual(h.showMessageCalls.length, 3, `${lang}: agent-ctx-reveal-explorer rejection must notify user`);
      assert.deepStrictEqual(h.showMessageCalls[2].opts, { important: true });
      assert.notStrictEqual(h.showMessageCalls[2].msg, 'ENOENT: path not found', `${lang}: reveal failure must not show raw error string directly`);
      assert.ok(
        h.showMessageCalls[2].msg.includes(lang === 'ja' ? 'フォルダを開けませんでした' : 'Failed to open folder')
          && h.showMessageCalls[2].msg.includes('ENOENT: path not found'),
        `${lang}: reveal failure must use localized agentRevealFolderFailed`
      );
    }

    // showToast fallback when showMessage is absent (consolidated notifyMessage -> toast)
    const fallbackH = makeTerminalCtxHarness({ lang: 'en', withShowMessage: false, withShowToast: true, revealErr: new Error('disk offline') });
    await fallbackH.btns['agent-ctx-reveal-explorer'].onclick();
    assert.strictEqual(fallbackH.showToastCalls.length, 1, 'reveal failure must fall back to showToast when showMessage is absent');
    assert.deepStrictEqual(fallbackH.showToastCalls[0].opts, { important: true });
    assert.ok(fallbackH.showToastCalls[0].msg.includes('Failed to open folder'), 'showToast fallback must use localized agentRevealFolderFailed');

    // 2. renameSession / beginRenameSession rollback on ptyRename rejection (EN and JA)
    for (const lang of ['en', 'ja']) {
      const env = makeMockEnv();
      const messages = [];
      const changedSnapshots = [];
      const backend = {
        ptyStartWithOptions: async (explicitId, preset, dir, label) => JSON.stringify({
          id: explicitId || 'cc-1',
          preset,
          dir,
          label
        }),
        ptyRename: async () => { throw new Error('ipc write denied'); },
        ptyWrite: async () => {},
        ptyResize: async () => {}
      };
      const ctrl = TP.createController({
        doc: env.doc,
        win: env.win,
        backend,
        getLanguage: () => lang,
        t: makeI18nT(lang),
        showMessage: (msg, ms, opts) => messages.push({ msg, ms, opts }),
        onSessionsChanged: (meta) => changedSnapshots.push(meta)
      });
      await ctrl.openPane(env.root, { skipLauncher: true });
      const s1 = await ctrl.startSession('cc', '/repo', { explicitId: 'cc-1', label: 'Original' });
      const changesBefore = changedSnapshots.length;

      // Direct renameSession returns false, preserves label, restores via notifyChange, notifies user
      const ok = await ctrl.renameSession(s1.id, 'Renamed');
      assert.strictEqual(ok, false, `${lang}: renameSession must return false on ptyRename rejection`);
      assert.strictEqual(ctrl.getSessionById(s1.id).label, 'Original', `${lang}: s.label must remain unchanged on ptyRename rejection`);
      assert.ok(changedSnapshots.length > changesBefore, `${lang}: notifyChange must fire on ptyRename rejection to restore tab UI`);
      assert.strictEqual(changedSnapshots[changedSnapshots.length - 1][0].label, 'Original', `${lang}: restored tab metadata must keep persisted label`);
      assert.strictEqual(messages.length, 1, `${lang}: rename failure must notify user`);
      assert.deepStrictEqual(messages[0].opts, { important: true });
      assert.ok(
        messages[0].msg.includes(lang === 'ja' ? 'セッション名の変更に失敗しました' : 'Session rename failed')
          && messages[0].msg.includes('ipc write denied'),
        `${lang}: rename failure must use localized agentSessionRenameFailed`
      );

      // Inline beginRenameSession commit rolls back cleanly without mutating label
      assert.strictEqual(ctrl.beginRenameSession(s1.id), true);
      const floatWrap = env.root.children.find((c) => c.className === 'agent-rename-floating');
      const renameInput = floatWrap.children[0];
      renameInput.value = 'Draft Name';
      renameInput.onkeydown({ key: 'Enter', stopPropagation() {}, preventDefault() {} });
      await new Promise((r) => setTimeout(r, 0));
      assert.strictEqual(ctrl.getSessionById(s1.id).label, 'Original', `${lang}: inline rename commit must keep previous label on rejection`);
      assert.strictEqual(messages.length, 2, `${lang}: inline rename failure must notify user`);
    }

    passed++;
    console.log('PASS: agent-ctx-loop-start errors, ptyRename rejection rollback, and showInFileExplorer localized errors work in EN and JA');
  }

  console.log('\n' + passed + ' passed, 0 failed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
