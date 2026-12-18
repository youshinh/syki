// Apply the saved look (paper/ink, theme palette, high-contrast) to <body> before first paint.
(function () {
  if (window.__sykiBootLookApplied) return;
  try {
    var m = localStorage.getItem('syki_look');
    if (!m) {
      window.__sykiBootLookApplied = true;
      return;
    }
    var p = m.split('|');
    function applyLook() {
      if (window.__sykiBootLookApplied) return true;
      var root = document.documentElement;
      if (root && p[0] === 'paper') {
        root.classList.add('look-paper');
      }
      var b = document.body;
      if (!b) return false;
      if (p[0] === 'paper') {
        b.classList.add('look-paper');
      }
      if (/^(blue|forest|charcoal|vermilion)$/.test(p[1])) {
        b.classList.remove('theme-olive');
        b.classList.add('theme-' + p[1]);
      }
      if (p[2] === 'hc') {
        b.classList.add('high-contrast');
      }
      window.__sykiBootLookApplied = true;
      return true;
    }
    if (applyLook()) return;
    if (typeof MutationObserver === 'function') {
      var obs = new MutationObserver(function () {
        if (applyLook()) obs.disconnect();
      });
      obs.observe(document, { childList: true, subtree: true });
    }
    document.addEventListener('DOMContentLoaded', function () {
      applyLook();
    }, { once: true });
  } catch (e) {}
})();
