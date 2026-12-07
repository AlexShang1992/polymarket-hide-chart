(() => {
  "use strict";

  // Permanent live shortcut URL (e.g. /zh/event/btc-updown-5m) -> current live round.
  // Also supports Alfred/external triggers via #pm-local-workspace and #pm-local-close.
  const liveShortcut = window.location.pathname.match(
    /^(\/[a-z]{2}(?:-[a-z]{2})?)?\/event\/btc-updown-(5m|15m)\/?$/i,
  );
  if (liveShortcut) {
    const hash = window.location.hash;
    const period = liveShortcut[2].toLowerCase();
    const duration = period === "5m" ? 300 : 900;
    const slot = Math.floor(Date.now() / (duration * 1000)) * duration;
    const targetUrl = `${liveShortcut[1] || ""}/event/btc-updown-${period}-${slot}`;

    if (hash === "#pm-local-close" && chrome?.runtime?.sendMessage) {
      chrome.runtime.sendMessage({ type: "pm-close-workspace", includeSenderTab: true }, () => {
        void chrome.runtime.lastError;
      });
      return;
    }

    if (hash === "#pm-local-workspace" && chrome?.runtime?.sendMessage) {
      let navigated = false;
      const goLive = () => {
        if (navigated) return;
        navigated = true;
        window.location.replace(targetUrl);
      };
      const fallbackTimer = setTimeout(goLive, 800);
      chrome.runtime.sendMessage(
        {
          type: "pm-open-trend-window",
          screen: {
            availLeft: window.screen.availLeft ?? 0,
            availTop: window.screen.availTop ?? 0,
            availWidth: window.screen.availWidth,
            availHeight: window.screen.availHeight,
          },
        },
        () => {
          void chrome.runtime.lastError;
          clearTimeout(fallbackTimer);
          goLive();
        },
      );
      return;
    }

    window.location.replace(targetUrl);
    return;
  }

  function roundSeries(url) {
    const slug = url.pathname.match(/\/event\/([^/]+)\/?$/)?.[1];
    return slug?.match(/^(.+-updown-\d+[mhd])-\d+$/)?.[1];
  }

  window.addEventListener("click", (event) => {
    // Preserve open-in-new-tab, middle-click and browser shortcut behavior.
    if (event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    const anchor = event.target instanceof Element
      ? event.target.closest("a[href]") : null;
    if (!anchor || anchor.hasAttribute("download") ||
        (anchor.target && anchor.target !== "_self")) return;

    const destination = new URL(anchor.href, window.location.href);
    const current = new URL(window.location.href);
    const series = roundSeries(current);
    if (!series || destination.origin !== current.origin ||
        roundSeries(destination) !== series) return;

    // Only the left chart's round bar, including its small past-round links
    // and "Go to live" link. Recommendations and trading controls are outside.
    const bar = anchor.closest("div.relative.flex.flex-col");
    if (!bar || !Array.from(bar.querySelectorAll("#price-chart-container"))
      .some((chart) => chart.parentElement?.parentElement === bar)) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (destination.href === current.href) {
      window.location.reload();
    } else {
      window.location.assign(destination.href);
    }
  }, true);
})();
