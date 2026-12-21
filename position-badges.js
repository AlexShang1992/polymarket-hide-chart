(() => {
  "use strict";

  const BADGE_CLASS = "pm-local-pos-badge";
  const COIN_DOT_CLASS = "pm-local-coin-pos-dot";
  const CACHE_KEY = "pm-local-positions-cache-v1";
  const POLL_MS = 10000;
  const ADDRESS_RE = /^0x[a-f0-9]{40}$/i;
  const SLUG_RE = /^([a-z0-9]+)-updown-(5m|15m)-(\d+)$/i;

  let cachedWallet = null;
  let positionsBySlug = new Map();
  let lastWallet = null;
  let nextFetchAt = 0;
  let pending = false;
  let scheduled = false;
  let syncTimer = null;
  let fastTimers = [];

  function parseRoute(pathname = window.location.pathname) {
    const match = pathname.match(/^(\/[a-z]{2}(?:-[a-z]{2})?)?\/event\/([a-z0-9]+)-updown-(5m|15m)-(\d+)\/?$/i);
    if (!match) return null;
    const period = match[3].toLowerCase();
    return {
      symbol: match[2].toUpperCase(),
      coinSlug: match[2].toLowerCase(),
      period,
      duration: period === "5m" ? 300 : 900,
      start: Number(match[4]),
    };
  }

  function extractUserFromUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl.includes("data-api.polymarket.com/v2/positions")) return null;
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      const user = (parsed.searchParams.get("user") || "").trim();
      return ADDRESS_RE.test(user) ? user.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  function getWalletAddress() {
    try {
      const stored = (localStorage.getItem("polymarket.auth.proxyWallet") || "").trim();
      if (ADDRESS_RE.test(stored)) {
        cachedWallet = stored.toLowerCase();
        return cachedWallet;
      }
    } catch { /* Ignore storage restrictions. */ }
    if (cachedWallet) return cachedWallet;
    try {
      const entries = performance.getEntriesByType("resource");
      for (let i = entries.length - 1; i >= 0; i--) {
        const user = extractUserFromUrl(entries[i].name);
        if (user) {
          cachedWallet = user;
          return cachedWallet;
        }
      }
    } catch { /* Ignore resource API error. */ }
    return null;
  }

  function loadCache(wallet) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
      if (!saved || saved.wallet !== wallet || !Number.isFinite(saved.at) ||
          saved.at > Date.now() || Date.now() - saved.at > 30000 || !Array.isArray(saved.entries)) {
        return;
      }
      const next = new Map();
      for (const entry of saved.entries) {
        if (entry && typeof entry.slug === "string" && Number.isFinite(entry.start) && Number.isFinite(entry.end)) {
          next.set(entry.slug, entry);
        }
      }
      positionsBySlug = next;
    } catch { /* Optional cache. */ }
  }

  function saveCache(wallet) {
    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify({
        wallet,
        at: Date.now(),
        entries: Array.from(positionsBySlug.values()),
      }));
    } catch { /* Optional cache. */ }
  }

  function formatUsd(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "$0";
    if (n >= 10 || Math.abs(n - Math.round(n)) < 0.05) return `$${Math.round(n)}`;
    return `$${n.toFixed(1).replace(/\.0$/, "")}`;
  }

  function formatSignedUsd(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "$0";
    const sign = n >= 0 ? "+" : "-";
    return `${sign}$${Math.abs(n).toFixed(2)}`;
  }

  function clearAll() {
    for (const el of document.querySelectorAll(`.${BADGE_CLASS}, .${COIN_DOT_CLASS}`)) {
      el.remove();
    }
    for (const btn of document.querySelectorAll("button[data-pm-has-future-pos]")) {
      delete btn.dataset.pmHasFuturePos;
      if (btn.dataset.pmOrigTitle !== undefined) {
        btn.title = btn.dataset.pmOrigTitle;
        delete btn.dataset.pmOrigTitle;
      }
    }
  }

  function findVisibleBar() {
    const chart = Array.from(document.querySelectorAll("#price-chart-container"))
      .find((el) => el.getClientRects().length > 0);
    const bar = chart?.parentElement?.parentElement;
    return bar?.matches("div.relative.flex.flex-col") ? bar : null;
  }

  function isOfficialCircle(anchor) {
    return Array.from(anchor.classList).some((name) => /^bg-pk-(green|red)-\d+(?:\/\d+)?$/.test(name));
  }

  function buildTitle(entry) {
    const lines = [];
    for (const [side, label] of [["up", "UP"], ["down", "DOWN"]]) {
      const leg = entry[side];
      if (!leg || leg.size <= 0) continue;
      const pnl = leg.value - leg.cost;
      lines.push(`${label}：本金 $${leg.cost.toFixed(2)} / ${leg.size.toFixed(2)} 份 / 现值 $${leg.value.toFixed(2)}（${formatSignedUsd(pnl)}）`);
    }
    return lines.join("\n");
  }

  function buildSignature(entry) {
    const u = entry.up ? `${entry.up.cost.toFixed(2)}:${entry.up.size.toFixed(2)}` : "";
    const d = entry.down ? `${entry.down.cost.toFixed(2)}:${entry.down.size.toFixed(2)}` : "";
    return `${entry.slug}|${u}|${d}`;
  }

  function renderPillBadges(bar, route) {
    const anchors = Array.from(bar.querySelectorAll("a[href]"))
      .filter((a) => !a.closest("#price-chart-container, #pm-local-recent-circles, #pm-local-trend-toolbar"));

    let maxVisibleStart = 0;
    const seenValid = new Set();

    for (const anchor of anchors) {
      let existing = anchor.querySelector(`:scope > .${BADGE_CLASS}`);
      if (isOfficialCircle(anchor) || anchor.classList.contains("pm-local-duplicate-round") || anchor.getClientRects().length === 0) {
        existing?.remove();
        continue;
      }

      let slug = null;
      let startSec = null;
      try {
        const parsed = new URL(anchor.href, window.location.origin);
        if (parsed.origin !== window.location.origin) {
          existing?.remove();
          continue;
        }
        const m = parsed.pathname.match(/\/event\/([a-z0-9]+-updown-(?:5m|15m)-(\d+))\/?$/i);
        if (m) {
          slug = m[1].toLowerCase();
          startSec = Number(m[2]);
        }
      } catch { /* Ignore malformed href. */ }

      if (!slug) {
        existing?.remove();
        continue;
      }
      seenValid.add(slug);
      if (startSec > maxVisibleStart) maxVisibleStart = startSec;

      const entry = positionsBySlug.get(slug);
      if (!entry) {
        existing?.remove();
        continue;
      }

      const sig = buildSignature(entry);
      if (!existing) {
        existing = document.createElement("span");
        existing.className = BADGE_CLASS;
        anchor.append(existing);
      }
      if (existing.dataset.signature !== sig) {
        existing.dataset.signature = sig;
        existing.replaceChildren();
        if (entry.up && entry.up.size > 0) {
          const s = document.createElement("span");
          s.className = "pm-local-pos-up";
          s.textContent = `↑${formatUsd(entry.up.cost)}`;
          existing.append(s);
        }
        if (entry.down && entry.down.size > 0) {
          const s = document.createElement("span");
          s.className = "pm-local-pos-down";
          s.textContent = `↓${formatUsd(entry.down.cost)}`;
          existing.append(s);
        }
      }
      const title = buildTitle(entry);
      if (existing.title !== title) existing.title = title;
    }

    // Highlight the "More" button if the user holds open future bets beyond the visible pills.
    const nowMs = Date.now();
    let hiddenFutureCount = 0;
    if (route && maxVisibleStart > 0) {
      for (const entry of positionsBySlug.values()) {
        if (entry.coin === route.coinSlug && entry.period === route.period &&
            entry.end * 1000 > nowMs && entry.start > maxVisibleStart && !seenValid.has(entry.slug)) {
          hiddenFutureCount++;
        }
      }
    }
    const moreBtn = Array.from(bar.querySelectorAll("button"))
      .find((btn) => /\bMore\b|更多/i.test(btn.textContent || ""));
    for (const btn of bar.querySelectorAll("button[data-pm-has-future-pos]")) {
      if (btn !== moreBtn || hiddenFutureCount === 0) {
        delete btn.dataset.pmHasFuturePos;
        if (btn.dataset.pmOrigTitle !== undefined) {
          btn.title = btn.dataset.pmOrigTitle;
          delete btn.dataset.pmOrigTitle;
        }
      }
    }
    if (moreBtn && hiddenFutureCount > 0) {
      if (moreBtn.dataset.pmOrigTitle === undefined) {
        moreBtn.dataset.pmOrigTitle = moreBtn.title || "";
      }
      moreBtn.dataset.pmHasFuturePos = String(hiddenFutureCount);
      moreBtn.title = `More 中还有 ${hiddenFutureCount} 场未来已下单持仓`;
    }
  }

  function renderCoinDots() {
    const switcher = document.getElementById("pm-local-coin-switcher");
    if (!switcher) return;

    const nowMs = Date.now();
    const byCoin = new Map();
    for (const entry of positionsBySlug.values()) {
      if (entry.end * 1000 <= nowMs) continue;
      const coin = entry.coin.toUpperCase();
      let info = byCoin.get(coin);
      if (!info) {
        info = { count: 0, hasUp: false, hasDown: false };
        byCoin.set(coin, info);
      }
      info.count++;
      if (entry.up && entry.up.size > 0) info.hasUp = true;
      if (entry.down && entry.down.size > 0) info.hasDown = true;
    }

    for (const btn of switcher.querySelectorAll(".pm-local-coin-btn")) {
      const coin = btn.dataset?.coin;
      const info = coin ? byCoin.get(coin) : null;
      let dot = btn.querySelector(`.${COIN_DOT_CLASS}`);
      if (!info || info.count === 0) {
        dot?.remove();
        continue;
      }
      const side = info.hasUp && info.hasDown ? "both" : (info.hasUp ? "up" : "down");
      if (!dot) {
        dot = document.createElement("span");
        dot.className = COIN_DOT_CLASS;
        const firstChild = btn.firstChild;
        if (firstChild && btn.insertBefore) {
          btn.insertBefore(dot, firstChild);
        } else {
          btn.append(dot);
        }
      }
      if (dot.dataset.side !== side) dot.dataset.side = side;
      const dotTitle = `当前/未来场次有 ${info.count} 场持仓`;
      if (dot.title !== dotTitle) dot.title = dotTitle;
    }
  }

  function render() {
    const route = parseRoute();
    const wallet = getWalletAddress();
    if (!route || !wallet) {
      clearAll();
      return;
    }
    const bar = findVisibleBar();
    if (bar) renderPillBadges(bar, route);
    renderCoinDots();
  }

  function parsePositionsPayload(payload) {
    const rows = Array.isArray(payload?.data) ? payload.data : [];
    const next = new Map();
    for (const item of rows) {
      if (!item || typeof item !== "object") continue;
      if (String(item.status || "").toUpperCase() !== "OPEN") continue;
      if (item.redeemable === true) continue;
      const size = Number(item.current_size);
      if (!Number.isFinite(size) || size < 0.1) continue;
      const slug = String(item.event_slug || item.slug || "").toLowerCase();
      const match = slug.match(SLUG_RE);
      if (!match) continue;
      const outcome = String(item.outcome || "").toLowerCase();
      if (outcome !== "up" && outcome !== "down") continue;

      const coin = match[1].toLowerCase();
      const period = match[2].toLowerCase();
      const start = Number(match[3]);
      const duration = period === "5m" ? 300 : 900;
      const end = start + duration;

      const rawCost = Number(item.entry_cost_usdc);
      const rawVal = Number(item.current_value);
      const rawAvg = Number(item.avg_price);
      const cost = Number.isFinite(rawCost) && rawCost > 0
        ? rawCost
        : (Number.isFinite(rawVal) && rawVal > 0 ? rawVal : (Number.isFinite(rawAvg) ? size * rawAvg : 0));
      const value = Number.isFinite(rawVal) && rawVal >= 0 ? rawVal : cost;

      let entry = next.get(slug);
      if (!entry) {
        entry = { slug, coin, period, start, end, up: null, down: null };
        next.set(slug, entry);
      }
      if (!entry[outcome]) {
        entry[outcome] = { cost: 0, value: 0, size: 0 };
      }
      entry[outcome].cost += cost;
      entry[outcome].value += value;
      entry[outcome].size += size;
    }
    return next;
  }

  async function fetchPositions(force = false) {
    const wallet = getWalletAddress();
    if (!wallet) {
      positionsBySlug.clear();
      lastWallet = null;
      render();
      return;
    }
    if (wallet !== lastWallet) {
      lastWallet = wallet;
      positionsBySlug = new Map();
      loadCache(wallet);
      nextFetchAt = 0;
    }
    if (pending || (!force && (document.hidden || Date.now() < nextFetchAt))) return;

    pending = true;
    nextFetchAt = Date.now() + POLL_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const url = `https://data-api.polymarket.com/v2/positions?user=${encodeURIComponent(wallet)}&filter_type=TOKENS&filter_amount=0.1&limit=200`;
      const response = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (response.status === 429) {
        nextFetchAt = Date.now() + 20000;
        return;
      }
      if (!response.ok) return;
      const payload = await response.json();
      if (wallet !== lastWallet) return;
      positionsBySlug = parsePositionsPayload(payload);
      saveCache(wallet);
      render();
    } catch {
      nextFetchAt = Date.now() + 15000;
    } finally {
      clearTimeout(timer);
      pending = false;
    }
  }

  function scheduleFastRefresh() {
    for (const id of fastTimers) clearTimeout(id);
    fastTimers = [
      setTimeout(() => { void fetchPositions(true); }, 1500),
      setTimeout(() => { void fetchPositions(true); }, 4500),
    ];
  }

  function sync() {
    scheduled = false;
    render();
    const route = parseRoute();
    if (route && !document.hidden && Date.now() >= nextFetchAt) {
      void fetchPositions(false);
    }
  }

  function schedule(immediate = false) {
    if (immediate) {
      if (syncTimer !== null) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(sync);
      return;
    }
    if (scheduled || syncTimer !== null) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(sync);
    }, 300);
  }

  globalThis.pmLocalPositionBadges = {
    syncDom() { render(); },
    refreshNow() { void fetchPositions(true); },
  };

  function start() {
    try {
      if (typeof PerformanceObserver === "function") {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const user = extractUserFromUrl(entry?.name);
            if (user && user !== cachedWallet) {
              cachedWallet = user;
              schedule(true);
            }
          }
        }).observe({ type: "resource", buffered: true });
      }
    } catch { /* Optional PerformanceObserver fallback. */ }

    const initialWallet = getWalletAddress();
    if (initialWallet) {
      lastWallet = initialWallet;
      loadCache(initialWallet);
    }

    window.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("#trade-widget button")) {
        scheduleFastRefresh();
      }
    }, true);

    new MutationObserver((changes) => {
      const relevant = changes.some((change) => {
        if (change.addedNodes.length === 0 && change.removedNodes.length === 0) return false;
        const el = change.target instanceof Element ? change.target : change.target.parentElement;
        if (!el) return true;
        if (el.closest("#trade-widget, #pm-local-streak-stats, #pm-local-trend-toolbar, #pm-local-recent-circles, .pm-local-pos-badge, .pm-local-coin-pos-dot")) {
          return false;
        }
        return true;
      });
      if (relevant) schedule(false);
    }).observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener("popstate", () => schedule(true));
    window.addEventListener("resize", () => schedule(false));
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) schedule(true);
    });
    setInterval(() => schedule(false), 2000);
    schedule(true);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
