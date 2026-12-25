// Boot helpers that must work even if the app bundle never loads. Kept in its
// own file (not inline in index.html) so the Content-Security-Policy can forbid
// inline scripts and inline event handlers.

// Stuck-state detection: if React hasn't mounted within 5s, show a message so
// the user knows the app is alive and can retry.
// On web this usually means JS bundles failed to load (offline/lie-fi).
// On native this can happen if the WebView reload (OTA) breaks assets.
(function () {
  var isNative = window.Capacitor && window.Capacitor.isNativePlatform();
  var STUCK_TIMEOUT = isNative ? 8000 : 5000;

  var addLine = function (parent, text, className) {
    var p = document.createElement('p');
    if (className) p.className = className;
    p.textContent = text;
    parent.appendChild(p);
  };

  var timer = setTimeout(function () {
    var root = document.getElementById('root');
    // React replaces the splash-container children on mount.
    // If splash-logo still exists, React hasn't mounted yet.
    if (root && root.querySelector('.splash-logo')) {
      var msg = document.createElement('div');
      msg.className = 'splash-offline-msg';
      addLine(msg, isNative ? 'Having trouble loading\u2026' : 'Waiting for network\u2026');
      addLine(
        msg,
        isNative ? 'Tap below to reload the app' : 'The app will load automatically when connection improves',
        'splash-offline-subtext'
      );
      var button = document.createElement('button');
      button.className = 'splash-retry-btn';
      button.textContent = isNative ? 'Reload' : 'Retry Now';
      button.addEventListener('click', function () { location.reload(); });
      msg.appendChild(button);
      root.appendChild(msg);
    }
  }, STUCK_TIMEOUT);

  // Cancel timer once React mounts (it removes .splash-logo)
  var obs = new MutationObserver(function () {
    if (!document.querySelector('.splash-logo')) {
      clearTimeout(timer);
      obs.disconnect();
    }
  });
  obs.observe(document.getElementById('root'), { childList: true, subtree: true });
})();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    // Skip service worker on native platforms (Capacitor).
    // Capacitor serves assets locally via its own WebViewClient;
    // the SW's network-first navigation strategy conflicts with this
    // and causes "Web page not available" or broken asset loading on first launch.
    if (window.Capacitor && window.Capacitor.isNativePlatform()) {
      // Unregister any previously registered service workers
      navigator.serviceWorker.getRegistrations().then(function (registrations) {
        registrations.forEach(function (reg) { reg.unregister(); });
      });
      console.log('SW skipped: running on native platform');
      return;
    }
    navigator.serviceWorker.register('/sw.js').then(function (registration) {
      console.log('SW registered: ', registration);
    }).catch(function (registrationError) {
      console.log('SW registration failed: ', registrationError);
    });
  });
}
