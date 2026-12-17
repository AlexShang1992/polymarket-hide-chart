(() => {
  "use strict";

  const toolbarId = "pm-local-trend-toolbar";
  const destination = "https://www.binance.com/zh-CN/trade/BTC_USDT?type=spot#pm-local-chart-fullscreen";
  let pending = false;

  window.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey ||
        event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element
      ? event.target.closest("#pm-local-trend-toolbar > a.pm-local-trend-link")
      : null;
    if (!link) return;

    // Open via background service worker so both windows snap into the left-21% / right-79% layout.
    event.preventDefault();
    event.stopImmediatePropagation();
    const fallbackOpen = () => {
      const width = Math.min(1280, Math.max(900, Math.round(window.screen.availWidth * 0.72)));
      const height = Math.min(820, Math.max(600, Math.round(window.screen.availHeight * 0.75)));
      const left = Math.max(0, Math.round((window.screen.availWidth - width) / 2));
      const top = Math.max(0, Math.round((window.screen.availHeight - height) / 2));
      window.open(
        destination,
        "_blank",
        `popup=yes,width=${width},height=${height},left=${left},top=${top},noopener,noreferrer`,
      );
    };
    if (!chrome?.runtime?.sendMessage) {
      fallbackOpen();
      return;
    }
    const screenInfo = {
      availLeft: window.screen.availLeft ?? 0,
      availTop: window.screen.availTop ?? 0,
      availWidth: window.screen.availWidth,
      availHeight: window.screen.availHeight,
    };
    chrome.runtime.sendMessage({ type: "pm-open-trend-window", screen: screenInfo }, (reply) => {
      if (chrome.runtime.lastError || !reply?.ok) fallbackOpen();
    });
  }, true);

  function syncButton() {
    pending = false;
    const existing = document.getElementById(toolbarId);
    if (!/\/event\/btc-updown-\d+[mhd]-\d+\/?$/i.test(window.location.pathname)) {
      existing?.remove();
      return;
    }
    if (existing && existing.isConnected && existing.parentElement?.matches("div.relative.flex.flex-col")) {
      return;
    }

    // The chart's grandparent also holds the round navigation. Append after
    // that navigation, directly above the order book, without resizing the plot.
    const chart = Array.from(document.querySelectorAll("#price-chart-container"))
      .find((element) => element.getClientRects().length > 0);
    const bar = chart?.parentElement?.parentElement;
    if (!bar?.matches("div.relative.flex.flex-col")) return;
    if (existing?.parentElement === bar) return;
    existing?.remove();

    const toolbar = document.createElement("div");
    toolbar.id = toolbarId;
    const link = document.createElement("a");
    link.className = "pm-local-trend-link";
    link.textContent = "趋势";
    link.href = destination;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    toolbar.append(link);
    bar.append(toolbar);
  }

  let syncTimer = null;
  function scheduleSync(immediate = false) {
    if (immediate) {
      if (syncTimer !== null) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      if (pending) return;
      pending = true;
      requestAnimationFrame(syncButton);
      return;
    }
    if (pending || syncTimer !== null) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (pending) return;
      pending = true;
      requestAnimationFrame(syncButton);
    }, 300);
  }

  function start() {
    new MutationObserver((changes) => {
      const relevant = changes.some((change) => {
        if (change.addedNodes.length === 0 && change.removedNodes.length === 0) return false;
        const el = change.target instanceof Element ? change.target : change.target.parentElement;
        if (!el) return true;
        if (el.closest("#trade-widget, #pm-local-streak-stats, #pm-local-trend-toolbar")) return false;
        return true;
      });
      if (relevant) scheduleSync(false);
    }).observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
    window.addEventListener("popstate", () => scheduleSync(true));
    syncButton();
  }

  if (chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "pm-ping") {
        sendResponse({ polymarket: true });
        return false;
      }
      return false;
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
