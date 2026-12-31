// Theme init: apply the user's preference synchronously, before the splash
// paints, so there's no flash of the wrong theme. Loaded as a blocking script
// from <head>. Kept in its own file (not inline) so the Content-Security-Policy
// can forbid inline scripts.
(function () {
  try {
    var stored = localStorage.getItem('theme-preference'); // 'light' | 'dark' | 'system' | null
    var resolved;
    if (stored === 'light' || stored === 'dark') {
      resolved = stored;
    } else {
      // system (default) — match OS preference
      resolved = (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
    }
    document.documentElement.setAttribute('data-theme', resolved);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', resolved === 'light' ? '#ffffff' : '#000000');
  } catch (e) { /* localStorage unavailable — fall back to dark default */ }
})();
