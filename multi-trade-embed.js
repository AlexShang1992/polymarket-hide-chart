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

  let observedWidget = null;
  let widgetRo = null;
  let lastPayloadKey = "";
  let metricsTimer = null;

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
    const key = `${coin}|${period}|${slot}|${height}`;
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
          ready: true,
        },
        window.location.origin,
      );
    } catch { /* Ignore if parent navigated away. */ }
  }

  function scheduleMetrics(immediate = false) {
    if (immediate) {
      if (metricsTimer !== null) {
        clearTimeout(metricsTimer);
        metricsTimer = null;
      }
      postMetrics(false);
      return;
    }
    if (metricsTimer !== null) return;
    metricsTimer = setTimeout(() => {
      metricsTimer = null;
      postMetrics(false);
    }, 120);
  }

  function attachWidgetObserver() {
    const tw = document.getElementById("trade-widget");
    if (!tw || tw === observedWidget) return;
    if (widgetRo) {
      try { widgetRo.disconnect(); } catch { /* Ignore. */ }
    }
    observedWidget = tw;
    if (typeof ResizeObserver === "function") {
      widgetRo = new ResizeObserver(() => scheduleMetrics(false));
      widgetRo.observe(tw);
    }
    postMetrics(true);
  }

  // Forward order success / failure / pending toast notifications from Polymarket's
  // Notifications viewport inside this iframe up to the main page's bottom-right corner.
  const TOAST_REGION_SEL = 'div[role="region"][aria-label*="Notification"], div[role="region"][aria-label*="通知"], [data-sonner-toaster]';
  const ERROR_RE = /失败|错误|不足|拒绝|取消|无法|超限|无效|异常|超时|未成交|fail|error|insufficient|reject|cancel|invalid|denied|unable|couldn't|could not|revert|not enough|timeout|unfilled/i;
  const SUCCESS_RE = /成功|成交|已买入|已卖出|已下单|已完成|已兑现|filled|bought|sold|placed|success|submitted|complete|cashed out|order confirmed/i;
  const LOADING_RE = /提交中|处理中|下单中|确认中|等待|签名中|submitting|pending|loading|placing|confirming|processing/i;
  const IGNORE_LINE_RE = /^(close|关闭|dismiss|×|✕|x|notifications?)$/i;

  const observedToastRegions = new WeakSet();
  const sentToastSignatures = new Map(); // toastId -> signature
  let toastSeq = 0;
  let toastScanTimer = null;

  function extractToastLines(el) {
    const lines = [];
    const seen = new Set();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.closest("svg, style, script, .sr-only")) continue;
      const btn = parent.closest("button");
      const raw = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (!raw || IGNORE_LINE_RE.test(raw)) continue;
      if (btn && raw.length <= 4) continue;
      if (!seen.has(raw)) {
        seen.add(raw);
        lines.push(raw);
      }
    }
    return lines;
  }

  function inferToastVariant(el, fullText) {
    const dataType = (el.getAttribute("data-type") || el.getAttribute("data-variant") || el.dataset?.type || "").toLowerCase();
    if (dataType.includes("error") || dataType.includes("danger") || dataType.includes("destructive")) return "error";
    if (dataType.includes("success")) return "success";
    if (dataType.includes("loading")) return "loading";

    if (ERROR_RE.test(fullText)) return "error";
    if (SUCCESS_RE.test(fullText)) return "success";

    const htmlHint = el.innerHTML || "";
    if (/text-pk-(?:content-accent-)?red|bg-pk-red|text-red-|stroke="#(?:ef4444|dc2626|f45b69)/i.test(htmlHint)) {
      return "error";
    }
    if (/text-pk-(?:content-accent-)?green|bg-pk-green|text-green-|emerald|stroke="#(?:16a34a|22c55e|27c98b)/i.test(htmlHint)) {
      return "success";
    }
    if (/animate-spin/i.test(htmlHint) || LOADING_RE.test(fullText)) {
      return "loading";
    }
    return "info";
  }

  function scanToastRegions() {
    toastScanTimer = null;
    const regions = document.querySelectorAll(TOAST_REGION_SEL);
    if (regions.length === 0) return;

    const route = parseRoute();
    const coin = route.coin || initialRoute.coin;
    const activeIds = new Set();

    for (const region of regions) {
      if (!observedToastRegions.has(region)) {
        observedToastRegions.add(region);
        new MutationObserver(() => scheduleToastScan()).observe(region, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ["data-type", "data-variant", "class"],
        });
      }

      // Prefer explicit toast item nodes (Base UI / Radix / Sonner); fall back to direct children.
      const explicit = Array.from(region.querySelectorAll('[role="status"], [role="alert"], [data-sonner-toast], [data-toast], [data-slot="toast"], [data-base-ui-toast]'))
        .filter((el) => !el.parentElement?.closest('[role="status"], [role="alert"], [data-sonner-toast], [data-toast], [data-slot="toast"], [data-base-ui-toast]'));
      const candidates = explicit.length > 0
        ? explicit
        : (region.matches("ol, ul")
          ? Array.from(region.children)
          : Array.from(region.children).flatMap((child) =>
            child.matches("ol, ul") ? Array.from(child.children) : [child]));

      for (const item of candidates) {
        if (!(item instanceof Element)) continue;
        const lines = extractToastLines(item);
        if (lines.length === 0) continue;

        if (!item.dataset.pmToastId) {
          item.dataset.pmToastId = String(++toastSeq);
        }
        const toastId = item.dataset.pmToastId;
        activeIds.add(toastId);

        const title = lines[0].slice(0, 120);
        const body = lines.slice(1).join(" · ").slice(0, 220);
        const variant = inferToastVariant(item, `${title} ${body}`);
        const sig = `${variant}|${title}|${body}`;
        if (sentToastSignatures.get(toastId) === sig) continue;
        sentToastSignatures.set(toastId, sig);

        try {
          window.parent.postMessage(
            {
              type: "pm-local-embed-toast",
              coin,
              toastId,
              title,
              body,
              variant,
            },
            window.location.origin,
          );
        } catch { /* Ignore if parent navigated away. */ }
      }
    }

    // Prune closed toast signatures so map stays tiny.
    if (sentToastSignatures.size > 30) {
      for (const id of sentToastSignatures.keys()) {
        if (!activeIds.has(id)) sentToastSignatures.delete(id);
      }
    }
  }

  function scheduleToastScan() {
    if (toastScanTimer !== null) return;
    toastScanTimer = setTimeout(scanToastRegions, 60);
  }

  window.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target?.closest("#trade-widget button")) return;
    const route = parseRoute();
    try {
      window.parent.postMessage(
        {
          type: "pm-local-embed-trade-click",
          coin: route.coin || initialRoute.coin,
        },
        window.location.origin,
      );
    } catch { /* Ignore. */ }
    // Also scan toasts quickly right after an order click.
    setTimeout(scheduleToastScan, 250);
    setTimeout(scheduleToastScan, 900);
  }, true);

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
    scanToastRegions();

    new MutationObserver((changes) => {
      attachWidgetObserver();
      scheduleMetrics(false);
      // Detect lazily mounted Notifications portal or direct toast additions.
      for (const c of changes) {
        if (c.addedNodes.length > 0) {
          scheduleToastScan();
          break;
        }
      }
    }).observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
    });

    setInterval(() => {
      attachWidgetObserver();
      postMetrics(false);
    }, 1500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
