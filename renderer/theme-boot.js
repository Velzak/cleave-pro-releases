// Runs in <head>, before the first paint: puts the saved theme and font on the page so it never flashes the wrong one.
// The saved choice comes from the main process through the preload (window.casimo.boot); the settings view changes it later through apply().
(function () {
  var mq = window.matchMedia('(prefers-color-scheme: dark)');
  function apply(s) {
    var root = document.documentElement;
    var theme = s && (s.theme === 'light' || s.theme === 'system') ? s.theme : 'dark';
    var dark = theme === 'dark' || (theme === 'system' && mq.matches);
    root.dataset.theme = dark ? 'dark' : 'light'; // what the colours use
    root.dataset.themeChoice = theme;             // what the person picked (system follows Windows)
    root.dataset.font = s && s.font === 'minecraft' ? 'minecraft' : 'default';
  }
  window.cleaveAppearance = { apply: apply };
  apply(window.casimo && window.casimo.boot);
  // With "Follow Windows" the page changes with Windows, live.
  mq.addEventListener('change', function () { apply({ theme: document.documentElement.dataset.themeChoice, font: document.documentElement.dataset.font }); });
})();
