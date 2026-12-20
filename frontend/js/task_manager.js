// syki::sok Task Manager
// Background Task Lifecycle Management, Progress Tracking, Hover Peek & Cancel Controls
(function (global) {
  'use strict';

  const tasks = new Map(); // id -> TaskInfo
  const completedHistory = []; // list of completed/canceled/failed tasks
  const MAX_HISTORY = 10;

  let pollTimer = null;
  let isPanelVisible = false;
  let completionBadgeTimer = null;
  let hoverPeekEnabled = true;

  const COMPLETION_BADGE_MS = 4000;

  // 'Alt' on Windows/Linux, 'Option' on macOS (platform.js loads before this
  // file in index.html). Falls back to 'Alt' when platform.js hasn't run, e.g.
  // this file required standalone under the Node unit tests.
  function getAltLabel() {
    return (global.SykiPlatform && global.SykiPlatform.altLabel) || 'Alt';
  }

  // Bilingual-safe fallback (always Japanese, matching what this file always
  // hardcoded) used when I18N isn't loaded, e.g. under plain Node for the
  // unit tests in task_manager_test.js.
  const TASK_I18N_FALLBACK_JA = {
    taskRunningBadge: '実行中: {count}件',
    taskRunningTooltip: '実行中タスク: {count}件 ({alt}+T でタスク一覧を開く)',
    taskDoneBadge: 'タスク: 完了',
    taskCanceledBadge: 'タスク: 中断',
    taskFailedBadge: 'タスク: 失敗',
    taskSectionRunning: '実行中',
    taskSectionHistory: '直近の履歴',
    taskRunningStatus: '実行中 ({elapsed})',
    taskStatusDone: '完了',
    taskStatusCanceled: '中断',
    taskStatusFailed: '失敗',
    taskNoInstruction: '(指示なし)',
    taskWaitingProcess: 'プロセス待機中...',
    taskCancelTitle: 'タスクを強制終了',
    taskCancelLabel: '中断',
    taskCancelingLabel: '中断中...',
    taskEmptyState: '現在動作しているタスクはありません',
    taskElapsedSec: '{n}秒',
    taskElapsedMinSec: '{min}分{sec}秒',
    taskJumpNote: 'ノートへ',
    taskOpenPane: '開く',
    runningTasksListLabel: '実行中タスクと履歴一覧'
  };

  function resolveI18n() {
    if (global.SykiI18n) return global.SykiI18n;
    try { return typeof require === 'function' ? require('./i18n.js') : null; } catch (e) { return null; }
  }

  function tt(key, params) {
    const i18n = resolveI18n();
    if (i18n && typeof i18n.translate === 'function') {
      return i18n.translate(key, {
        defaultLang: 'ja',
        params: params,
        fallbackTable: TASK_I18N_FALLBACK_JA
      });
    }
    return key;
  }

  // The tasks list DOM is only worth rebuilding when the user can actually see it.
  function isListObservable() {
    return isPanelVisible && !(typeof document !== 'undefined' && document.hidden);
  }

  // The list (and every card's Cancel button with it) is rebuilt every second. A press that is held across a rebuild ends on a
  // new button while it began on one that is gone, so the browser sends no click and the Cancel is lost. The list is left as it
  // is while a mouse button is down on it. A release that never arrives (outside the window) does not freeze it for good.
  const LIST_PRESS_MS = 3000;
  let listPressedAt = 0;

  function isListPressed() {
    return listPressedAt > 0 && Date.now() - listPressedAt < LIST_PRESS_MS;
  }

  // DOM elements
  let statTasksEl = null;
  let statTasksCountEl = null;
  let tasksPanelEl = null;
  let tasksListEl = null;
  let activeCountBadgeEl = null;
  let panelController = null;
  let priorOpenerEl = null;
  let closingByOutsidePointer = false;
  let suppressAutoRestore = false;
  let pendingListFocus = null;

  function isElementVisible(el) {
    if (!el) return false;
    if (el.isConnected === false) return false;
    if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains('hidden')) return false;
    if (el.style && el.style.display === 'none') return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
    return true;
  }

  function capturePriorOpener() {
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return;
    if (tasksPanelEl && typeof tasksPanelEl.contains === 'function' && tasksPanelEl.contains(active)) return;
    if (typeof active.focus === 'function') {
      priorOpenerEl = active;
    }
  }

  function restoreFallbackCloseFocus() {
    if (isElementVisible(statTasksEl) && typeof statTasksEl.focus === 'function') {
      statTasksEl.focus();
      return;
    }
    if (priorOpenerEl && priorOpenerEl !== statTasksEl && isElementVisible(priorOpenerEl) && typeof priorOpenerEl.focus === 'function') {
      priorOpenerEl.focus();
    }
  }

  function focusFirstPanelControl() {
    if (!tasksPanelEl) return;
    let target = null;
    if (typeof tasksPanelEl.querySelector === 'function') {
      target = tasksPanelEl.querySelector('button:not([disabled]), [tabindex]:not([tabindex="-1"])');
    }
    if (!target && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      target = document.getElementById('btn-tasks-close');
    }
    if (target && typeof target.focus === 'function') {
      target.focus();
    } else if (typeof tasksPanelEl.focus === 'function') {
      if (typeof tasksPanelEl.setAttribute === 'function' && (!tasksPanelEl.hasAttribute || !tasksPanelEl.hasAttribute('tabindex'))) {
        tasksPanelEl.setAttribute('tabindex', '-1');
      }
      tasksPanelEl.focus();
    }
  }

  function captureListFocus() {
    if (!tasksListEl) return null;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (!activeEl) return null;
    if (activeEl === tasksListEl) {
      return { isListContainer: true };
    }
    if (typeof tasksListEl.contains !== 'function' || !tasksListEl.contains(activeEl)) return null;

    const getAttr = typeof activeEl.getAttribute === 'function'
      ? (name) => activeEl.getAttribute(name)
      : () => null;
    const cancelId = getAttr('data-cancel-id');
    const jumpId = getAttr('data-jump-id');
    const openId = getAttr('data-open-id');

    let controlClass = null;
    let attrName = null;
    let taskId = null;
    if (cancelId) {
      controlClass = 'btn-task-cancel';
      attrName = 'data-cancel-id';
      taskId = cancelId;
    } else if (jumpId) {
      controlClass = 'btn-task-jump';
      attrName = 'data-jump-id';
      taskId = jumpId;
    } else if (openId) {
      controlClass = 'btn-task-open';
      attrName = 'data-open-id';
      taskId = openId;
    }

    let buttonIndex = -1;
    if (typeof tasksListEl.querySelectorAll === 'function') {
      const buttons = Array.from(tasksListEl.querySelectorAll('button'));
      buttonIndex = buttons.indexOf(activeEl);
    }

    return { controlClass, attrName, taskId, buttonIndex };
  }

  function restoreListFocus(saved) {
    if (!saved || !tasksListEl) return;

    if (saved.isListContainer) {
      if (typeof tasksListEl.focus === 'function') {
        tasksListEl.focus();
      }
      return;
    }

    let target = null;
    if (saved.attrName && saved.taskId && typeof tasksListEl.querySelectorAll === 'function') {
      const selector = saved.controlClass ? `.${saved.controlClass}` : 'button';
      const candidates = Array.from(tasksListEl.querySelectorAll(selector));
      target = candidates.find(
        (el) => typeof el.getAttribute === 'function' && el.getAttribute(saved.attrName) === saved.taskId && !el.disabled
      ) || null;
    }

    if (!target && typeof tasksListEl.querySelectorAll === 'function') {
      const buttons = Array.from(tasksListEl.querySelectorAll('button')).filter((el) => !el.disabled);
      if (buttons.length > 0) {
        const idx = saved.buttonIndex >= 0 ? Math.min(saved.buttonIndex, buttons.length - 1) : 0;
        target = buttons[idx];
      }
    }

    if (!target && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      const clearBtn = document.getElementById('btn-tasks-clear-history');
      const closeBtn = document.getElementById('btn-tasks-close');
      if (clearBtn && !clearBtn.disabled && typeof clearBtn.focus === 'function') {
        target = clearBtn;
      } else if (closeBtn && !closeBtn.disabled && typeof closeBtn.focus === 'function') {
        target = closeBtn;
      }
    }

    if (target && typeof target.focus === 'function') {
      target.focus();
    }
  }

  let panelHydrator = null;
  let globalListenersBound = false;
  let statTasksFallbackClick = null;

  function computePanelBaseBottom(liveBottom) {
    const gap = 6;
    const minBottom = (typeof liveBottom === 'number' && Number.isFinite(liveBottom) ? liveBottom : 0) + gap;
    if (isElementVisible(statTasksEl) && typeof statTasksEl.getBoundingClientRect === 'function') {
      const r = statTasksEl.getBoundingClientRect();
      const vh = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 0;
      if (r && r.height > 0 && vh > 0) {
        return Math.max(minBottom, Math.round(vh - r.top + gap));
      }
    }
    return minBottom;
  }

  function registerPanelLayout() {
    const layout = (global.SykiPlatform && typeof global.SykiPlatform.getBottomLayout === 'function')
      ? global.SykiPlatform.getBottomLayout(global)
      : ((global.ChromeOverlay && global.ChromeOverlay.bottomLayout) || null);
    if (!layout || typeof layout.register !== 'function') return;
    layout.register('running-tasks-panel', {
      priority: 20,
      group: 'right-popover',
      getEl: () => tasksPanelEl,
      isOpen: () => isPanelVisible,
      close: () => hidePanel({ focus: false }),
      baseBottom: (liveBottom) => computePanelBaseBottom(liveBottom)
    });
  }

  function positionPanel() {
    if (!tasksPanelEl || !tasksPanelEl.style) return;
    const layout = (global.SykiPlatform && typeof global.SykiPlatform.getBottomLayout === 'function')
      ? global.SykiPlatform.getBottomLayout(global)
      : ((global.ChromeOverlay && global.ChromeOverlay.bottomLayout) || null);
    const liveBottom = layout && typeof layout.getBottomInset === 'function' ? layout.getBottomInset() : 24;
    const bottom = computePanelBaseBottom(liveBottom);
    tasksPanelEl.style.bottom = `${bottom}px`;
    const vw = typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 0;
    if (vw > 0) {
      tasksPanelEl.style.right = vw <= 420 ? '8px' : '16px';
    }
    if (layout && typeof layout.recalculate === 'function') layout.recalculate();
  }

  function bindPanelDom() {
    tasksPanelEl = document.getElementById('running-tasks-panel');
    tasksListEl = document.getElementById('tasks-panel-list');
    activeCountBadgeEl = document.getElementById('tasks-active-count');
    if (!tasksPanelEl) return false;

    registerPanelLayout();

    if (panelController && typeof panelController.destroy === 'function') {
      panelController.destroy();
      panelController = null;
    }

    if (statTasksEl && statTasksFallbackClick && typeof statTasksEl.removeEventListener === 'function') {
      statTasksEl.removeEventListener('click', statTasksFallbackClick);
      statTasksFallbackClick = null;
    }

    if (statTasksEl && tasksPanelEl && global.A11y && typeof global.A11y.bindPopover === 'function') {
      panelController = global.A11y.bindPopover({
        trigger: statTasksEl,
        popover: tasksPanelEl,
        position: positionPanel,
        onOpen: () => {
          registerPanelLayout();
          const layout = (global.SykiPlatform && typeof global.SykiPlatform.getBottomLayout === 'function')
            ? global.SykiPlatform.getBottomLayout(global)
            : ((global.ChromeOverlay && global.ChromeOverlay.bottomLayout) || null);
          if (layout && typeof layout.notifyOpen === 'function') layout.notifyOpen('running-tasks-panel');
          if (!priorOpenerEl) capturePriorOpener();
          isPanelVisible = true;
          renderUI();
        },
        onClose: () => {
          const wasOutsidePointer = closingByOutsidePointer;
          closingByOutsidePointer = false;
          isPanelVisible = false;
          const layout = (global.SykiPlatform && typeof global.SykiPlatform.getBottomLayout === 'function')
            ? global.SykiPlatform.getBottomLayout(global)
            : ((global.ChromeOverlay && global.ChromeOverlay.bottomLayout) || null);
          if (layout && typeof layout.notifyClose === 'function') layout.notifyClose('running-tasks-panel');
          if (!suppressAutoRestore && !wasOutsidePointer && !isElementVisible(statTasksEl)) {
            const active = typeof document !== 'undefined' ? document.activeElement : null;
            const needsRestore = !active
              || active === document.body
              || active === document.documentElement
              || (tasksPanelEl && typeof tasksPanelEl.contains === 'function' && tasksPanelEl.contains(active));
            if (needsRestore && priorOpenerEl && priorOpenerEl !== statTasksEl && isElementVisible(priorOpenerEl) && typeof priorOpenerEl.focus === 'function') {
              priorOpenerEl.focus();
            }
          }
          priorOpenerEl = null;
        }
      });
    } else if (statTasksEl && !statTasksFallbackClick) {
      statTasksFallbackClick = () => { togglePanel(); };
      statTasksEl.addEventListener('click', statTasksFallbackClick);
    }

    if (tasksListEl && global.A11y && typeof global.A11y.makeScrollableRegion === 'function') {
      global.A11y.makeScrollableRegion(tasksListEl, tt('runningTasksListLabel'));
    }

    if (tasksListEl && !tasksListEl.__sykiTasksBound) {
      tasksListEl.__sykiTasksBound = true;
      tasksListEl.addEventListener('mousedown', () => { listPressedAt = Date.now(); });
    }

    const btnClose = document.getElementById('btn-tasks-close');
    if (btnClose && !btnClose.__sykiTasksBound) {
      btnClose.__sykiTasksBound = true;
      btnClose.addEventListener('click', () => {
        hidePanel();
      });
    }

    const btnClear = document.getElementById('btn-tasks-clear-history');
    if (btnClear && !btnClear.__sykiTasksBound) {
      btnClear.__sykiTasksBound = true;
      btnClear.addEventListener('click', () => {
        clearHistory();
      });
    }
    return true;
  }

  function init() {
    statTasksEl = document.getElementById('stat-tasks');
    statTasksCountEl = document.getElementById('stat-tasks-count');
    bindPanelDom();

    if (!panelController && statTasksEl && !statTasksFallbackClick) {
      statTasksFallbackClick = () => { togglePanel(); };
      statTasksEl.addEventListener('click', statTasksFallbackClick);
    }

    if (!globalListenersBound) {
      globalListenersBound = true;
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('pointerdown', (e) => {
          if (!isPanelVisible || !panelController) return;
          const target = e && e.target;
          if (!target) return;
          const inPanel = tasksPanelEl && typeof tasksPanelEl.contains === 'function' && tasksPanelEl.contains(target);
          const inTrigger = statTasksEl && (target === statTasksEl || (typeof statTasksEl.contains === 'function' && statTasksEl.contains(target)));
          if (!inPanel && !inTrigger) {
            closingByOutsidePointer = true;
          }
        }, true);
      }

      // After the release: the click it completes is dispatched first, then the list catches up
      document.addEventListener('mouseup', () => {
        if (!listPressedAt) return;
        listPressedAt = 0;
        setTimeout(renderUI, 0);
      });

      // Global keyboard shortcut: Alt+T (Option+T on macOS) to toggle tasks panel.
      // On macOS, holding Option composes 't' into '†' in e.key, so e.key checks
      // alone would never match; e.code stays the physical 'KeyT' regardless.
      document.addEventListener('keydown', (e) => {
        if (e.altKey && (e.key === 't' || e.key === 'T' || e.code === 'KeyT')) {
          e.preventDefault();
          togglePanel();
          return;
        }
        if (e.key === 'Escape' && isPanelVisible && !panelController) {
          hidePanel();
        }
      });

      // Render once as soon as the window becomes visible again (tray restore),
      // since list rebuilds are skipped while hidden.
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) renderUI();
        });
      }
    }

    renderUI();
  }

  function getActiveTasks() {
    return Array.from(tasks.values()).filter(t => t.status === 'running');
  }

  function getActiveCount() {
    return getActiveTasks().length;
  }

  // What a caller outside the page (the JSON-RPC task.list) may see of a task: kind and label, never the instruction or the
  // output. `cancellable` says Cancel really stops the work via the task's own onCancel callback.
  function describeTask(task) {
    const info = {
      id: task.id,
      kind: task.type,
      label: String(task.agent || '').slice(0, 80),
      status: task.status,
      startedAt: task.startTime,
      cancellable: task.status === 'running' && typeof task.onCancel === 'function'
    };
    if (task.endTime) info.finishedAt = task.endTime;
    if (task.error) info.error = String(task.error).replace(/\s+/g, ' ').trim().replace(/[A-Za-z0-9_-]{24,}/g, '[masked]').slice(0, 200);
    return info;
  }

  // Read-only: the running tasks and the history (newest first, at most MAX_HISTORY) as plain copies.
  function snapshot() {
    return {
      running: getActiveTasks().map(describeTask),
      recent: completedHistory.map(describeTask)
    };
  }

  function addTask(opts) {
    if (!opts || !opts.id) return null;

    const task = {
      id: opts.id,
      type: opts.type || 'llm', // 'llm' | 'command' | 'loop' | 'voice'
      agent: opts.agent || 'Task',
      instruction: opts.instruction || '',
      status: 'running', // 'running' | 'completed' | 'failed' | 'canceled'
      startTime: opts.startTime || Date.now(),
      endTime: null,
      lastOutput: '',
      error: null,
      badgeText: opts.badgeText || '',
      onCancel: opts.onCancel || null,
      onJumpNote: typeof opts.onJumpNote === 'function' ? opts.onJumpNote : null,
      onOpenPane: typeof opts.onOpenPane === 'function' ? opts.onOpenPane : null
    };

    tasks.set(task.id, task);
    startPolling();
    renderUI();

    return task;
  }

  function updateTask(id, updates) {
    if (!id || !tasks.has(id)) return;
    const task = tasks.get(id);

    // The output and the reason first: the status change below copies the task into the history, and a copy taken before
    // them would be the card that never shows why the task failed.
    if (updates.lastOutput !== undefined) {
      task.lastOutput = updates.lastOutput;
    }
    if (updates.agent !== undefined) {
      task.agent = updates.agent;
    }
    if (updates.instruction !== undefined) {
      task.instruction = updates.instruction;
    }
    if (updates.badgeText !== undefined) {
      task.badgeText = updates.badgeText;
    }
    if (typeof updates.onJumpNote === 'function') {
      task.onJumpNote = updates.onJumpNote;
    }
    if (typeof updates.onOpenPane === 'function') {
      task.onOpenPane = updates.onOpenPane;
    }
    if (typeof updates.onCancel === 'function') {
      task.onCancel = updates.onCancel;
    }
    if (updates.error !== undefined) {
      task.error = updates.error;
    }

    if (updates.status && updates.status !== task.status) {
      task.status = updates.status;
      if (['completed', 'failed', 'canceled'].includes(updates.status)) {
        task.endTime = updates.endTime || Date.now();
        // Move to history
        completedHistory.unshift({ ...task });
        if (completedHistory.length > MAX_HISTORY) {
          completedHistory.pop();
        }
        tasks.delete(id);
      }
    }

    if (getActiveCount() === 0) {
      stopPolling();
    }

    renderUI();
  }

  function cancelTask(id) {
    if (!id) return;
    let task = tasks.get(id);
    if (!task) {
      return;
    }

    // Call onCancel callback if registered
    if (typeof task.onCancel === 'function') {
      try {
        task.onCancel();
      } catch (err) {
        console.error('Task onCancel error:', err);
      }
    }

    updateTask(id, {
      status: 'canceled',
      endTime: Date.now()
    });
  }

  function clearHistory() {
    completedHistory.length = 0;
    renderUI();
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      const active = getActiveTasks();
      if (active.length === 0) {
        stopPolling();
        return;
      }
      renderUI();
    }, 1000);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function togglePanel() {
    const currentlyOpen = panelController ? panelController.isOpen() : isPanelVisible;
    if (currentlyOpen) {
      hidePanel();
    } else {
      showPanel();
    }
  }

  function showPanel() {
    if (!tasksPanelEl) {
      if (!bindPanelDom()) {
        if (typeof panelHydrator === 'function') {
          Promise.resolve(panelHydrator()).then(() => {
            if (bindPanelDom()) showPanel();
          }).catch(() => {});
        }
        return;
      }
    }
    if (panelController) {
      if (panelController.isOpen()) {
        isPanelVisible = true;
        renderUI();
        return;
      }
      capturePriorOpener();
      panelController.open();
      return;
    }
    capturePriorOpener();
    registerPanelLayout();
    const layout = (global.SykiPlatform && typeof global.SykiPlatform.getBottomLayout === 'function')
      ? global.SykiPlatform.getBottomLayout(global)
      : ((global.ChromeOverlay && global.ChromeOverlay.bottomLayout) || null);
    if (layout && typeof layout.notifyOpen === 'function') layout.notifyOpen('running-tasks-panel');
    tasksPanelEl.classList.remove('hidden');
    isPanelVisible = true;
    if (statTasksEl && typeof statTasksEl.setAttribute === 'function') {
      statTasksEl.setAttribute('aria-expanded', 'true');
    }
    renderUI();
    positionPanel();
    focusFirstPanelControl();
  }

  function hidePanel(opts) {
    if (!tasksPanelEl) return;
    const shouldRestoreFocus = !opts || opts.focus !== false;
    if (panelController) {
      if (panelController.isOpen()) {
        const restoreToTrigger = shouldRestoreFocus && isElementVisible(statTasksEl);
        if (!shouldRestoreFocus) suppressAutoRestore = true;
        try {
          panelController.close({ focus: restoreToTrigger });
        } finally {
          suppressAutoRestore = false;
        }
      } else {
        tasksPanelEl.classList.add('hidden');
        isPanelVisible = false;
        const layout = (global.SykiPlatform && typeof global.SykiPlatform.getBottomLayout === 'function')
          ? global.SykiPlatform.getBottomLayout(global)
          : ((global.ChromeOverlay && global.ChromeOverlay.bottomLayout) || null);
        if (layout && typeof layout.notifyClose === 'function') layout.notifyClose('running-tasks-panel');
      }
      return;
    }
    const wasVisible = isPanelVisible;
    tasksPanelEl.classList.add('hidden');
    isPanelVisible = false;
    if (statTasksEl && typeof statTasksEl.setAttribute === 'function') {
      statTasksEl.setAttribute('aria-expanded', 'false');
    }
    const layout = (global.SykiPlatform && typeof global.SykiPlatform.getBottomLayout === 'function')
      ? global.SykiPlatform.getBottomLayout(global)
      : ((global.ChromeOverlay && global.ChromeOverlay.bottomLayout) || null);
    if (layout && typeof layout.notifyClose === 'function') layout.notifyClose('running-tasks-panel');
    if (wasVisible && shouldRestoreFocus) {
      restoreFallbackCloseFocus();
    }
    priorOpenerEl = null;
  }

  function formatElapsed(ms) {
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return tt('taskElapsedSec', { n: sec });
    const min = Math.floor(sec / 60);
    const remSec = sec % 60;
    return tt('taskElapsedMinSec', { min: min, sec: remSec });
  }

  function renderUI() {
    const active = getActiveTasks();
    const activeCount = active.length;

    // 1. Update Status Bar Badge
    if (completionBadgeTimer) {
      clearTimeout(completionBadgeTimer);
      completionBadgeTimer = null;
    }
    if (statTasksEl && statTasksCountEl) {
      if (activeCount > 0) {
        statTasksEl.classList.remove('hidden');
        statTasksEl.classList.add('task-running');
        if (activeCount === 1 && active[0].type === 'loop' && active[0].badgeText) {
          statTasksCountEl.textContent = active[0].badgeText;
        } else {
          statTasksCountEl.textContent = tt('taskRunningBadge', { count: activeCount });
        }
        statTasksEl.title = tt('taskRunningTooltip', { count: activeCount, alt: getAltLabel() });
      } else if (completedHistory.length > 0 && Date.now() - (completedHistory[0].endTime || 0) < COMPLETION_BADGE_MS) {
        // Show brief completion indicator for 4 seconds.
        // Polling has already stopped by now, so schedule the one re-render that
        // retires the badge once the window elapses (otherwise it stays forever).
        const remaining = COMPLETION_BADGE_MS - (Date.now() - (completedHistory[0].endTime || 0));
        completionBadgeTimer = setTimeout(() => {
          completionBadgeTimer = null;
          renderUI();
        }, Math.max(0, remaining) + 50);
        statTasksEl.classList.remove('hidden');
        statTasksEl.classList.remove('task-running');
        // The badge says how the last task ended; the tooltip kept saying "Running tasks: 1" from before it ended
        statTasksEl.title = tt('taskFinishedTooltip', { alt: getAltLabel() });
        const last = completedHistory[0];
        if (last.status === 'completed') {
          statTasksCountEl.textContent = tt('taskDoneBadge');
        } else if (last.status === 'canceled') {
          statTasksCountEl.textContent = tt('taskCanceledBadge');
        } else {
          statTasksCountEl.textContent = tt('taskFailedBadge');
        }
      } else {
        statTasksEl.classList.add('hidden');
        statTasksEl.classList.remove('task-running');
      }
    }

    if (activeCountBadgeEl) {
      activeCountBadgeEl.textContent = String(activeCount);
    }

    // 2. Update Tasks Panel if visible
    if (!tasksListEl) return;
    // Rebuilding the list is pure waste while the panel is closed or the window
    // is hidden in the tray; showPanel()/visibilitychange re-render immediately.
    if (!isListObservable()) return;
    if (isListPressed()) return;

    const savedFocus = captureListFocus() || pendingListFocus;
    pendingListFocus = null;

    if (activeCount === 0 && completedHistory.length === 0) {
      tasksListEl.innerHTML = `
        <div class="tasks-empty-state">
          <svg class="tasks-empty-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
          <span class="tasks-empty-text">${escapeHTML(tt('taskEmptyState'))}</span>
        </div>
      `;
      restoreListFocus(savedFocus);
      return;
    }

    let html = '';

    // Active tasks section
    if (activeCount > 0) {
      html += `<div class="tasks-section-title">${escapeHTML(tt('taskSectionRunning'))}</div>`;
      active.forEach((task) => {
        const elapsed = formatElapsed(Date.now() - task.startTime);
        const safeAgent = escapeHTML(task.agent);
        const safeInstruction = escapeHTML(task.instruction || tt('taskNoInstruction'));
        const safeOutput = escapeHTML((hoverPeekEnabled ? task.lastOutput : '') || tt('taskWaitingProcess'));

        const actionBtnsHtml =
          (typeof task.onJumpNote === 'function' ? `<button class="btn-task-action btn-task-jump" data-jump-id="${escapeHTML(task.id)}">${escapeHTML(tt('taskJumpNote'))}</button>` : '') +
          (typeof task.onOpenPane === 'function' ? `<button class="btn-task-action btn-task-open" data-open-id="${escapeHTML(task.id)}">${escapeHTML(tt('taskOpenPane'))}</button>` : '');

        html += `
          <div class="task-card task-card-running" data-task-id="${escapeHTML(task.id)}" data-task-type="${escapeHTML(task.type)}">
            <div class="task-card-header">
              <span class="task-agent-badge">${safeAgent}</span>
              <span class="task-instruction" title="${safeInstruction}">${safeInstruction}</span>
              ${actionBtnsHtml}
              <button class="btn-task-cancel" data-cancel-id="${escapeHTML(task.id)}" title="${escapeHTML(tt('taskCancelTitle'))}">${escapeHTML(tt('taskCancelLabel'))}</button>
            </div>
            <div class="task-card-meta">
              <span class="cli-spinner cli-spinner-sm"></span>
              <span class="task-status-text">${escapeHTML(tt('taskRunningStatus', { elapsed }))}</span>
            </div>
            <div class="task-card-log">
              <code class="task-log-text">${safeOutput}</code>
            </div>
          </div>
        `;
      });
    }

    // Completed history section
    if (completedHistory.length > 0) {
      html += `<div class="tasks-section-title tasks-history-title">${escapeHTML(tt('taskSectionHistory'))}</div>`;
      completedHistory.slice(0, 5).forEach((task) => {
        const duration = formatElapsed((task.endTime || Date.now()) - task.startTime);
        const safeAgent = escapeHTML(task.agent);
        const safeInstruction = escapeHTML(task.instruction || tt('taskNoInstruction'));

        let statusClass = 'task-status-completed';
        let statusLabel = tt('taskStatusDone');
        if (task.status === 'canceled') {
          statusClass = 'task-status-canceled';
          statusLabel = tt('taskStatusCanceled');
        } else if (task.status === 'failed') {
          statusClass = 'task-status-failed';
          statusLabel = tt('taskStatusFailed');
        }

        const actionBtnsHtml =
          (typeof task.onJumpNote === 'function' ? `<button class="btn-task-action btn-task-jump" data-jump-id="${escapeHTML(task.id)}">${escapeHTML(tt('taskJumpNote'))}</button>` : '') +
          (typeof task.onOpenPane === 'function' ? `<button class="btn-task-action btn-task-open" data-open-id="${escapeHTML(task.id)}">${escapeHTML(tt('taskOpenPane'))}</button>` : '');

        html += `
          <div class="task-card task-card-history ${statusClass}" data-task-type="${escapeHTML(task.type)}">
            <div class="task-card-header">
              <span class="task-agent-badge badge-dim">${safeAgent}</span>
              <span class="task-instruction" title="${safeInstruction}">${safeInstruction}</span>
              ${actionBtnsHtml}
              <span class="task-status-pill ${statusClass}">${statusLabel} (${duration})</span>
            </div>
            ${task.error ? `<div class="task-card-error">${escapeHTML(task.error)}</div>` : ''}
          </div>
        `;
      });
    }

    tasksListEl.innerHTML = html;

    // Bind cancel buttons
    const cancelBtns = tasksListEl.querySelectorAll('.btn-task-cancel');
    cancelBtns.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const tid = btn.getAttribute('data-cancel-id');
        if (tid) {
          if (typeof document !== 'undefined' && document.activeElement === btn) {
            pendingListFocus = captureListFocus();
          }
          btn.disabled = true;
          btn.textContent = tt('taskCancelingLabel');
          try {
            cancelTask(tid);
          } finally {
            pendingListFocus = null;
          }
        }
      });
    });

    const findTaskAny = (tid) => tasks.get(tid) || completedHistory.find((t) => t.id === tid) || null;
    tasksListEl.querySelectorAll('.btn-task-jump').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const t = findTaskAny(btn.getAttribute('data-jump-id'));
        if (t && typeof t.onJumpNote === 'function') t.onJumpNote();
      });
    });
    tasksListEl.querySelectorAll('.btn-task-open').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const t = findTaskAny(btn.getAttribute('data-open-id'));
        if (t && typeof t.onOpenPane === 'function') t.onOpenPane();
      });
    });

    restoreListFocus(savedFocus);
  }

  function escapeHTML(str) {
    if (global && global.SykiPlatform && typeof global.SykiPlatform.escapeHtml === 'function') {
      return global.SykiPlatform.escapeHtml(str);
    }
    return str == null ? '' : String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Auto initialize on DOM ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Global export
  global.TaskManager = {
    init: init,
    setPanelHydrator: function (fn) {
      panelHydrator = typeof fn === 'function' ? fn : null;
    },
    addTask: addTask,
    updateTask: updateTask,
    cancelTask: cancelTask,
    clearHistory: clearHistory,
    getActiveTasks: getActiveTasks,
    getActiveCount: getActiveCount,
    snapshot: snapshot,
    togglePanel: togglePanel,
    showPanel: showPanel,
    hidePanel: hidePanel,
    renderUI: renderUI,
    updateConfig: function (cfg) {
      if (!cfg) return;
      if (cfg.hover_peek_enabled !== undefined) {
        hoverPeekEnabled = cfg.hover_peek_enabled !== false;
        renderUI();
      }
    },
    isHoverPeekEnabled: function () {
      return hoverPeekEnabled;
    }
  };
})(window);
