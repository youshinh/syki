// Lazy-loaded Workspace Explorer sidebar tree (on-demand feature group: workspace).
// Builds a hierarchical directory tree from scanFolderFiles entries, supports folder expand/collapse,
// filename filtering, active-tab path highlighting, keyboard navigation, refresh, and new-note creation.
(function (global) {
  'use strict';

  function normalizeRelPath(relPath) {
    return String(relPath || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/');
  }

  function normalizePathKey(p) {
    const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    return s.toLowerCase();
  }

  function folderBasename(rootPath) {
    const clean = String(rootPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean) return '';
    const idx = clean.lastIndexOf('/');
    return idx >= 0 ? clean.slice(idx + 1) : clean;
  }

  function compareNodes(a, b) {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
  }

  function sortTree(nodes) {
    nodes.sort(compareNodes);
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].type === 'folder' && nodes[i].children) {
        sortTree(nodes[i].children);
      }
    }
    return nodes;
  }

  // Converts flat scanFolderFiles entries ({ path, relPath, title, snippet }) into a sorted nested tree.
  function buildWorkspaceTree(entries) {
    const rootChildren = [];
    const folderMap = new Map();

    const list = Array.isArray(entries) ? entries : [];
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (!entry) continue;
      const rel = normalizeRelPath(entry.relPath || entry.title || '');
      if (!rel) continue;
      const parts = rel.split('/').filter(Boolean);
      if (parts.length === 0) continue;

      let parentChildren = rootChildren;
      let parentRel = '';
      for (let depth = 0; depth < parts.length - 1; depth++) {
        const seg = parts[depth];
        const folderRel = parentRel ? `${parentRel}/${seg}` : seg;
        let folderNode = folderMap.get(folderRel);
        if (!folderNode) {
          folderNode = {
            type: 'folder',
            name: seg,
            relPath: folderRel,
            parentRel: parentRel,
            depth: depth,
            children: []
          };
          folderMap.set(folderRel, folderNode);
          parentChildren.push(folderNode);
        }
        parentChildren = folderNode.children;
        parentRel = folderRel;
      }

      const fileName = parts[parts.length - 1];
      parentChildren.push({
        type: 'file',
        name: fileName,
        relPath: rel,
        parentRel: parentRel,
        depth: parts.length - 1,
        path: entry.path || '',
        title: entry.title || fileName,
        snippet: entry.snippet || ''
      });
    }

    return sortTree(rootChildren);
  }

  function filterWorkspaceTree(nodes, rawQuery) {
    const q = String(rawQuery || '').trim().toLowerCase();
    if (!q) return nodes || [];

    function filterList(items) {
      const out = [];
      for (let i = 0; i < items.length; i++) {
        const node = items[i];
        if (node.type === 'folder') {
          const folderMatch = node.name.toLowerCase().includes(q) || node.relPath.toLowerCase().includes(q);
          const filteredKids = folderMatch ? node.children : filterList(node.children || []);
          if (filteredKids.length > 0) {
            out.push(Object.assign({}, node, { children: filteredKids }));
          }
        } else {
          if (
            node.name.toLowerCase().includes(q) ||
            node.relPath.toLowerCase().includes(q)
          ) {
            out.push(node);
          }
        }
      }
      return out;
    }

    return filterList(nodes || []);
  }

  function flattenVisibleNodes(nodes, expandedSet, forceExpandAll) {
    const out = [];
    function walk(items) {
      for (let i = 0; i < items.length; i++) {
        const node = items[i];
        out.push(node);
        if (node.type === 'folder') {
          const isOpen = !!forceExpandAll || (expandedSet && expandedSet.has(node.relPath));
          if (isOpen && node.children && node.children.length > 0) {
            walk(node.children);
          }
        }
      }
    }
    walk(nodes || []);
    return out;
  }

  function create(deps) {
    const d = deps || {};
    const t = typeof d.t === 'function' ? d.t : (k) => k;
    const escapeHtml = typeof d.escapeHtml === 'function'
      ? d.escapeHtml
      : (s) => String(s || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
    const onOpenFile = typeof d.onOpenFile === 'function' ? d.onOpenFile : () => {};
    const onRefresh = typeof d.onRefresh === 'function' ? d.onRefresh : () => {};
    const onCreateNote = typeof d.onCreateNote === 'function' ? d.onCreateNote : () => {};
    const onVisibilityChange = typeof d.onVisibilityChange === 'function' ? d.onVisibilityChange : () => {};
    const onReturnFocusToEditor = typeof d.onReturnFocusToEditor === 'function' ? d.onReturnFocusToEditor : () => {};
    const dom = d.dom || {};

    const sidebarEl = dom.sidebarEl || (typeof document !== 'undefined' ? document.getElementById('workspace-sidebar') : null);
    const titleEl = dom.titleEl || (typeof document !== 'undefined' ? document.getElementById('workspace-sidebar-title') : null);
    const filterInput = dom.filterInput || (typeof document !== 'undefined' ? document.getElementById('workspace-filter-input') : null);
    const treeEl = dom.treeEl || (typeof document !== 'undefined' ? document.getElementById('workspace-tree') : null);
    const btnNewNote = dom.btnNewNote || (typeof document !== 'undefined' ? document.getElementById('btn-workspace-new-note') : null);
    const btnRefresh = dom.btnRefresh || (typeof document !== 'undefined' ? document.getElementById('btn-workspace-refresh') : null);
    const btnCollapse = dom.btnCollapse || (typeof document !== 'undefined' ? document.getElementById('btn-workspace-collapse') : null);

    let rootPath = '';
    let treeNodes = [];
    let visibleNodes = [];
    let expandedFolders = new Set();
    let activePathKey = '';
    let filterQuery = '';
    let focusedRelPath = '';
    let open = false;

    function expandTopLevelByDefault(nodes) {
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].type === 'folder') {
          expandedFolders.add(nodes[i].relPath);
        }
      }
    }

    function expandAncestorsForPath(pathKey) {
      if (!pathKey) return;
      function walk(items, ancestors) {
        for (let i = 0; i < items.length; i++) {
          const node = items[i];
          if (node.type === 'file') {
            if (normalizePathKey(node.path) === pathKey) {
              for (let a = 0; a < ancestors.length; a++) expandedFolders.add(ancestors[a]);
              return true;
            }
          } else if (node.children) {
            if (walk(node.children, ancestors.concat(node.relPath))) return true;
          }
        }
        return false;
      }
      walk(treeNodes, []);
    }

    function render() {
      if (titleEl) {
        const base = folderBasename(rootPath) || t('workspaceDefaultTitle') || 'Workspace';
        titleEl.textContent = base;
        titleEl.title = rootPath || base;
      }
      if (!treeEl) return;

      const isFiltering = filterQuery.trim().length > 0;
      const filtered = isFiltering ? filterWorkspaceTree(treeNodes, filterQuery) : treeNodes;
      visibleNodes = flattenVisibleNodes(filtered, expandedFolders, isFiltering);

      if (visibleNodes.length === 0) {
        const emptyMsg = isFiltering
          ? (t('workspaceFilterEmpty') || 'No matching files')
          : (t('workspaceEmpty') || 'No notes in this folder');
        treeEl.innerHTML = `<div class="workspace-tree-empty" role="presentation">${escapeHtml(emptyMsg)}</div>`;
        return;
      }

      if (!focusedRelPath || !visibleNodes.some((n) => n.relPath === focusedRelPath)) {
        const activeNode = activePathKey
          ? visibleNodes.find((n) => n.type === 'file' && normalizePathKey(n.path) === activePathKey)
          : null;
        focusedRelPath = activeNode ? activeNode.relPath : visibleNodes[0].relPath;
      }

      const chevronSvg = '<svg class="workspace-tree-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg>';

      const htmlParts = [];
      for (let i = 0; i < visibleNodes.length; i++) {
        const node = visibleNodes[i];
        const tabIdx = node.relPath === focusedRelPath ? '0' : '-1';
        const padStyle = `--tree-depth:${node.depth}`;
        if (node.type === 'folder') {
          const isExp = isFiltering || expandedFolders.has(node.relPath);
          htmlParts.push(
            `<button type="button" class="workspace-tree-row workspace-tree-folder${isExp ? ' expanded' : ''}" role="treeitem" aria-expanded="${isExp ? 'true' : 'false'}" aria-level="${node.depth + 1}" tabindex="${tabIdx}" data-idx="${i}" data-type="folder" data-rel="${escapeHtml(node.relPath)}" style="${padStyle}">${chevronSvg}<span class="workspace-tree-label">${escapeHtml(node.name)}</span></button>`
          );
        } else {
          const isActive = !!activePathKey && normalizePathKey(node.path) === activePathKey;
          htmlParts.push(
            `<button type="button" class="workspace-tree-row workspace-tree-file${isActive ? ' active' : ''}" role="treeitem" aria-selected="${isActive ? 'true' : 'false'}" aria-level="${node.depth + 1}" tabindex="${tabIdx}" data-idx="${i}" data-type="file" data-rel="${escapeHtml(node.relPath)}" data-path="${escapeHtml(node.path)}" title="${escapeHtml(node.relPath)}" style="${padStyle}"><span class="workspace-tree-label">${escapeHtml(node.name)}</span></button>`
          );
        }
      }
      treeEl.innerHTML = htmlParts.join('');
    }

    function focusRowByIndex(idx) {
      if (!treeEl || idx < 0 || idx >= visibleNodes.length) return;
      focusedRelPath = visibleNodes[idx].relPath;
      const rows = treeEl.querySelectorAll('.workspace-tree-row');
      for (let i = 0; i < rows.length; i++) {
        rows[i].setAttribute('tabindex', i === idx ? '0' : '-1');
      }
      const target = rows[idx];
      if (target && typeof target.focus === 'function') {
        target.focus();
      }
    }

    function toggleFolder(relPath, shouldFocus) {
      if (expandedFolders.has(relPath)) {
        expandedFolders.delete(relPath);
      } else {
        expandedFolders.add(relPath);
      }
      focusedRelPath = relPath;
      render();
      if (shouldFocus) {
        const idx = visibleNodes.findIndex((n) => n.relPath === relPath);
        if (idx >= 0) focusRowByIndex(idx);
      }
    }

    function setOpen(nextOpen) {
      const want = !!nextOpen;
      open = want;
      if (sidebarEl && sidebarEl.classList) {
        sidebarEl.classList.toggle('hidden', !want);
      }
      if (typeof document !== 'undefined' && document.body && document.body.classList) {
        document.body.classList.toggle('workspace-sidebar-open', want);
      }
      onVisibilityChange(want);
    }

    function toggle() {
      setOpen(!open);
      return open;
    }

    function setWorkspace(nextRootPath, entries) {
      const nextKey = normalizePathKey(nextRootPath);
      const changedRoot = nextKey !== normalizePathKey(rootPath);
      rootPath = nextRootPath || '';
      treeNodes = buildWorkspaceTree(entries);
      if (changedRoot) {
        expandedFolders = new Set();
        filterQuery = '';
        if (filterInput) filterInput.value = '';
        expandTopLevelByDefault(treeNodes);
      }
      if (activePathKey) expandAncestorsForPath(activePathKey);
      render();
    }

    function setActivePath(filePath) {
      const nextKey = normalizePathKey(filePath);
      if (nextKey === activePathKey) return;
      activePathKey = nextKey;
      if (activePathKey) expandAncestorsForPath(activePathKey);
      render();
    }

    function handleTreeKeydown(e) {
      if (!e || e.isComposing || e.keyCode === 229) return;
      if (visibleNodes.length === 0) return;

      const target = e.target && typeof e.target.closest === 'function'
        ? e.target.closest('.workspace-tree-row')
        : null;
      let idx = target ? parseInt(target.getAttribute('data-idx'), 10) : -1;
      if (isNaN(idx) || idx < 0 || idx >= visibleNodes.length) {
        idx = visibleNodes.findIndex((n) => n.relPath === focusedRelPath);
        if (idx < 0) idx = 0;
      }
      const node = visibleNodes[idx];

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        focusRowByIndex(Math.min(visibleNodes.length - 1, idx + 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        focusRowByIndex(Math.max(0, idx - 1));
      } else if (e.key === 'Home') {
        e.preventDefault();
        focusRowByIndex(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        focusRowByIndex(visibleNodes.length - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (node.type === 'folder') {
          if (!expandedFolders.has(node.relPath) && !filterQuery.trim()) {
            expandedFolders.add(node.relPath);
            focusedRelPath = node.relPath;
            render();
            const nextIdx = visibleNodes.findIndex((n) => n.relPath === node.relPath);
            if (nextIdx >= 0) focusRowByIndex(nextIdx);
          } else if (idx + 1 < visibleNodes.length && visibleNodes[idx + 1].parentRel === node.relPath) {
            focusRowByIndex(idx + 1);
          }
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (node.type === 'folder' && expandedFolders.has(node.relPath) && !filterQuery.trim()) {
          expandedFolders.delete(node.relPath);
          focusedRelPath = node.relPath;
          render();
          const nextIdx = visibleNodes.findIndex((n) => n.relPath === node.relPath);
          if (nextIdx >= 0) focusRowByIndex(nextIdx);
        } else if (node.parentRel) {
          const parentIdx = visibleNodes.findIndex((n) => n.type === 'folder' && n.relPath === node.parentRel);
          if (parentIdx >= 0) focusRowByIndex(parentIdx);
        }
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (node.type === 'folder') {
          toggleFolder(node.relPath, true);
        } else {
          onOpenFile(node);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onReturnFocusToEditor();
      }
    }

    if (treeEl) {
      treeEl.addEventListener('click', (e) => {
        const row = e.target && typeof e.target.closest === 'function'
          ? e.target.closest('.workspace-tree-row')
          : null;
        if (!row) return;
        const idx = parseInt(row.getAttribute('data-idx'), 10);
        if (isNaN(idx) || !visibleNodes[idx]) return;
        const node = visibleNodes[idx];
        focusedRelPath = node.relPath;
        if (node.type === 'folder') {
          toggleFolder(node.relPath, false);
        } else {
          onOpenFile(node);
        }
      });
      treeEl.addEventListener('keydown', handleTreeKeydown);
    }

    if (filterInput) {
      filterInput.addEventListener('input', () => {
        filterQuery = filterInput.value || '';
        render();
      });
      filterInput.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'ArrowDown') {
          if (visibleNodes.length > 0) {
            e.preventDefault();
            focusRowByIndex(0);
          }
        } else if (e.key === 'Enter') {
          const firstFile = visibleNodes.find((n) => n.type === 'file');
          if (firstFile) {
            e.preventDefault();
            onOpenFile(firstFile);
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          if (filterInput.value) {
            filterInput.value = '';
            filterQuery = '';
            render();
          } else {
            onReturnFocusToEditor();
          }
        }
      });
    }

    if (btnNewNote) {
      btnNewNote.addEventListener('click', () => {
        onCreateNote(rootPath);
      });
    }
    if (btnRefresh) {
      btnRefresh.addEventListener('click', () => {
        onRefresh(rootPath);
      });
    }
    if (btnCollapse) {
      btnCollapse.addEventListener('click', () => {
        setOpen(false);
        onReturnFocusToEditor();
      });
    }

    return {
      setWorkspace: setWorkspace,
      setActivePath: setActivePath,
      setOpen: setOpen,
      toggle: toggle,
      isOpen: () => open,
      getRootPath: () => rootPath,
      getVisibleNodes: () => visibleNodes.slice(),
      focusFilter: () => { if (filterInput && typeof filterInput.focus === 'function') filterInput.focus(); },
      render: render
    };
  }

  const api = {
    create: create,
    buildWorkspaceTree: buildWorkspaceTree,
    filterWorkspaceTree: filterWorkspaceTree,
    flattenVisibleNodes: flattenVisibleNodes,
    normalizePathKey: normalizePathKey,
    folderBasename: folderBasename
  };

  global.SykiWorkspaceTree = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
