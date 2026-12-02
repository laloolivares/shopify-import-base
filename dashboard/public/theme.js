// Light by default; the choice is kept in this browser. Loaded in <head> so the page never flashes the wrong theme.
(function () {
  var KEY = 'theme';
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) { /* storage blocked: stay light */ }
  var apply = function (t) { document.documentElement.setAttribute('data-theme', t); };
  apply(saved === 'dark' ? 'dark' : 'light');
  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('theme-toggle');
    if (!btn) return;
    var paint = function () { btn.textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? '\u2600' : '\u263E'; };
    paint();
    btn.addEventListener('click', function () {
      var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      apply(next);
      try { localStorage.setItem(KEY, next); } catch (e) { /* ignore */ }
      if (document.getElementById('trend')) location.reload(); // the chart reads the theme colours when it is drawn
      else paint();
    });
  });
})();
