(() => {
  "use strict";

  const BAR_ID = "pm-local-coin-switcher";
  const CACHE_PREFIX = "pm-local-coin-switcher-2h-v1";
  const COINS = ["BTC", "ETH", "XRP", "DOGE", "BNB"];
  const LOW_LIQUIDITY_COINS = new Set(["DOGE", "BNB"]);
  const WINDOW_SECONDS = 7200; // 2 hours
  const MAX_SLUGS_PER_REQ = 50;
  const PARALLEL_BATCHES = 2;

  let active = null;
  let pending = false;
  let scheduled = false;
  let syncTimer = null;

  function parseRoute(pathname = window.location.pathname) {
    const match = pathname.match(/^(\/[a-z]{2}(?:-[a-z]{2})?)?\/event\/([a-z0-9]+)-updown-(5m|15m)-(\d+)\/?$/i);
    if (!match) return null;
    const period = match[3].toLowerCase();
    return {
      langPrefix: match[1] || "",
      symbol: match[2].toUpperCase(),
      period,
      duration: period === "5m" ? 300 : 900,
    };
  }

  function coinList() {
    return COINS;
  }

  function liveSlot(duration) {
    return Math.floor(Date.now() / (duration * 1000)) * duration;
  }

  function liveCoinUrl(route, coin) {
    const slot = liveSlot(route.duration);
    return `${route.langPrefix}/event/${coin.toLowerCase()}-updown-${route.period}-${slot}`;
  }

  function cacheKey(period) {
    return `${CACHE_PREFIX}:${period}`;
  }

  function loadCache(state) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(cacheKey(state.period)) || "null");
      if (!saved || !Number.isFinite(saved.at) || saved.at > Date.now() ||
          Date.now() - saved.at > WINDOW_SECONDS * 1000 || !saved.outcomes || typeof saved.outcomes !== "object") {
        return;
      }
      const minStart = state.slot - WINDOW_SECONDS;
      for (const coin of state.coins) {
        const key = coin.toLowerCase();
        const entries = saved.outcomes[key];
        if (!Array.isArray(entries)) continue;
        const map = state.outcomes.get(coin);
        for (const pair of entries) {
          const start = pair?.[0];
          const dir = pair?.[1];
          if (Number.isInteger(start) && start >= minStart && start < state.slot &&
              start % state.duration === 0 && (dir === "up" || dir === "down")) {
            map.set(start, dir);
          }
        }
      }
    } catch { /* Optional cache. */ }
  }

  function saveCache(state) {
    try {
      const outcomes = {};
      const minStart = state.slot - WINDOW_SECONDS;
      for (const [coin, map] of state.outcomes) {
        const rows = [];
        for (const [start, dir] of map) {
          if (start >= minStart && start < state.slot && (dir === "up" || dir === "down")) {
            rows.push([start, dir]);
          }
        }
        outcomes[coin.toLowerCase()] = rows;
      }
      sessionStorage.setItem(cacheKey(state.period), JSON.stringify({ at: Date.now(), outcomes }));
    } catch { /* Optional cache. */ }
  }

  function summarize2h(coinMap, slot, duration) {
    const summary = { up: 0, down: 0, alt: 0, known: 0, missing: 0 };
    let lastDir = null;
    let run = 0;
    let altRun = 0;
    for (let start = slot - WINDOW_SECONDS; start < slot; start += duration) {
      const dir = coinMap?.get(start);
      if (dir !== "up" && dir !== "down") {
        summary.missing++;
        lastDir = null;
        run = 0;
        altRun = 0;
        continue;
      }
      summary.known++;
      run = lastDir === dir ? run + 1 : 1;
      altRun = lastDir && lastDir !== dir ? altRun + 1 : 1;
      lastDir = dir;
      summary[dir] = Math.max(summary[dir], run);
      if (altRun >= 2) {
        summary.alt = Math.max(summary.alt, altRun);
      }
    }
    return summary;
  }

  function mountBar(bar) {
    const viewport = document.getElementById("__pm_viewport");
    if (viewport && viewport.parentElement) {
      if (bar.nextElementSibling !== viewport) {
        viewport.before(bar);
      }
      return true;
    }
    const header = document.querySelector("header");
    if (header && header.parentElement) {
      if (header.nextElementSibling !== bar) {
        header.after(bar);
      }
      return true;
    }
    return false;
  }

  function render(state) {
    const existing = document.getElementById(BAR_ID);
    if (!state) {
      existing?.remove();
      return;
    }
    let bar = existing;
    if (!bar) {
      bar = document.createElement("nav");
      bar.id = BAR_ID;
      bar.setAttribute("aria-label", "币种快捷切换");
    }
    if (!mountBar(bar)) return;

    const currentCoins = state.coins;
    const existingBtns = new Map();
    for (const child of Array.from(bar.children)) {
      if (child.dataset?.coin) existingBtns.set(child.dataset.coin, child);
    }

    const wanted = new Set(currentCoins);
    for (const [coin, btn] of existingBtns) {
      if (!wanted.has(coin)) btn.remove();
    }

    const expectedTotal = WINDOW_SECONDS / state.duration;
    const periodLabel = state.period === "15m" ? "15分钟" : "5分钟";

    for (const coin of currentCoins) {
      let btn = existingBtns.get(coin);
      if (!btn) {
        btn = document.createElement("a");
        btn.className = "pm-local-coin-btn";
        btn.dataset.coin = coin;

        const nameEl = document.createElement("span");
        nameEl.className = "pm-local-coin-name";
        nameEl.textContent = coin;

        const streakEl = document.createElement("span");
        streakEl.className = "pm-local-coin-streak";
        const upEl = document.createElement("span");
        upEl.className = "pm-local-up";
        const downEl = document.createElement("span");
        downEl.className = "pm-local-down";
        const altEl = document.createElement("span");
        altEl.className = "pm-local-alt";
        streakEl.append(upEl, downEl, altEl);

        btn.append(nameEl, streakEl);

        const refreshHref = () => {
          const r = parseRoute() || state.route;
          if (r) btn.href = liveCoinUrl(r, coin);
        };
        btn.addEventListener("mousedown", refreshHref);
        btn.addEventListener("click", refreshHref);
        bar.append(btn);
      }

      const targetHref = liveCoinUrl(state.route, coin);
      if (btn.getAttribute("href") !== targetHref) btn.href = targetHref;

      const isActive = coin === state.route.symbol;
      if (isActive) {
        btn.dataset.active = "true";
        btn.setAttribute("aria-current", "page");
      } else {
        delete btn.dataset.active;
        btn.removeAttribute("aria-current");
      }

      const summary = summarize2h(state.outcomes.get(coin), state.slot, state.duration);
      const streakEl = btn.querySelector(".pm-local-coin-streak");
      const upEl = streakEl?.querySelector(".pm-local-up");
      const downEl = streakEl?.querySelector(".pm-local-down");
      let altEl = streakEl?.querySelector(".pm-local-alt");
      if (streakEl && !altEl) {
        altEl = document.createElement("span");
        altEl.className = "pm-local-alt";
        streakEl.append(altEl);
      }
      const prefix = summary.known > 0 && summary.missing > 0 ? "≥" : "";
      const upText = summary.known > 0 ? `↑${prefix}${summary.up}` : "↑—";
      const downText = summary.known > 0 ? `↓${prefix}${summary.down}` : "↓—";
      const altText = summary.known > 0 ? `⇅${prefix}${summary.alt}` : "⇅—";
      if (upEl && upEl.textContent !== upText) upEl.textContent = upText;
      if (downEl && downEl.textContent !== downText) downEl.textContent = downText;
      if (altEl && altEl.textContent !== altText) altEl.textContent = altText;

      const isLowLiq = LOW_LIQUIDITY_COINS.has(coin);
      let warnEl = btn.querySelector(".pm-local-coin-warn");
      if (isLowLiq) {
        btn.dataset.lowLiquidity = "true";
        if (!warnEl) {
          warnEl = document.createElement("span");
          warnEl.className = "pm-local-coin-warn";
          warnEl.textContent = "不推";
          btn.append(warnEl);
        }
      } else {
        delete btn.dataset.lowLiquidity;
        warnEl?.remove();
      }

      const baseTitle = summary.known > 0
        ? `${coin}（${periodLabel}）最近2小时（已结束${expectedTotal}期，已知${summary.known}期，缺${summary.missing}期）：最长连续 UP ${prefix}${summary.up} 期 / DOWN ${prefix}${summary.down} 期 / 连续震荡 ${prefix}${summary.alt} 期（点击切换实时盘）`
        : `${coin}（${periodLabel}）最近2小时连续涨跌读取中…（点击切换实时盘）`;
      const title = isLowLiq
        ? `${baseTitle}\n⚠ 流动性较薄（不推荐）：盘口浅、点差较大，易滑点或 FAK 成交失败。`
        : baseTitle;
      if (btn.title !== title) btn.title = title;
    }
    globalThis.pmLocalPositionBadges?.syncDom?.();
    globalThis.pmLocalMultiTrade?.syncHistory?.();
  }

  async function fetchPastResults(slugs) {
    const url = new URL("/api/past-results", window.location.origin);
    url.search = new URLSearchParams({ includeOutcomesBySlug: "true", outcomesOnly: "true" }).toString();
    for (const slug of slugs) url.searchParams.append("pastEventSlugs", slug);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (response.status === 429) {
        const err = new Error("HTTP 429");
        err.status = 429;
        throw err;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function refreshHistory(state) {
    const items = [];
    for (let start = state.slot - state.duration; start >= state.slot - WINDOW_SECONDS; start -= state.duration) {
      for (const coin of state.coins) {
        const map = state.outcomes.get(coin);
        if (!map.has(start)) {
          items.push({ coin, start, slug: `${coin.toLowerCase()}-updown-${state.period}-${start}` });
        }
      }
    }

    if (items.length === 0) {
      state.nextFetchAt = (state.slot + state.duration) * 1000 + 5000;
      return;
    }

    const batches = [];
    for (let i = 0; i < items.length; i += MAX_SLUGS_PER_REQ) {
      batches.push(items.slice(i, i + MAX_SLUGS_PER_REQ));
    }

    let failures = 0;
    let saw429 = false;
    for (let i = 0; i < batches.length && active === state; i += PARALLEL_BATCHES) {
      const slice = batches.slice(i, i + PARALLEL_BATCHES);
      await Promise.all(slice.map(async (batch) => {
        try {
          const data = await fetchPastResults(batch.map((x) => x.slug));
          const outcomes = data?.data?.outcomesBySlug;
          if (data?.status !== "success" || !outcomes || typeof outcomes !== "object" || Array.isArray(outcomes)) {
            throw new Error("Invalid past-results payload");
          }
          if (active !== state) return;
          let changed = false;
          for (const item of batch) {
            const dir = outcomes[item.slug];
            if (dir === "up" || dir === "down") {
              const map = state.outcomes.get(item.coin);
              if (map.get(item.start) !== dir) {
                map.set(item.start, dir);
                changed = true;
              }
            }
          }
          if (changed) render(state);
        } catch (err) {
          failures++;
          if (err?.status === 429) saw429 = true;
        }
      }));
      if (saw429) break;
    }

    if (active !== state) return;
    saveCache(state);

    const prevSlot = state.slot - state.duration;
    const allHavePrev = state.coins.every((coin) => state.outcomes.get(coin)?.has(prevSlot));
    if (saw429) {
      state.nextFetchAt = Date.now() + 30000;
    } else if (failures === 0 && allHavePrev) {
      state.nextFetchAt = (state.slot + state.duration) * 1000 + 5000;
    } else {
      state.nextFetchAt = Date.now() + 15000;
    }
  }

  async function sync() {
    scheduled = false;
    const route = parseRoute();
    if (!route) {
      active = null;
      render(null);
      return;
    }

    const slot = liveSlot(route.duration);
    const coins = coinList(route);
    const stateKey = `${route.period}:${slot}`;

    if (!active || active.key !== stateKey) {
      const outcomes = new Map();
      for (const coin of coins) outcomes.set(coin, new Map());
      active = {
        key: stateKey,
        period: route.period,
        duration: route.duration,
        slot,
        coins,
        route,
        outcomes,
        nextFetchAt: 0,
      };
      loadCache(active);
    } else {
      active.route = route;
      for (const coin of coins) {
        if (!active.outcomes.has(coin)) {
          active.outcomes.set(coin, new Map());
          active.coins = coins;
          active.nextFetchAt = 0;
        }
      }
    }

    const currentState = active;
    render(currentState);

    if (pending || document.hidden || Date.now() < currentState.nextFetchAt) return;
    pending = true;
    currentState.nextFetchAt = Date.now() + 15000;
    try {
      await refreshHistory(currentState);
    } finally {
      pending = false;
      if (active === currentState) {
        render(currentState);
      } else {
        schedule(true);
      }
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

  function start() {
    new MutationObserver((changes) => {
      const relevant = changes.some((change) => {
        if (change.addedNodes.length === 0 && change.removedNodes.length === 0) return false;
        const el = change.target instanceof Element ? change.target : change.target.parentElement;
        if (!el) return true;
        if (el.closest("#trade-widget, #pm-local-streak-stats, #pm-local-trend-toolbar, #pm-local-coin-switcher, #pm-local-recent-circles, #pm-local-past-menu, #pm-local-current-streak, #pm-local-future-pos-strip, #pm-local-multi-trade, #pm-local-toast-stack, .pm-local-pos-badge, .pm-local-menu-pos-badge, .pm-local-coin-pos-dot")) return false;
        return true;
      });
      if (relevant) schedule(false);
    }).observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener("popstate", () => schedule(true));
    document.addEventListener("visibilitychange", () => schedule(true));
    setInterval(() => schedule(false), 2000);
    schedule(true);
  }

  globalThis.pmLocalCoinSwitcher = {
    getRecentOutcomes(coin, beforeSlot, duration, count = 4) {
      if (!active || active.duration !== duration) return [];
      const map = active.outcomes.get(String(coin || "").toUpperCase());
      if (!map) return [];
      const entries = [];
      for (const [start, dir] of map.entries()) {
        if (Number.isInteger(start) && start < beforeSlot && (dir === "up" || dir === "down")) {
          entries.push({ start, dir });
        }
      }
      entries.sort((a, b) => a.start - b.start);
      return count > 0 ? entries.slice(-count) : entries;
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
