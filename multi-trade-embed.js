(() => {
  "use strict";

  if (window.top === window || !window.location.hash.includes("pm-local-widget-embed")) return;

  const EMBED_CLASS = "pm-local-embed-mode";
  const REST_SYNC_KEY = "pmLocalBookRestSync";

  function ensureEmbedClass() {
    const root = document.documentElement;
    if (root && !root.classList.contains(EMBED_CLASS)) {
      root.classList.add(EMBED_CLASS);
    }
  }

  ensureEmbedClass();

  // Keep embed class intact even if Next.js / theme logic rewrites <html> className.
  new MutationObserver(() => ensureEmbedClass()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });

  // Bridge REST sync toggle to MAIN-world book-rest-sync.js inside this iframe too.
  const applyRestSyncFlag = (value) => {
    const on = value !== false;
    document.documentElement.dataset.pmLocalRestSync = on ? "1" : "0";
    window.dispatchEvent(new Event("pm-local-rest-sync-change"));
  };
  if (chrome?.storage?.local) {
    chrome.storage.local.get(REST_SYNC_KEY, (stored) => {
      applyRestSyncFlag(stored?.[REST_SYNC_KEY]);
    });
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area === "local" && REST_SYNC_KEY in changes) {
        applyRestSyncFlag(changes[REST_SYNC_KEY].newValue);
      }
    });
  }

  function parseRoute(pathname = window.location.pathname) {
    const match = pathname.match(/\/event\/([a-z0-9]+)-updown-(5m|15m)-(\d+)\/?$/i);
    if (!match) return { coin: "", period: "", slot: 0 };
    return {
      coin: match[1].toUpperCase(),
      period: match[2].toLowerCase(),
      slot: Number(match[3]),
    };
  }

  const initialRoute = parseRoute();

  function readPriceSummary() {
    const container = document.getElementById("price-chart-container");
    if (!container) return { priceText: "", deltaText: "", deltaDir: "" };
    const text = (container.innerText || "").replace(/\s+/g, " ").trim();
    const prices = text.match(/\$[\d,]+(?:\.\d+)?/g) || [];
    // Typically: 目标价格 $X  当前价格 ▲/▼ $delta $Y
    let priceText = "";
    let deltaText = "";
    let deltaDir = "";

    const curMatch = text.match(/(?:当前价格|Current\s+price)[^$]*(\$\s?[\d,]+(?:\.\d+)?)(?:[^$]*(\$\s?[\d,]+(?:\.\d+)?))?/i);
    if (curMatch) {
      if (curMatch[2]) {
        deltaText = curMatch[1].replace(/\s+/g, "");
        priceText = curMatch[2].replace(/\s+/g, "");
      } else {
        priceText = curMatch[1].replace(/\s+/g, "");
      }
    } else if (prices.length > 0) {
      priceText = prices[prices.length - 1];
    }

    // Detect up/down arrow color or direction near delta
    const arrowSvg = container.querySelector('svg[viewBox="0 0 12 12"]');
    if (arrowSvg && deltaText) {
      const cls = (arrowSvg.getAttribute("class") || "") + " " + (arrowSvg.parentElement?.className || "");
      if (/rotate-180|red|down|danger|crimson/i.test(cls)) {
        deltaDir = "down";
        deltaText = `▼ ${deltaText}`;
      } else if (/green|up|emerald|success/i.test(cls)) {
        deltaDir = "up";
        deltaText = `▲ ${deltaText}`;
      } else {
        // Fallback: compare current vs target price numerically
        const targetMatch = text.match(/(?:目标价格|Price\s+to\s+beat)[^$]*\$([\d,]+(?:\.\d+)?)/i);
        const targetNum = targetMatch ? Number(targetMatch[1].replace(/,/g, "")) : NaN;
        const curNum = priceText ? Number(priceText.replace(/[$,]/g, "")) : NaN;
        if (Number.isFinite(targetNum) && Number.isFinite(curNum)) {
          deltaDir = curNum >= targetNum ? "up" : "down";
          deltaText = `${deltaDir === "up" ? "▲" : "▼"} ${deltaText}`;
        }
      }
    }

    return { priceText, deltaText, deltaDir };
  }

  let observedWidget = null;
  let widgetRo = null;
  let lastPayloadKey = "";

  function postMetrics(force = false) {
    const tw = document.getElementById("trade-widget");
    if (!tw) return;
    const rect = tw.getBoundingClientRect();
    const twHeight = Math.ceil(Math.max(rect.height, tw.scrollHeight));
    if (twHeight < 100) return;

    let height = twHeight;

    // Expand modestly ONLY for visible dropdown menus anchored near #trade-widget.
    // Never expand for [role="dialog"] or full-viewport wallet/error overlays (prevents blank gaps after Cancel).
    for (const pop of document.querySelectorAll('[role="menu"], [role="listbox"]')) {
      const pr = pop.getBoundingClientRect();
      if (pr.width <= 0 || pr.height <= 0 || pr.height > 260) continue;
      const cs = window.getComputedStyle(pop);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
      if (pr.top < twHeight + 40 && pr.bottom > height) {
        height = Math.min(twHeight + 180, Math.ceil(pr.bottom));
      }
    }

    const route = parseRoute();
    const coin = route.coin || initialRoute.coin;
    const period = route.period || initialRoute.period;
    const slot = route.slot || initialRoute.slot;
    const { priceText, deltaText, deltaDir } = readPriceSummary();
    const key = `${coin}|${period}|${slot}|${height}|${priceText}|${deltaText}|${deltaDir}`;
    if (!force && key === lastPayloadKey) return;
    lastPayloadKey = key;

    try {
      window.parent.postMessage(
        {
          type: "pm-local-embed-metrics",
          coin,
          period,
          slot,
          height,
          priceText,
          deltaText,
          deltaDir,
          ready: true,
        },
        window.location.origin,
      );
    } catch { /* Ignore if parent navigated away. */ }
  }

  function attachWidgetObserver() {
    const tw = document.getElementById("trade-widget");
    if (!tw || tw === observedWidget) return;
    if (widgetRo) {
      try { widgetRo.disconnect(); } catch { /* Ignore. */ }
    }
    observedWidget = tw;
    if (typeof ResizeObserver === "function") {
      widgetRo = new ResizeObserver(() => postMetrics(false));
      widgetRo.observe(tw);
    }
    postMetrics(true);
  }

  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;

    if (data.type === "pm-local-embed-width" && Number.isFinite(data.width) && data.width >= 200) {
      document.documentElement.style.setProperty("--pm-embed-w", `${Math.round(data.width)}px`);
      requestAnimationFrame(() => postMetrics(true));
      return;
    }

    if (data.type === "pm-local-embed-navigate" && typeof data.slug === "string") {
      const targetSlug = data.slug.toLowerCase();
      if (window.location.pathname.toLowerCase().includes(`/event/${targetSlug}`)) return;

      // Prefer clicking an existing same-origin round link for instant SPA navigation (no re-login).
      const link = Array.from(document.querySelectorAll('a[href*="/event/"]'))
        .find((a) => (a.getAttribute("href") || "").toLowerCase().includes(`/event/${targetSlug}`));
      if (link) {
        link.click();
        setTimeout(() => postMetrics(true), 500);
        return;
      }
      if (typeof data.url === "string" && data.url.startsWith(window.location.origin)) {
        window.location.replace(data.url);
      }
    }
  });

  function start() {
    const route = parseRoute();
    try {
      window.parent.postMessage(
        {
          type: "pm-local-embed-ready",
          coin: route.coin || initialRoute.coin,
          period: route.period || initialRoute.period,
          slot: route.slot || initialRoute.slot,
        },
        window.location.origin,
      );
    } catch { /* Ignore. */ }

    attachWidgetObserver();
    new MutationObserver(() => {
      attachWidgetObserver();
      postMetrics(false);
    }).observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
    });

    setInterval(() => {
      attachWidgetObserver();
      postMetrics(false);
    }, 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
