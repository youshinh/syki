// Early Key Hook: capture shortcuts and early keystrokes before heavy scripts finish loading (0ms feel)
(function () {
  if (window.__earlyKeyHookInstalled) return;
  window.__earlyKeyHookInstalled = true;
  window.__earlyKeys = [];
  window.__earlyPendingVoice = false;
  window.__earlyPendingNewTab = false;
  function isEditorFocused(e) {
    var active = typeof document !== 'undefined' && document ? document.activeElement : null;
    if (active && (active.id === 'editor' || (typeof active.closest === 'function' && active.closest('#editor, #editor-secondary')))) return true;
    return !!(e && e.target && (e.target.id === 'editor' || (typeof e.target.closest === 'function' && e.target.closest('#editor, #editor-secondary'))));
  }
  function onEarlyKey(e) {
    // Ignore IME composition keydowns (e.g. key === 'Process', keyCode === 229)
    if (e.isComposing || e.keyCode === 229) {
      return;
    }
    // Voice input / Meeting recording (Ctrl+Shift+R or Cmd+Shift+R)
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === 'R' || e.key === 'r' || e.code === 'KeyR')) {
      e.preventDefault();
      window.__earlyPendingVoice = true;
      return;
    }
    // New tab shortcut (Ctrl+N or Cmd+N)
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'n' || e.key === 'N' || e.code === 'KeyN')) {
      e.preventDefault();
      window.__earlyPendingNewTab = true;
      return;
    }
    // Printable character buffering before editor focus (supports non-BMP surrogate pairs)
    if (!e.ctrlKey && !e.metaKey && !e.altKey && typeof e.key === 'string' && Array.from(e.key).length === 1) {
      if (isEditorFocused(e)) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      window.__earlyKeys.push(e.key);
    }
  }
  function onEarlyCompositionEnd(e) {
    if (isEditorFocused(e)) return;
    if (e && typeof e.data === 'string' && e.data.length > 0) {
      window.__earlyKeys.push(e.data);
    }
  }
  window.addEventListener('keydown', onEarlyKey, true);
  window.addEventListener('compositionend', onEarlyCompositionEnd, true);
  window.__cleanupEarlyKey = function () {
    window.removeEventListener('keydown', onEarlyKey, true);
    window.removeEventListener('compositionend', onEarlyCompositionEnd, true);
  };
})();
