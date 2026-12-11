// Apply the saved look (paper/ink, theme palette, high-contrast) to <body> before first paint.
(function () {
  try {
    var m = localStorage.getItem('syki_look');
    if (!m) return;
    var p = m.split('|'), b = document.body;
    if (p[0] === 'paper') {
      b.classList.add('look-paper');
      document.documentElement.classList.add('look-paper');
    }
    if (/^(blue|forest|charcoal|vermilion)$/.test(p[1])) {
      b.classList.remove('theme-olive');
      b.classList.add('theme-' + p[1]);
    }
    if (p[2] === 'hc') {
      b.classList.add('high-contrast');
    }
  } catch (e) {}
})();
