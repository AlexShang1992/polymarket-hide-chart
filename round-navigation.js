(() => {
  "use strict";

  // Permanent live shortcut URL (e.g. /zh/event/btc-updown-5m) -> current live round.
  // External triggers (?pm_action=workspace/close or #pm-local-*) are handled directly in trend-window.js.
  const liveShortcut = window.location.pathname.match(
    /^(\/[a-z]{2}(?:-[a-z]{2})?)?\/event\/([a-z0-9]+)-updown-(5m|15m)\/?$/i,
  );
  if (liveShortcut) {
    const params = new URLSearchParams(window.location.search);
    const hash = window.location.hash;
    if (params.has("pm_action") || hash === "#pm-local-workspace" || hash === "#pm-local-close") {
      return;
    }
    const coin = liveShortcut[2].toLowerCase();
    const period = liveShortcut[3].toLowerCase();
    const duration = period === "5m" ? 300 : 900;
    const slot = Math.floor(Date.now() / (duration * 1000)) * duration;
    window.location.replace(`${liveShortcut[1] || ""}/event/${coin}-updown-${period}-${slot}`);
  }

  // Bridge popup toggle (pmLocalBookRestSync, default enabled) to MAIN-world book-rest-sync.js.
  const restSyncKey = "pmLocalBookRestSync";
  const applyRestSyncFlag = (value) => {
    const on = value !== false;
    document.documentElement.dataset.pmLocalRestSync = on ? "1" : "0";
    window.dispatchEvent(new Event("pm-local-rest-sync-change"));
  };
  if (chrome?.storage?.local) {
    chrome.storage.local.get(restSyncKey, (stored) => {
      applyRestSyncFlag(stored?.[restSyncKey]);
    });
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area === "local" && restSyncKey in changes) {
        applyRestSyncFlag(changes[restSyncKey].newValue);
      }
    });
  }
})();
