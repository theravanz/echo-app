/*
 * Early OTA startup health tracker.
 *
 * Loaded synchronously before the inline Next.js Flight scripts and before
 * React hydration, so it can catch CSP violations, script load failures and
 * Flight-stream crashes that happen before React effects run. UpdateManager
 * reads the result before calling notifyReady(), so a broken OTA bundle is
 * never confirmed and the hotswap plugin can roll it back.
 */
(function () {
  "use strict";

  if (typeof window === "undefined" || window.__echoOtaStartupHealth) return;

  var FATAL_REJECTION_RE =
    /connection closed|chunkloaderror|loading chunk|failed to fetch dynamically imported module|hydration failed/i;

  var state = {
    startedAt: Date.now(),
    brokenReason: null,
    markBroken: markBroken,
  };

  function markBroken(reason) {
    if (state.brokenReason) return;
    state.brokenReason = reason;
    console.warn("[OTA] bundle not confirmed: " + reason);
  }

  // Fires for blocked inline Flight scripts after an OTA update: Tauri's CSP
  // contains hashes of the *embedded* HTML, not the hotswapped bundle.
  document.addEventListener("securitypolicyviolation", function (event) {
    var directive = event.violatedDirective || "";
    if (directive.indexOf("script-src") !== 0) return;
    markBroken(
      "CSP blocked script (" + directive + "): " + (event.blockedURI || "inline"),
    );
  });

  // Capture phase: catches <script src> load failures as well as uncaught
  // JavaScript exceptions (including hydration crashes).
  window.addEventListener(
    "error",
    function (event) {
      var target = event.target;
      if (target && target.tagName === "SCRIPT") {
        markBroken("script failed to load: " + (target.src || "inline script"));
        return;
      }
      if (event.error || event.message) {
        markBroken("uncaught error: " + (event.message || String(event.error)));
      }
    },
    true,
  );

  // React's Flight client closes the RSC stream with `Error: Connection closed.`
  // when inline `__next_f` payloads are missing.
  window.addEventListener("unhandledrejection", function (event) {
    var reason = event.reason;
    var message =
      reason instanceof Error ? reason.name + ": " + reason.message : String(reason);
    if (FATAL_REJECTION_RE.test(message)) {
      markBroken("unhandled rejection: " + message);
    }
  });

  window.__echoOtaStartupHealth = state;
})();
