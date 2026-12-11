const assert = require('node:assert/strict');
const WorkspaceTree = require('./workspace_tree.js');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('buildWorkspaceTree constructs sorted nested hierarchy from slash-normalized entries', () => {
  const tree = WorkspaceTree.buildWorkspaceTree([
    { path: '/vault/README.md', relPath: 'README.md', title: 'README.md' },
    { path: '/vault/projects/roadmap.md', relPath: 'projects/roadmap.md', title: 'roadmap.md' },
    { path: '/vault/projects/architecture.md', relPath: 'projects\\architecture.md', title: 'architecture.md' },
    { path: '/vault/daily/2026-12-10.md', relPath: 'daily/2026-12-10.md', title: '2026-12-10.md' },
    { path: '/vault/projects/sub/deep.md', relPath: 'projects/sub/deep.md', title: 'deep.md' },
  ]);

  // Folders first (alphabetically: daily, projects), then root files (README.md)
  assert.equal(tree.length, 3);
  assert.equal(tree[0].type, 'folder');
  assert.equal(tree[0].name, 'daily');
  assert.equal(tree[1].type, 'folder');
  assert.equal(tree[1].name, 'projects');
  assert.equal(tree[2].type, 'file');
  assert.equal(tree[2].name, 'README.md');

  // Inside projects: subfolder `sub` first, then files `architecture.md`, `roadmap.md`
  const projKids = tree[1].children;
  assert.equal(projKids.length, 3);
  assert.equal(projKids[0].type, 'folder');
  assert.equal(projKids[0].name, 'sub');
  assert.equal(projKids[0].children[0].relPath, 'projects/sub/deep.md');
  assert.equal(projKids[1].name, 'architecture.md');
  assert.equal(projKids[2].name, 'roadmap.md');
});

test('filterWorkspaceTree preserves ancestor folders and matches filename or relPath', () => {
  const tree = WorkspaceTree.buildWorkspaceTree([
    { path: '/vault/README.md', relPath: 'README.md' },
    { path: '/vault/projects/roadmap.md', relPath: 'projects/roadmap.md' },
    { path: '/vault/daily/2026-12-10.md', relPath: 'daily/2026-12-10.md' },
  ]);

  const byFile = WorkspaceTree.filterWorkspaceTree(tree, 'road');
  assert.equal(byFile.length, 1);
  assert.equal(byFile[0].name, 'projects');
  assert.equal(byFile[0].children.length, 1);
  assert.equal(byFile[0].children[0].name, 'roadmap.md');

  const byFolder = WorkspaceTree.filterWorkspaceTree(tree, 'daily');
  assert.equal(byFolder.length, 1);
  assert.equal(byFolder[0].name, 'daily');
  assert.equal(byFolder[0].children.length, 1);
});

test('controller supports expand/collapse, active highlight, keyboard navigation, refresh, and new note', () => {
  const listeners = { tree: {}, filter: {}, newBtn: {}, refreshBtn: {}, collapseBtn: {} };
  const rowsFocused = [];
  let openedNode = null;
  let refreshedRoot = null;
  let createdInRoot = null;
  let visibilityEvents = [];

  const sidebarEl = {
    hidden: true,
    classList: {
      toggle(cls, force) {
        if (cls === 'hidden') sidebarEl.hidden = !!force;
      }
    }
  };
  const titleEl = { textContent: '', title: '' };
  const filterInput = {
    value: '',
    addEventListener(type, fn) { listeners.filter[type] = fn; },
    focus() {}
  };
  let renderedHtml = '';
  let mockRows = [];
  const treeEl = {
    get innerHTML() { return renderedHtml; },
    set innerHTML(val) {
      renderedHtml = val;
      const matches = [...val.matchAll(/data-idx="(\d+)"/g)];
      mockRows = matches.map((m) => {
        const idx = m[1];
        const attrs = { 'data-idx': idx, tabindex: '-1' };
        return {
          getAttribute(k) { return attrs[k] ?? null; },
          setAttribute(k, v) { attrs[k] = String(v); },
          closest(sel) { return sel === '.workspace-tree-row' ? this : null; },
          focus() { rowsFocused.push(Number(idx)); }
        };
      });
    },
    querySelectorAll() { return mockRows; },
    addEventListener(type, fn) { listeners.tree[type] = fn; }
  };
  const btnNewNote = { addEventListener(type, fn) { listeners.newBtn[type] = fn; } };
  const btnRefresh = { addEventListener(type, fn) { listeners.refreshBtn[type] = fn; } };
  const btnCollapse = { addEventListener(type, fn) { listeners.collapseBtn[type] = fn; } };

  const ctrl = WorkspaceTree.create({
    onOpenFile: (node) => { openedNode = node; },
    onRefresh: (root) => { refreshedRoot = root; },
    onCreateNote: (root) => { createdInRoot = root; },
    onVisibilityChange: (open) => { visibilityEvents.push(open); },
    dom: { sidebarEl, titleEl, filterInput, treeEl, btnNewNote, btnRefresh, btnCollapse }
  });

  ctrl.setWorkspace('/home/user/notes-vault', [
    { path: '/home/user/notes-vault/projects/roadmap.md', relPath: 'projects/roadmap.md', title: 'roadmap.md' },
    { path: '/home/user/notes-vault/README.md', relPath: 'README.md', title: 'README.md' },
  ]);
  ctrl.setActivePath('/home/user/notes-vault/projects/roadmap.md');
  ctrl.setOpen(true);

  assert.equal(titleEl.textContent, 'notes-vault');
  assert.equal(sidebarEl.hidden, false);
  assert.deepEqual(visibilityEvents, [true]);
  assert.ok(renderedHtml.includes('workspace-tree-file active'), 'active file must be highlighted');

  // Visible rows: [0: folder projects (expanded), 1: file roadmap.md, 2: file README.md]
  assert.equal(ctrl.getVisibleNodes().length, 3);

  // ArrowLeft on expanded folder `projects` collapses it
  listeners.tree.keydown({
    key: 'ArrowLeft',
    target: mockRows[0],
    preventDefault() {}
  });
  assert.equal(ctrl.getVisibleNodes().length, 2);

  // ArrowRight on collapsed folder `projects` expands it again
  listeners.tree.keydown({
    key: 'ArrowRight',
    target: mockRows[0],
    preventDefault() {}
  });
  assert.equal(ctrl.getVisibleNodes().length, 3);

  // ArrowDown from index 0 focuses index 1 (roadmap.md), then Enter opens it
  listeners.tree.keydown({
    key: 'ArrowDown',
    target: mockRows[0],
    preventDefault() {}
  });
  assert.equal(rowsFocused[rowsFocused.length - 1], 1);

  listeners.tree.keydown({
    key: 'Enter',
    target: mockRows[1],
    preventDefault() {}
  });
  assert.ok(openedNode && openedNode.relPath === 'projects/roadmap.md');

  // Header buttons
  listeners.newBtn.click();
  assert.equal(createdInRoot, '/home/user/notes-vault');
  listeners.refreshBtn.click();
  assert.equal(refreshedRoot, '/home/user/notes-vault');
  listeners.collapseBtn.click();
  assert.equal(sidebarEl.hidden, true);
  assert.equal(ctrl.isOpen(), false);
});

(async () => {
  for (const { name, fn } of tests) {
    await fn();
  }
  console.log(`PASS: workspace_tree_test (${tests.length}/${tests.length})`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
