(function () {
  if (window.__sykiExtCssInitRan) return;
  function run() {
    if (window.__sykiExtCssInitRan) return true;
    var e = window.SykiExtCss || window.ExtCss;
    if (!e || !document.head) return false;
    window.__sykiExtCssInitRan = true;
    e.initUserCss(document, window.__sykiPreload);
    return true;
  }
  if (run()) return;
  try {
    if (typeof MutationObserver === 'function') {
      var obs = new MutationObserver(function () {
        if (run()) obs.disconnect();
      });
      obs.observe(document, { childList: true, subtree: true });
    }
    document.addEventListener('DOMContentLoaded', function () {
      run();
    }, { once: true });
  } catch (err) {}
})();
