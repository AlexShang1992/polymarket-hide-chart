(() => {
  "use strict";

  const reloadKey = "pm-local-quote-reload-at";
  const awayThresholdMs = 4000;
  const resumeGraceMs = 4500;
  const idleStaleMs = 15000;
  const reloadCooldownMs = 20000;
  const minRemainingMs = 8000;

  let lastRoute = "";
  let lastQuoteKey = null;
  let lastQuoteChangeAt = Date.now();
  let awaySince = null;
  let resumeCheckAt = null;
  let resumeBaselineKey = null;
  let reloading = false;

  function currentLiveRound() {
    const match = window.location.pathname.match(/\/event\/([a-z0-9]+)-updown-(5m|15m)-(\d+)\/?$/i);
    if (!match) return null;
    const start = Number(match[3]);
    const duration = match[2].toLowerCase() === "5m" ? 300 : 900;
    const end = start + duration;
    const now = Date.now();
    if (now < start * 1000 || now >= end * 1000) return null;
    return { start, end, remainingMs: end * 1000 - now };
  }

  function readQuotes() {
    const buttons = Array.from(document.querySelectorAll("#trade-widget button.trading-button"));
    if (buttons.length < 2) return null;
    const prices = [];
    for (const button of buttons) {
      const compact = button.textContent.replace(/\s+/g, "");
      const match = compact.match(/^(?:Up|Down)(\d+(?:\.\d+)?)¢$/i);
      if (match) prices.push(Number(match[1]));
    }
    if (prices.length < 2) return null;
    return {
      key: prices.join("/"),
      isExtreme: prices.some((price) => price <= 2 || price >= 98),
    };
  }

  function isUserBusy() {
    const active = document.activeElement;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return true;
    if (document.querySelector('[role="dialog"][data-state="open"]')) return true;
    return false;
  }

  function inCooldown() {
    try {
      const prev = Number(sessionStorage.getItem(reloadKey) || "0");
      return Number.isFinite(prev) && Date.now() - prev < reloadCooldownMs;
    } catch {
      return false;
    }
  }

  function triggerReload() {
    if (reloading || document.hidden || isUserBusy() || inCooldown()) return;
    reloading = true;
    try {
      sessionStorage.setItem(reloadKey, String(Date.now()));
    } catch { /* Ignore storage errors. */ }
    window.location.reload();
  }

  function resetTracking() {
    lastRoute = window.location.pathname;
    lastQuoteKey = null;
    lastQuoteChangeAt = Date.now();
    awaySince = null;
    resumeCheckAt = null;
    resumeBaselineKey = null;
  }

  function sampleQuote() {
    if (window.location.pathname !== lastRoute) resetTracking();
    const live = currentLiveRound();
    if (!live) {
      resumeCheckAt = null;
      return;
    }
    const quote = readQuotes();
    if (!quote) return;

    const now = Date.now();
    if (lastQuoteKey === null) {
      lastQuoteKey = quote.key;
      lastQuoteChangeAt = now;
      return;
    }

    if (quote.key !== lastQuoteKey) {
      lastQuoteKey = quote.key;
      lastQuoteChangeAt = now;
      // Quotes are alive and moving; cancel any pending resume reload.
      resumeCheckAt = null;
      resumeBaselineKey = null;
      return;
    }

    if (document.hidden || quote.isExtreme || live.remainingMs <= minRemainingMs) return;

    // Path 1: Returned from another screen/tab and quotes stayed frozen through the grace window.
    if (resumeCheckAt !== null && now >= resumeCheckAt && quote.key === resumeBaselineKey) {
      triggerReload();
      return;
    }

    // Path 2: Quotes stayed completely frozen for 15s during an active non-extreme round.
    if (now - lastQuoteChangeAt >= idleStaleMs) {
      triggerReload();
    }
  }

  function markAway() {
    if (awaySince === null) awaySince = Date.now();
  }

  function markReturned() {
    if (document.hidden) return;
    const now = Date.now();
    const awayMs = awaySince === null ? 0 : now - awaySince;
    awaySince = null;
    if (awayMs < awayThresholdMs) return;

    const live = currentLiveRound();
    const quote = readQuotes();
    if (!live || !quote || quote.isExtreme || live.remainingMs <= minRemainingMs) return;

    lastQuoteKey = quote.key;
    resumeBaselineKey = quote.key;
    resumeCheckAt = now + resumeGraceMs;
  }

  function start() {
    resetTracking();
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) markAway();
      else markReturned();
    });
    window.addEventListener("blur", markAway);
    window.addEventListener("focus", markReturned);
    window.addEventListener("pageshow", markReturned);

    new MutationObserver(sampleQuote).observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    setInterval(sampleQuote, 1000);
    sampleQuote();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
