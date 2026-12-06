(() => {
  "use strict";

  const triggerHash = "#pm-local-chart-fullscreen";
  // Only activate when explicitly opened from the extension's "趋势" button.
  if (window.location.hash !== triggerHash) return;
  document.documentElement.classList.add("pm-local-binance-trend");

  let done = false;
  let lastClickAt = 0;
  let observer = null;
  let timer = null;
  const deadline = Date.now() + 20000;

  function finish(expanded = false) {
    if (done) return;
    done = true;
    observer?.disconnect();
    observer = null;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (window.location.hash === triggerHash) {
      try {
        history.replaceState(history.state, "", window.location.pathname + window.location.search);
      } catch { /* Ignore history restriction. */ }
    }
    if (expanded && chrome?.runtime?.sendMessage) {
      // Wait a short beat for Binance's fullscreen chart view to settle before docking narrow.
      setTimeout(() => {
        try {
          chrome.runtime.sendMessage({ type: "pm-dock-trend-window" }, () => {
            void chrome.runtime.lastError;
          });
        } catch { /* Ignore if background worker is unavailable. */ }
      }, 250);
    }
  }

  function isExpanded(icon) {
    const header = icon.closest(".coinInfoTable");
    if (!header) return false;
    const rect = header.getBoundingClientRect();
    return rect.width > 0 && rect.top <= 8 && rect.width >= window.innerWidth - 16;
  }

  function attempt() {
    if (done) return;
    if (Date.now() > deadline) {
      finish();
      return;
    }
    const icon = document.querySelector(".coinInfoTable svg.chart-fullscreen-icon");
    if (!icon || icon.getClientRects().length === 0) return;
    if (isExpanded(icon)) {
      finish(true);
      return;
    }
    // Wait between clicks in case React has not finished hydrating handlers yet.
    const now = Date.now();
    if (now - lastClickAt < 400) return;
    lastClickAt = now;
    const target = icon.closest("button, [role='button']") || icon.parentElement || icon;
    target.click();
    requestAnimationFrame(() => {
      const current = document.querySelector(".coinInfoTable svg.chart-fullscreen-icon");
      if (current && isExpanded(current)) finish(true);
    });
  }

  function start() {
    observer = new MutationObserver(attempt);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    timer = setInterval(attempt, 300);
    attempt();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
