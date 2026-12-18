// Early Key Hook: capture shortcuts and early keystrokes before heavy scripts finish loading (0ms feel)
(function () {
  if (window.__earlyKeyHookInstalled) return;
  window.__earlyKeyHookInstalled = true;
  window.__earlyKeys = [];
  window.__earlyPendingVoice = false;
  window.__earlyPendingNewTab = false;
  function onEarlyKey(e) {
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
    // Printable character buffering before editor focus
    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key && e.key.length === 1) {
      window.__earlyKeys.push(e.key);
    }
  }
  window.addEventListener('keydown', onEarlyKey, true);
  window.__cleanupEarlyKey = function () {
    window.removeEventListener('keydown', onEarlyKey, true);
  };
})();
