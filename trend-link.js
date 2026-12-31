(() => {
  "use strict";

  const toolbarId = "pm-local-trend-toolbar";
  let pending = false;

  function parseCoinSymbol(pathname = window.location.pathname) {
    const match = pathname.match(/\/event\/([a-z0-9]+)-updown-\d+[mhd]-\d+\/?$/i);
    return match ? match[1].toUpperCase() : null;
  }

  function trendDestination(symbol) {
    const safe = /^[A-Z0-9]{2,12}$/.test(String(symbol || "").toUpperCase())
      ? String(symbol).toUpperCase()
      : "BTC";
    return `https://www.binance.com/zh-CN/trade/${safe}_USDT?type=spot#pm-local-chart-fullscreen`;
  }

  window.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey ||
        event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element
      ? event.target.closest("#pm-local-trend-toolbar > a.pm-local-trend-link")
      : null;
    if (!link) return;

    const symbol = parseCoinSymbol() || link.dataset.symbol || "BTC";
    const destination = trendDestination(symbol);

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
    chrome.runtime.sendMessage({ type: "pm-open-trend-window", symbol, screen: screenInfo }, (reply) => {
      if (chrome.runtime.lastError || !reply?.ok) fallbackOpen();
    });
  }, true);

  function findVisibleBar() {
    const chart = Array.from(document.querySelectorAll("#price-chart-container"))
      .find((element) => element.getClientRects().length > 0);
    const bar = chart?.parentElement?.parentElement;
    return bar?.matches("div.relative.flex.flex-col") ? bar : null;
  }

  function syncButton() {
    pending = false;
    const existing = document.getElementById(toolbarId);
    const symbol = parseCoinSymbol();
    if (!symbol) {
      existing?.remove();
      return;
    }

    // The chart's grandparent also holds the round navigation. Append after
    // that navigation, directly above the order book, without resizing the plot.
    const bar = findVisibleBar();
    if (!bar) return;

    const destination = trendDestination(symbol);
    const existingLink = existing?.querySelector(":scope > a.pm-local-trend-link");
    if (existing && existingLink) {
      if (existingLink.dataset.symbol !== symbol || existingLink.href !== destination) {
        existingLink.dataset.symbol = symbol;
        existingLink.href = destination;
      }
      if (existing.parentElement === bar) {
        if (existing.nextElementSibling) bar.append(existing);
        return;
      }
      bar.append(existing);
      globalThis.pmLocalStreaks?.syncDom?.();
      return;
    }
    existing?.remove();

    const toolbar = document.createElement("div");
    toolbar.id = toolbarId;
    const link = document.createElement("a");
    link.className = "pm-local-trend-link";
    link.textContent = "趋势";
    link.dataset.symbol = symbol;
    link.href = destination;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    toolbar.append(link);
    bar.append(toolbar);
    globalThis.pmLocalStreaks?.syncDom?.();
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
        if (el.closest("#trade-widget, #pm-local-streak-stats, #pm-local-trend-toolbar, #pm-local-coin-switcher, #pm-local-recent-circles, #pm-local-past-menu, #pm-local-current-streak, #pm-local-future-pos-strip, #pm-local-multi-trade, #pm-local-toast-stack, .pm-local-pos-badge, .pm-local-menu-pos-badge, .pm-local-coin-pos-dot")) return false;
        return true;
      });
      if (relevant) scheduleSync(false);
    }).observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
    window.addEventListener("popstate", () => scheduleSync(true));
    window.addEventListener("resize", () => scheduleSync(false));
    document.addEventListener("visibilitychange", () => scheduleSync(true));
    setInterval(() => scheduleSync(false), 1500);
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
