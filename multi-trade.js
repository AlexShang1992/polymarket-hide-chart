(() => {
  "use strict";

  if (window.top !== window) return;

  const STORAGE_KEY = "pmLocalMultiTrade";
  const CONTAINER_ID = "pm-local-multi-trade";
  const TOAST_STACK_ID = "pm-local-toast-stack";
  const WIDE_CLASS = "pm-local-multi-trade-wide";
  const SIDEBAR_CLASS = "pm-local-multi-trade-sidebar";
  const ALL_COINS = ["BTC", "ETH", "XRP", "DOGE"];
  const EMBED_HASH = "#pm-local-widget-embed";
  const DEFAULT_HEIGHT = 310;
  const MIN_HEIGHT = 270;
  const MAX_HEIGHT = 640;
  const IFRAME_STAGGER_MS = 380;
  const REATTACH_BASE_DELAY_MS = 160;
  const MAX_AUTO_RETRIES = 3;
  const RETRY_BACKOFF_MS = [700, 1800, 3600];
  const LOAD_TIMEOUT_MS = 15000;
  const HYDRATE_TIMEOUT_MS = 10000;

  let enabled = false;
  let mainPageReady = document.readyState === "complete";
  let currentRoute = null;
  let lastSyncedKey = "";
  let containerEl = null;
  let cards = new Map(); // coin -> { card, coinLink, wrap, iframe, loadingEl, loadingTextEl, retryBtn, ro, lastWidth, lastHeight, reportedSlot, expectedSlot, navTimer, loadTimer, retryTimer, watchdogTimer, loadSeq, retryCount, frameReady, loadFailed, lastAutoSyncAt }
  let activeToasts = new Map(); // key (coin:toastId) -> { el, titleEl, bodyEl, iconEl, timer, remainingMs, startedAt, hovering }
  let syncTimer = null;
  let unmountGraceTimer = null;
  let pendingMount = false;
  let mainTwRo = null;
  let observedMainTw = null;

  function parseRoute(pathname = window.location.pathname) {
    const match = pathname.match(/^(\/[a-z]{2}(?:-[a-z]{2})?)?\/event\/([a-z0-9]+)-updown-(5m|15m)-(\d+)\/?$/i);
    if (!match) return null;
    const period = match[3].toLowerCase();
    return {
      langPrefix: match[1] || "",
      symbol: match[2].toUpperCase(),
      period,
      slot: Number(match[4]),
      duration: period === "5m" ? 300 : 900,
    };
  }

  function buildEmbedUrl(route, coin) {
    const lower = coin.toLowerCase();
    return `${window.location.origin}${route.langPrefix}/event/${lower}-updown-${route.period}-${route.slot}${EMBED_HASH}`;
  }

  function buildMainUrl(route, coin, slotOverride = null) {
    const lower = coin.toLowerCase();
    const slot = Number.isInteger(slotOverride) ? slotOverride : route.slot;
    return `${route.langPrefix}/event/${lower}-updown-${route.period}-${slot}`;
  }

  const BJ_HM_FMT = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  function formatRangeTooltip(startSec, durationSec, dir) {
    try {
      const a = BJ_HM_FMT.format(new Date(startSec * 1000));
      const b = BJ_HM_FMT.format(new Date((startSec + durationSec) * 1000));
      return `北京时间 ${a}-${b} ${dir === "up" ? "UP" : "DOWN"}（点击查看该期）`;
    } catch {
      return dir === "up" ? "UP" : "DOWN";
    }
  }

  function makeTriangleSvg(dir) {
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 10 10");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", dir === "up" ? "M5 2L9 8H1Z" : "M5 8L9 2H1Z");
    svg.append(path);
    return svg;
  }

  function formatStartOnly(startSec) {
    try {
      return BJ_HM_FMT.format(new Date(startSec * 1000));
    } catch {
      return "";
    }
  }

  function formatRangeOnly(startSec, durationSec) {
    try {
      const a = BJ_HM_FMT.format(new Date(startSec * 1000));
      const b = BJ_HM_FMT.format(new Date((startSec + durationSec) * 1000));
      return `${a}-${b}`;
    } catch {
      return "";
    }
  }

  function computeCardStreak(outcomeMap, slot, duration) {
    let latestStart = slot - duration;
    let pendingLatest = false;
    let latestDir = outcomeMap.get(latestStart);
    if (latestDir !== "up" && latestDir !== "down") {
      pendingLatest = true;
      latestStart -= duration;
      latestDir = outcomeMap.get(latestStart);
    }
    if (latestDir !== "up" && latestDir !== "down") {
      return { dir: null, run: 0, streakMode: "", streakStarts: new Set(), pendingLatest, latestStart: null };
    }
    let run = 0;
    for (let s = latestStart; s >= slot - 7200; s -= duration) {
      if (outcomeMap.get(s) !== latestDir) break;
      run++;
    }
    const streakStarts = new Set();
    let streakMode = "";
    if (run >= 3) {
      streakMode = latestDir;
      for (let i = 0; i < run; i++) streakStarts.add(latestStart - i * duration);
    }
    return { dir: latestDir, run, streakMode, streakStarts, pendingLatest, latestStart };
  }

  function makeTrendIconSvg() {
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 14 14");
    svg.setAttribute("aria-hidden", "true");
    const line = document.createElementNS(svgNS, "path");
    line.setAttribute("d", "M2 10.5L5.2 7.2L7.8 9.2L12 4");
    line.setAttribute("fill", "none");
    line.setAttribute("stroke", "currentColor");
    line.setAttribute("stroke-width", "1.5");
    line.setAttribute("stroke-linecap", "round");
    line.setAttribute("stroke-linejoin", "round");
    const arrow = document.createElementNS(svgNS, "path");
    arrow.setAttribute("d", "M9.3 4H12V6.7");
    arrow.setAttribute("fill", "none");
    arrow.setAttribute("stroke", "currentColor");
    arrow.setAttribute("stroke-width", "1.5");
    arrow.setAttribute("stroke-linecap", "round");
    arrow.setAttribute("stroke-linejoin", "round");
    svg.append(line, arrow);
    return svg;
  }

  function openCoinTrend(coin) {
    const safe = /^[A-Z0-9]{2,12}$/.test(String(coin || "").toUpperCase())
      ? String(coin).toUpperCase()
      : "BTC";
    const destination = `https://www.binance.com/zh-CN/trade/${safe}_USDT?type=spot#pm-local-chart-fullscreen`;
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
    chrome.runtime.sendMessage({ type: "pm-open-trend-window", symbol: safe, screen: screenInfo }, (reply) => {
      if (chrome.runtime.lastError || !reply?.ok) fallbackOpen();
    });
  }

  function makeChevronSvg() {
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 12 12");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", "M2.5 4.5L6 8L9.5 4.5");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.6");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
    return svg;
  }

  function closeAllPastMenus(exceptCoin = null) {
    for (const [coin, entry] of cards.entries()) {
      if (coin === exceptCoin) continue;
      if (entry.pastOpen) {
        entry.pastOpen = false;
        entry.pastBtn.setAttribute("aria-expanded", "false");
        entry.pastMenuEl.style.display = "none";
      }
    }
  }

  function renderPastMenu(entry, route, olderItems, oldestExposedStart, streakInfo) {
    entry.pastMenuEl.textContent = "";
    if (Number.isFinite(oldestExposedStart)) {
      const head = document.createElement("div");
      head.className = "pm-local-mt-past-head";
      head.textContent = `早于 ${formatStartOnly(oldestExposedStart)}（不重叠）`;
      entry.pastMenuEl.append(head);
    }
    if (!olderItems || olderItems.length === 0) {
      const empty = document.createElement("div");
      empty.className = "pm-local-mt-past-empty";
      empty.textContent = "暂无更早历史记录";
      entry.pastMenuEl.append(empty);
      return;
    }
    // Show newest-first among the older rounds (strictly non-overlapping with the 4 exposed circles).
    for (let i = olderItems.length - 1; i >= 0; i--) {
      const item = olderItems[i];
      const row = document.createElement("a");
      row.className = "pm-local-mt-past-item";
      row.href = buildMainUrl(route, entry.coin, item.start);

      const badge = document.createElement("span");
      badge.className = "pm-local-mt-circle";
      badge.dataset.direction = item.dir || "pending";
      if (item.dir) {
        badge.append(makeTriangleSvg(item.dir));
      } else {
        badge.textContent = "·";
      }

      const bjLabel = document.createElement("span");
      bjLabel.className = "pm-local-mt-past-et";
      bjLabel.textContent = formatStartOnly(item.start);

      row.append(badge, bjLabel);
      entry.pastMenuEl.append(row);
    }
  }

  function renderCardHistory(entry, route) {
    if (!entry || !route) return;

    // 1. Fetch all confirmed outcomes strictly before current slot from coin-switcher.js cache (zero extra API calls).
    // Exposed circles = exact 4 continuous slots before route.slot; "过去" dropdown = strictly older slots (zero overlap!).
    const allPast = globalThis.pmLocalCoinSwitcher?.getRecentOutcomes?.(entry.coin, route.slot, route.duration, 0) || [];
    const outcomeMap = new Map(allPast.map((x) => [x.start, x.dir]));
    const streakInfo = computeCardStreak(outcomeMap, route.slot, route.duration);

    const oldestExposedStart = route.slot - 4 * route.duration;
    const recent = [];
    for (let i = 4; i >= 1; i--) {
      const start = route.slot - i * route.duration;
      recent.push({ start, dir: outcomeMap.get(start) || null });
    }
    const older = allPast.filter((x) => x.start < oldestExposedStart);

    const key = recent.map((x) => `${x.start}:${x.dir || ""}`).join(",") + "|" +
      older.map((x) => `${x.start}:${x.dir}`).join(",") + "|" +
      `${streakInfo.streakMode}:${streakInfo.run}:${streakInfo.pendingLatest}`;
    if (key !== entry.lastCirclesKey) {
      entry.lastCirclesKey = key;
      entry.olderItems = older;
      entry.oldestExposedStart = oldestExposedStart;
      entry.streakInfo = streakInfo;
      entry.circlesEl.textContent = "";
      if (allPast.length > 0) {
        entry.circlesEl.style.display = "";
        entry.pastSepEl.style.display = "";
        for (const item of recent) {
          const a = document.createElement("a");
          a.className = "pm-local-mt-circle";
          a.dataset.direction = item.dir || "pending";
          if (streakInfo.streakMode && streakInfo.streakStarts.has(item.start)) {
            a.dataset.inStreak = streakInfo.streakMode;
          }
          a.href = buildMainUrl(route, entry.coin, item.start);
          a.title = item.dir
            ? formatRangeTooltip(item.start, route.duration, item.dir)
            : `北京时间 ${formatRangeOnly(item.start, route.duration)} 结算中…`;
          if (item.dir) {
            a.append(makeTriangleSvg(item.dir));
          } else {
            a.textContent = "·";
          }
          entry.circlesEl.append(a);
        }
      } else {
        entry.circlesEl.style.display = "none";
        entry.pastSepEl.style.display = "none";
      }

      if (entry.streakEl) {
        if (streakInfo.run >= 3 && streakInfo.dir) {
          const arrow = streakInfo.dir === "up" ? "↑" : "↓";
          entry.streakEl.style.display = "";
          entry.streakEl.dataset.mode = streakInfo.dir;
          if (streakInfo.pendingLatest) entry.streakEl.dataset.provisional = "true";
          else delete entry.streakEl.dataset.provisional;
          entry.streakEl.textContent = `${streakInfo.pendingLatest ? "前" : ""}连${arrow}${streakInfo.run}`;
          const firstStart = streakInfo.latestStart - (streakInfo.run - 1) * route.duration;
          entry.streakEl.title = `${entry.coin} 当前连续 ${streakInfo.dir.toUpperCase()} ${streakInfo.run} 期（${formatStartOnly(firstStart)} 起）${streakInfo.pendingLatest ? "，最新一期结算中" : ""}`;
        } else {
          entry.streakEl.style.display = "none";
        }
      }

      if (entry.pastOpen) {
        renderPastMenu(entry, route, older, oldestExposedStart, streakInfo);
      }
    }

    // 2. Update current round pill using Beijing start time only (e.g. 14:10).
    const now = Date.now();
    const isLive = now >= route.slot * 1000 && now < (route.slot + route.duration) * 1000;
    const label = formatStartOnly(route.slot);
    if (entry.slotTextEl.textContent !== label) {
      entry.slotTextEl.textContent = label;
    }
    entry.slotEl.dataset.live = isLive ? "true" : "false";
    entry.slotEl.title = `北京时间 ${formatRangeOnly(route.slot, route.duration)}（点击切换到 ${entry.coin} 当前局主页面）`;
    const slotHref = buildMainUrl(route, entry.coin, route.slot);
    if (entry.slotEl.getAttribute("href") !== slotHref) {
      entry.slotEl.href = slotHref;
    }
  }

  function syncAllCardHistory() {
    const route = parseRoute() || currentRoute;
    if (!enabled || !route) return;
    for (const entry of cards.values()) {
      renderCardHistory(entry, route);
    }
  }

  function findAnchorBar() {
    const chart = Array.from(document.querySelectorAll("#price-chart-container"))
      .find((el) => el.getClientRects().length > 0);
    const bar = chart?.parentElement?.parentElement;
    return bar?.matches("div.relative.flex.flex-col") ? bar : null;
  }

  function findRightColumnHost() {
    const tw = Array.from(document.querySelectorAll("#trade-widget"))
      .find((el) => el.getClientRects().length > 0);
    if (!tw) return null;
    let el = tw.parentElement;
    while (el && el !== document.body) {
      const cls = typeof el.className === "string" ? el.className : "";
      if (cls.includes("flex-col") && cls.includes("w-[372px]")) {
        return { mode: "sidebar", host: el, tw };
      }
      el = el.parentElement;
    }
    return tw.parentElement ? { mode: "sidebar", host: tw.parentElement, tw } : null;
  }

  function findMountTarget(route) {
    const wantedCount = targetCoinsForRoute(route).length;
    if (wantedCount === 1) {
      const rightCol = findRightColumnHost();
      if (rightCol) return rightCol;
    }
    const bar = findAnchorBar();
    if (bar && bar.parentElement) return { mode: "inline", bar };
    return null;
  }

  function postWidthToCard(entry, force = false) {
    if (!entry?.wrap || !entry?.iframe?.contentWindow) return;
    const rect = entry.wrap.getBoundingClientRect();
    const width = Math.round(rect.width);
    if (width < 200) return;
    if (!force && width === entry.lastWidth) return;
    entry.lastWidth = width;
    try {
      entry.iframe.contentWindow.postMessage(
        { type: "pm-local-embed-width", width },
        window.location.origin,
      );
    } catch { /* Frame may still be loading. */ }
  }

  function targetCoinsForRoute(route) {
    if (!route) return [];
    return ALL_COINS.filter((coin) => coin !== route.symbol);
  }

  function clearCardTimers(entry) {
    if (!entry) return;
    if (entry.loadTimer) {
      clearTimeout(entry.loadTimer);
      entry.loadTimer = null;
    }
    if (entry.navTimer) {
      clearTimeout(entry.navTimer);
      entry.navTimer = null;
    }
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    if (entry.watchdogTimer) {
      clearTimeout(entry.watchdogTimer);
      entry.watchdogTimer = null;
    }
  }

  function setCardOverlay(entry, state, text) {
    if (!entry?.loadingEl) return;
    if (state === "hidden") {
      entry.loadingEl.style.display = "none";
      delete entry.loadingEl.dataset.state;
      if (entry.retryBtn) entry.retryBtn.style.display = "none";
      return;
    }
    entry.loadingEl.style.display = "";
    entry.loadingEl.dataset.state = state;
    if (entry.loadingTextEl) entry.loadingTextEl.textContent = text;
    if (entry.retryBtn) {
      entry.retryBtn.style.display = state === "error" ? "" : "none";
    }
  }

  function getSameOriginIframeDoc(iframe) {
    if (!iframe) return null;
    try {
      const doc = iframe.contentDocument;
      if (!doc || !doc.location) return null;
      if (doc.location.origin !== window.location.origin) return null;
      return doc;
    } catch {
      return null;
    }
  }

  function isPolymarketAppDoc(doc) {
    if (!doc) return false;
    try {
      return Boolean(
        doc.getElementById("__pm_html") ||
        doc.getElementById("trade-widget") ||
        doc.querySelector('script[src*="/_next/static/"]'),
      );
    } catch {
      return false;
    }
  }

  function isWidgetRenderedInDoc(doc) {
    if (!doc) return false;
    try {
      const tw = doc.getElementById("trade-widget");
      if (!tw) return false;
      return tw.getBoundingClientRect().height > 100;
    } catch {
      return false;
    }
  }

  function handleCardLoadFailure(entry, seq, reason) {
    if (!enabled || !entry || cards.get(entry.coin) !== entry || entry.loadSeq !== seq || entry.frameReady) {
      return;
    }
    if (entry.watchdogTimer) {
      clearTimeout(entry.watchdogTimer);
      entry.watchdogTimer = null;
    }
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }

    if (entry.retryCount < MAX_AUTO_RETRIES) {
      entry.retryCount += 1;
      const baseDelay = RETRY_BACKOFF_MS[Math.min(entry.retryCount - 1, RETRY_BACKOFF_MS.length - 1)];
      const coinIdx = Math.max(0, ALL_COINS.indexOf(entry.coin));
      const delay = baseDelay + coinIdx * 280;
      const label = reason === "timeout"
        ? `${entry.coin} 响应较慢，重试中 (${entry.retryCount}/${MAX_AUTO_RETRIES})...`
        : `${entry.coin} 网络波动，自动重试 (${entry.retryCount}/${MAX_AUTO_RETRIES})...`;
      setCardOverlay(entry, "loading", label);
      entry.retryTimer = setTimeout(() => {
        entry.retryTimer = null;
        if (!enabled || cards.get(entry.coin) !== entry || entry.loadSeq !== seq || entry.frameReady) return;
        const latest = parseRoute() || currentRoute;
        if (latest) {
          beginCardHardLoad(entry, latest, { delayMs: 0, isRetry: true });
        }
      }, delay);
      return;
    }

    entry.loadFailed = true;
    const failMsg = reason === "timeout" ? `${entry.coin} 加载超时` : `${entry.coin} 加载失败`;
    setCardOverlay(entry, "error", failMsg);
  }

  function beginCardHardLoad(entry, route, options = {}) {
    if (!entry || !route) return;
    const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : 0;
    const isRetry = options.isRetry === true;

    clearCardTimers(entry);
    const seq = ++entry.loadSeq;
    entry.expectedSlot = route.slot;
    entry.reportedSlot = 0;
    entry.frameReady = false;
    entry.loadFailed = false;
    entry.lastWidth = 0;
    if (!isRetry) entry.retryCount = 0;

    setCardOverlay(
      entry,
      "loading",
      isRetry
        ? `${entry.coin} 正在重试 (${entry.retryCount}/${MAX_AUTO_RETRIES})...`
        : `${entry.coin} 加载中...`,
    );

    const launch = () => {
      entry.loadTimer = null;
      if (!enabled || cards.get(entry.coin) !== entry || entry.loadSeq !== seq) return;
      const latest = parseRoute() || currentRoute || route;
      entry.expectedSlot = latest.slot;
      const targetUrl = buildEmbedUrl(latest, entry.coin);

      const assignTarget = () => {
        if (!enabled || cards.get(entry.coin) !== entry || entry.loadSeq !== seq || !entry.iframe) return;
        entry.iframe.src = targetUrl;
        entry.watchdogTimer = setTimeout(() => {
          entry.watchdogTimer = null;
          if (!enabled || cards.get(entry.coin) !== entry || entry.loadSeq !== seq || entry.frameReady) return;
          const doc = getSameOriginIframeDoc(entry.iframe);
          if (doc && isWidgetRenderedInDoc(doc)) {
            entry.frameReady = true;
            entry.loadFailed = false;
            setCardOverlay(entry, "hidden", "");
            postWidthToCard(entry, true);
            return;
          }
          handleCardLoadFailure(entry, seq, doc ? "timeout" : "network");
        }, LOAD_TIMEOUT_MS);
      };

      // Re-assigning the exact same URL containing a #hash can be a no-op in Chrome after an error page;
      // bounce through about:blank first so Chrome always performs a fresh navigation.
      if (entry.iframe && entry.iframe.src === targetUrl) {
        entry.iframe.src = "about:blank";
        entry.loadTimer = setTimeout(() => {
          entry.loadTimer = null;
          assignTarget();
        }, 40);
      } else {
        assignTarget();
      }
    };

    if (delayMs > 0) {
      entry.loadTimer = setTimeout(launch, delayMs);
    } else {
      launch();
    }
  }

  function destroyCard(coin) {
    const entry = cards.get(coin);
    if (!entry) return;
    entry.loadSeq += 1;
    clearCardTimers(entry);
    try { entry.ro?.disconnect(); } catch { /* Ignore. */ }
    try {
      if (entry.iframe) {
        entry.iframe.src = "about:blank";
        entry.iframe.remove();
      }
    } catch { /* Ignore. */ }
    try { entry.card?.remove(); } catch { /* Ignore. */ }
    cards.delete(coin);
  }

  function clearUnmountGrace() {
    if (unmountGraceTimer !== null) {
      clearTimeout(unmountGraceTimer);
      unmountGraceTimer = null;
    }
  }

  function clearLayoutMode() {
    document.documentElement?.classList?.remove(SIDEBAR_CLASS, WIDE_CLASS);
    if (mainTwRo) {
      try { mainTwRo.disconnect(); } catch { /* Ignore. */ }
      mainTwRo = null;
    }
    observedMainTw = null;
  }

  function updateWideLayout(bar) {
    if (!containerEl || !containerEl.isConnected || !bar) {
      clearLayoutMode();
      return;
    }
    document.documentElement?.classList?.remove(SIDEBAR_CLASS);
    const tw = Array.from(document.querySelectorAll("#trade-widget"))
      .find((el) => el.getClientRects().length > 0) || null;
    const twRect = tw ? tw.getBoundingClientRect() : null;
    const barRect = bar.getBoundingClientRect();

    // If #trade-widget is transiently unmounted during an SPA route swap on desktop, keep current wide-3 width without flashing narrow.
    if (!twRect && containerEl.dataset.layout === "wide-3" && window.innerWidth >= 980) {
      return;
    }

    // Desktop 2-column layout: #trade-widget sits to the right of bar.
    if (twRect && twRect.left > barRect.right - 20) {
      const spanWidth = Math.round(twRect.right - barRect.left);
      if (spanWidth >= 920) {
        document.documentElement?.classList?.add(WIDE_CLASS);
        containerEl.dataset.layout = "wide-3";
        containerEl.style.width = `${spanWidth}px`;

        const naturalGap = 16;
        const neededTop = Math.max(naturalGap, Math.ceil(twRect.bottom - barRect.bottom + 14));
        containerEl.style.marginTop = `${neededTop}px`;

        if (tw !== observedMainTw && typeof ResizeObserver === "function") {
          if (mainTwRo) {
            try { mainTwRo.disconnect(); } catch { /* Ignore. */ }
          }
          observedMainTw = tw;
          mainTwRo = new ResizeObserver(() => {
            const latestBar = findAnchorBar();
            if (latestBar && containerEl?.dataset?.layout !== "sidebar") updateWideLayout(latestBar);
          });
          mainTwRo.observe(tw);
        }

        for (const entry of cards.values()) {
          postWidthToCard(entry, false);
        }
        return;
      }
    }

    // Narrow / single-column fallback: stay inside left column width (2 cols or 1 col).
    clearLayoutMode();
    delete containerEl.dataset.layout;
    containerEl.style.width = "";
    containerEl.style.marginTop = "";
    for (const entry of cards.values()) {
      postWidthToCard(entry, false);
    }
  }

  function applyLayoutMode(target) {
    if (!containerEl || !containerEl.isConnected || !target) {
      clearLayoutMode();
      return;
    }
    if (target.mode === "sidebar") {
      clearLayoutMode();
      document.documentElement?.classList?.add(SIDEBAR_CLASS);
      containerEl.dataset.layout = "sidebar";
      containerEl.style.width = "";
      containerEl.style.marginTop = "";
      for (const entry of cards.values()) {
        postWidthToCard(entry, false);
      }
      return;
    }
    updateWideLayout(target.bar);
  }

  function unmount() {
    clearUnmountGrace();
    clearLayoutMode();
    for (const coin of Array.from(cards.keys())) {
      destroyCard(coin);
    }
    if (containerEl) {
      containerEl.remove();
      containerEl = null;
    }
    const stray = document.getElementById(CONTAINER_ID);
    if (stray) stray.remove();
    lastSyncedKey = "";
  }

  function createCard(route, coin, staggerMs = 0) {
    const card = document.createElement("div");
    card.className = "pm-local-mt-card";
    card.dataset.coin = coin;
    if (route.symbol === coin) card.dataset.current = "true";

    const header = document.createElement("div");
    header.className = "pm-local-mt-header";

    const coinLink = document.createElement("a");
    coinLink.className = "pm-local-mt-coin";
    coinLink.textContent = coin;
    coinLink.href = buildMainUrl(route, coin);
    coinLink.title = `切换到 ${coin} 主页面`;

    const historyGroup = document.createElement("div");
    historyGroup.className = "pm-local-mt-history";

    const pastPill = document.createElement("div");
    pastPill.className = "pm-local-mt-past-pill";

    const pastBtn = document.createElement("button");
    pastBtn.type = "button";
    pastBtn.className = "pm-local-mt-past-btn";
    pastBtn.setAttribute("aria-expanded", "false");
    pastBtn.title = `查看 ${coin} 更早历史期次（不含右侧已展示的 4 期）`;
    const pastLabel = document.createElement("span");
    pastLabel.textContent = "过去";
    pastBtn.append(pastLabel, makeChevronSvg());

    const pastSepEl = document.createElement("span");
    pastSepEl.className = "pm-local-mt-past-sep";
    pastSepEl.style.display = "none";

    const circlesEl = document.createElement("div");
    circlesEl.className = "pm-local-mt-circles";
    circlesEl.style.display = "none";

    const pastMenuEl = document.createElement("div");
    pastMenuEl.className = "pm-local-mt-past-menu";
    pastMenuEl.style.display = "none";

    pastPill.append(pastBtn, pastSepEl, circlesEl, pastMenuEl);

    const streakEl = document.createElement("span");
    streakEl.className = "pm-local-mt-streak";
    streakEl.style.display = "none";

    const slotEl = document.createElement("a");
    slotEl.className = "pm-local-mt-slot";
    slotEl.href = buildMainUrl(route, coin);
    slotEl.title = `切换到 ${coin} 当前局主页面`;
    const slotDotEl = document.createElement("span");
    slotDotEl.className = "pm-local-mt-slot-dot";
    const slotTextEl = document.createElement("span");
    slotEl.append(slotDotEl, slotTextEl);

    historyGroup.append(pastPill, streakEl, slotEl);

    const meta = document.createElement("div");
    meta.className = "pm-local-mt-meta";

    const trendBtn = document.createElement("button");
    trendBtn.type = "button";
    trendBtn.className = "pm-local-mt-trend-btn";
    trendBtn.title = `在左侧打开 ${coin} 趋势`;
    trendBtn.setAttribute("aria-label", `打开 ${coin} 趋势`);
    trendBtn.append(makeTrendIconSvg());

    const reloadBtn = document.createElement("button");
    reloadBtn.type = "button";
    reloadBtn.className = "pm-local-mt-reload";
    reloadBtn.textContent = "↻";
    reloadBtn.title = `刷新 ${coin} 交易面板`;

    meta.append(trendBtn, reloadBtn);
    header.append(coinLink, historyGroup, meta);

    const wrap = document.createElement("div");
    wrap.className = "pm-local-mt-frame-wrap";
    wrap.style.height = `${DEFAULT_HEIGHT}px`;

    const loadingEl = document.createElement("div");
    loadingEl.className = "pm-local-mt-loading";
    loadingEl.dataset.state = "loading";

    const loadingTextEl = document.createElement("span");
    loadingTextEl.className = "pm-local-mt-loading-text";
    loadingTextEl.textContent = `${coin} 加载中...`;

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "pm-local-mt-retry-btn";
    retryBtn.textContent = "点击重试";
    retryBtn.style.display = "none";

    loadingEl.append(loadingTextEl, retryBtn);

    const iframe = document.createElement("iframe");
    iframe.className = "pm-local-mt-iframe";
    iframe.loading = "eager";
    iframe.setAttribute("scrolling", "no");

    wrap.append(iframe, loadingEl);
    card.append(header, wrap);

    const entry = {
      coin,
      card,
      coinLink,
      pastBtn,
      pastSepEl,
      pastMenuEl,
      pastOpen: false,
      olderItems: [],
      oldestExposedStart: 0,
      streakInfo: null,
      circlesEl,
      streakEl,
      slotEl,
      slotTextEl,
      lastCirclesKey: "",
      wrap,
      iframe,
      loadingEl,
      loadingTextEl,
      retryBtn,
      ro: null,
      lastWidth: 0,
      lastHeight: DEFAULT_HEIGHT,
      reportedSlot: 0,
      expectedSlot: route.slot,
      navTimer: null,
      loadTimer: null,
      retryTimer: null,
      watchdogTimer: null,
      loadSeq: 0,
      retryCount: 0,
      frameReady: false,
      loadFailed: false,
      lastAutoSyncAt: 0,
    };

    cards.set(coin, entry);
    beginCardHardLoad(entry, route, { delayMs: staggerMs, isRetry: false });

    pastBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const willOpen = !entry.pastOpen;
      closeAllPastMenus(willOpen ? coin : null);
      entry.pastOpen = willOpen;
      pastBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
      if (willOpen) {
        const latestRoute = parseRoute() || currentRoute || route;
        renderPastMenu(entry, latestRoute, entry.olderItems, entry.oldestExposedStart, entry.streakInfo);
        pastMenuEl.style.display = "flex";
      } else {
        pastMenuEl.style.display = "none";
      }
    });

    renderCardHistory(entry, route);

    trendBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openCoinTrend(coin);
    });

    const triggerManualReload = (event) => {
      if (event) {
        event.preventDefault();
        event.stopPropagation();
      }
      const latest = parseRoute() || currentRoute || route;
      beginCardHardLoad(entry, latest, { delayMs: 0, isRetry: false });
    };

    reloadBtn.addEventListener("click", triggerManualReload);
    retryBtn.addEventListener("click", triggerManualReload);

    iframe.addEventListener("load", () => {
      const seq = entry.loadSeq;
      if (!iframe.src || iframe.src === "about:blank") return;
      if (cards.get(coin) !== entry || entry.frameReady) return;

      const doc = getSameOriginIframeDoc(iframe);
      if (!doc) {
        // Cross-origin chrome-error://chromewebdata/ or blocked/aborted network navigation.
        handleCardLoadFailure(entry, seq, "network");
        return;
      }
      if (doc.location.href === "about:blank") return;

      if (!isPolymarketAppDoc(doc)) {
        // Re-check briefly in case the HTML shell is still parsing; otherwise retry error page (e.g. 429/502/503).
        setTimeout(() => {
          if (!enabled || cards.get(coin) !== entry || entry.loadSeq !== seq || entry.frameReady) return;
          const latestDoc = getSameOriginIframeDoc(iframe);
          if (!latestDoc) {
            handleCardLoadFailure(entry, seq, "network");
            return;
          }
          if (!isPolymarketAppDoc(latestDoc)) {
            handleCardLoadFailure(entry, seq, "http");
          }
        }, 350);
        return;
      }

      postWidthToCard(entry, true);
      setTimeout(() => postWidthToCard(entry, true), 400);

      // Tighten watchdog once the real Polymarket HTML document has loaded: wait for #trade-widget hydration.
      if (entry.watchdogTimer) {
        clearTimeout(entry.watchdogTimer);
        entry.watchdogTimer = null;
      }
      entry.watchdogTimer = setTimeout(() => {
        entry.watchdogTimer = null;
        if (!enabled || cards.get(coin) !== entry || entry.loadSeq !== seq || entry.frameReady) return;
        const latestDoc = getSameOriginIframeDoc(iframe);
        if (latestDoc && isWidgetRenderedInDoc(latestDoc)) {
          entry.frameReady = true;
          entry.loadFailed = false;
          setCardOverlay(entry, "hidden", "");
          postWidthToCard(entry, true);
          return;
        }
        handleCardLoadFailure(entry, seq, latestDoc ? "timeout" : "network");
      }, HYDRATE_TIMEOUT_MS);
    });

    if (typeof ResizeObserver === "function") {
      entry.ro = new ResizeObserver(() => postWidthToCard(entry, false));
      entry.ro.observe(wrap);
    }

    return card;
  }

  function navigateCardToRoute(entry, route, forceHardReload = false, staggerMs = 0) {
    if (!entry || !route) return;
    const targetUrl = buildEmbedUrl(route, entry.coin);
    const slug = `${entry.coin.toLowerCase()}-updown-${route.period}-${route.slot}`;
    entry.expectedSlot = route.slot;
    entry.lastAutoSyncAt = Date.now();
    if (entry.navTimer) {
      clearTimeout(entry.navTimer);
      entry.navTimer = null;
    }

    // If this card's staggered initial load hasn't started yet, update expectedSlot and let loadTimer load the latest URL.
    if (entry.loadTimer && !forceHardReload) {
      return;
    }

    if (forceHardReload || entry.loadFailed || !getSameOriginIframeDoc(entry.iframe)) {
      beginCardHardLoad(entry, route, { delayMs: staggerMs, isRetry: false });
      return;
    }

    let posted = false;
    try {
      if (entry.iframe?.contentWindow && entry.iframe.src && entry.iframe.src !== "about:blank") {
        entry.iframe.contentWindow.postMessage(
          { type: "pm-local-embed-navigate", slug, url: targetUrl },
          window.location.origin,
        );
        posted = true;
      }
    } catch {
      posted = false;
    }

    if (!posted) {
      beginCardHardLoad(entry, route, { delayMs: staggerMs, isRetry: false });
      return;
    }

    // Fallback: if SPA navigation didn't confirm the new slot within 1.8s, hard-load the new round URL.
    entry.navTimer = setTimeout(() => {
      entry.navTimer = null;
      const latest = parseRoute();
      if (!enabled || !latest || entry.expectedSlot !== latest.slot) return;
      if (entry.reportedSlot !== latest.slot) {
        beginCardHardLoad(entry, latest, { delayMs: 0, isRetry: false });
      }
    }, 1800);
  }

  function syncCardsToRoute(route, wasReattached = false) {
    const syncKey = `${route.langPrefix}:${route.period}:${route.slot}`;
    const slotChanged = lastSyncedKey !== "" && lastSyncedKey !== syncKey;
    lastSyncedKey = syncKey;

    const wantedCoins = targetCoinsForRoute(route);
    const wantedSet = new Set(wantedCoins);

    // 1. Remove any card that is now the main page's coin (avoid duplicate).
    for (const coin of Array.from(cards.keys())) {
      if (!wantedSet.has(coin)) {
        destroyCard(coin);
      }
    }

    // 2. Insert missing cards in canonical order without moving surviving iframes, staggering new loads.
    const newlyCreated = new Set();
    if (containerEl) {
      let createdIndex = 0;
      for (let i = 0; i < wantedCoins.length; i++) {
        const coin = wantedCoins[i];
        if (cards.has(coin)) continue;
        const cardEl = createCard(route, coin, createdIndex * IFRAME_STAGGER_MS);
        newlyCreated.add(coin);
        createdIndex++;
        let anchor = null;
        for (let j = i + 1; j < wantedCoins.length; j++) {
          const nextEntry = cards.get(wantedCoins[j]);
          if (nextEntry?.card?.parentElement === containerEl) {
            anchor = nextEntry.card;
            break;
          }
        }
        if (anchor) {
          containerEl.insertBefore(cardEl, anchor);
        } else {
          containerEl.append(cardEl);
        }
        postWidthToCard(cards.get(coin), true);
      }
    }

    let reloadIndex = 0;
    for (const coin of wantedCoins) {
      const entry = cards.get(coin);
      if (!entry) continue;
      entry.coinLink.href = buildMainUrl(route, coin);
      renderCardHistory(entry, route);
      if (newlyCreated.has(coin)) continue;

      if (wasReattached) {
        // Stagger surviving iframes after DOM reattach so round rollover never blasts 3 simultaneous SSR fetches.
        navigateCardToRoute(entry, route, true, REATTACH_BASE_DELAY_MS + reloadIndex * IFRAME_STAGGER_MS);
        reloadIndex++;
      } else if (slotChanged || entry.expectedSlot !== route.slot) {
        navigateCardToRoute(entry, route, false, reloadIndex * IFRAME_STAGGER_MS);
        reloadIndex++;
      }
    }
  }

  function syncMount() {
    pendingMount = false;
    const route = parseRoute();
    currentRoute = route;

    if (!enabled) {
      unmount();
      return;
    }

    if (!route) {
      // Allow brief SPA redirect URLs (e.g. /event/btc-updown-5m -> /event/btc-updown-5m-<slot>) without tearing down.
      if (unmountGraceTimer === null && (containerEl || cards.size > 0)) {
        unmountGraceTimer = setTimeout(() => {
          unmountGraceTimer = null;
          if (!enabled || !parseRoute()) unmount();
        }, 700);
      }
      return;
    }
    clearUnmountGrace();

    // Let the main page finish initial load / auth hydration before mounting multi-trade iframes.
    if (!mainPageReady) return;

    const target = findMountTarget(route);
    if (!target) return;

    const wasConnected = Boolean(containerEl && containerEl.isConnected);
    let wasReattached = false;

    const isAtTarget = (() => {
      if (!containerEl || !wasConnected) return false;
      if (target.mode === "sidebar") {
        return containerEl.parentElement === target.host && containerEl.getClientRects().length > 0;
      }
      return containerEl.previousElementSibling === target.bar && containerEl.getClientRects().length > 0;
    })();

    const prepForReattach = () => {
      for (const entry of cards.values()) {
        clearCardTimers(entry);
        entry.loadSeq += 1;
        entry.expectedSlot = route.slot;
        entry.reportedSlot = 0;
        entry.frameReady = false;
        entry.loadFailed = false;
        entry.retryCount = 0;
        entry.lastWidth = 0;
        setCardOverlay(entry, "loading", `${entry.coin} 加载中...`);
        // Park at about:blank before re-inserting into DOM so Chrome doesn't blast 3 simultaneous
        // SSR page loads; syncCardsToRoute will schedule staggered loads immediately after attach.
        if (entry.iframe) {
          entry.iframe.src = "about:blank";
        }
      }
    };

    if (!containerEl || !isAtTarget) {
      const existing = document.getElementById(CONTAINER_ID);
      if (existing && existing !== containerEl) existing.remove();

      if (!containerEl) {
        containerEl = document.createElement("section");
        containerEl.id = CONTAINER_ID;
        containerEl.setAttribute("aria-label", "多币同屏交易面板");
      } else {
        // Update stale iframe srcs BEFORE re-attaching containerEl so Chrome loads the new round directly.
        wasReattached = true;
        prepForReattach();
      }

      if (target.mode === "sidebar") {
        target.host.append(containerEl);
      } else {
        target.bar.insertAdjacentElement("afterend", containerEl);
      }
    }

    syncCardsToRoute(route, wasReattached);
    applyLayoutMode(target);
    for (const entry of cards.values()) {
      postWidthToCard(entry, false);
    }
  }

  function scheduleSync(immediate = false) {
    if (immediate) {
      if (syncTimer !== null) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      if (pendingMount) return;
      pendingMount = true;
      requestAnimationFrame(syncMount);
      return;
    }
    if (pendingMount || syncTimer !== null) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (pendingMount) return;
      pendingMount = true;
      requestAnimationFrame(syncMount);
    }, 250);
  }

  function ensureToastStack() {
    let stack = document.getElementById(TOAST_STACK_ID);
    if (!stack && document.body) {
      stack = document.createElement("div");
      stack.id = TOAST_STACK_ID;
      stack.setAttribute("role", "region");
      stack.setAttribute("aria-label", "多币面板订单通知");
      document.body.append(stack);
    }
    return stack;
  }

  function removeBridgedToast(key) {
    const rec = activeToasts.get(key);
    if (!rec) return;
    if (rec.timer) clearTimeout(rec.timer);
    activeToasts.delete(key);
    rec.el.classList.add("pm-local-toast-leaving");
    setTimeout(() => {
      try { rec.el.remove(); } catch { /* Ignore. */ }
      const stack = document.getElementById(TOAST_STACK_ID);
      if (stack && stack.childElementCount === 0) stack.remove();
    }, 180);
  }

  function scheduleToastDismiss(key, durationMs) {
    const rec = activeToasts.get(key);
    if (!rec) return;
    if (rec.timer) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }
    rec.remainingMs = durationMs;
    if (rec.hovering) return;
    rec.startedAt = Date.now();
    rec.timer = setTimeout(() => removeBridgedToast(key), durationMs);
  }

  function makeToastIconSvg(variant) {
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.8");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    if (variant === "success") {
      path.setAttribute("d", "M3.5 8.5L6.5 11.5L12.5 5");
    } else if (variant === "error") {
      path.setAttribute("d", "M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5");
    } else if (variant === "loading") {
      path.setAttribute("d", "M8 2.5A5.5 5.5 0 1 1 2.5 8");
    } else {
      path.setAttribute("d", "M8 7.5V11.5M8 4.8H8.01");
    }
    svg.append(path);
    return svg;
  }

  function showBridgedToast(coin, toastId, title, body, variant) {
    const safeVariant = ["success", "error", "loading", "info"].includes(variant) ? variant : "info";
    const key = `${coin}:${toastId}`;
    const stack = ensureToastStack();
    if (!stack) return;

    const ttlMs = safeVariant === "error" ? 6500 : (safeVariant === "loading" ? 15000 : 4500);
    let rec = activeToasts.get(key);
    if (!rec) {
      const el = document.createElement("div");
      el.className = "pm-local-toast";
      el.dataset.variant = safeVariant;

      const iconEl = document.createElement("span");
      iconEl.className = "pm-local-toast-icon";
      iconEl.append(makeToastIconSvg(safeVariant));

      const content = document.createElement("div");
      content.className = "pm-local-toast-content";

      const head = document.createElement("div");
      head.className = "pm-local-toast-head";

      const coinPill = document.createElement("span");
      coinPill.className = "pm-local-toast-coin";
      coinPill.textContent = coin;

      const titleEl = document.createElement("span");
      titleEl.className = "pm-local-toast-title";
      titleEl.textContent = title;

      head.append(coinPill, titleEl);

      const bodyEl = document.createElement("div");
      bodyEl.className = "pm-local-toast-body";
      bodyEl.textContent = body || "";
      if (!body) bodyEl.style.display = "none";

      content.append(head, bodyEl);

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "pm-local-toast-close";
      closeBtn.setAttribute("aria-label", "关闭通知");
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", () => removeBridgedToast(key));

      el.append(iconEl, content, closeBtn);
      rec = { el, titleEl, bodyEl, iconEl, variant: safeVariant, timer: null, remainingMs: ttlMs, startedAt: Date.now(), hovering: false };

      el.addEventListener("mouseenter", () => {
        rec.hovering = true;
        if (rec.timer) {
          clearTimeout(rec.timer);
          rec.timer = null;
          rec.remainingMs = Math.max(1200, rec.remainingMs - (Date.now() - rec.startedAt));
        }
      });
      el.addEventListener("mouseleave", () => {
        rec.hovering = false;
        scheduleToastDismiss(key, rec.remainingMs);
      });

      activeToasts.set(key, rec);
      // Cap visible toast stack to 5 newest items.
      while (activeToasts.size > 5) {
        const oldestKey = activeToasts.keys().next().value;
        if (oldestKey && oldestKey !== key) removeBridgedToast(oldestKey);
        else break;
      }
      stack.append(el);
    } else {
      rec.el.classList.remove("pm-local-toast-leaving");
      if (rec.variant !== safeVariant) {
        rec.variant = safeVariant;
        rec.el.dataset.variant = safeVariant;
        rec.iconEl.replaceChildren(makeToastIconSvg(safeVariant));
      }
      if (rec.titleEl.textContent !== title) rec.titleEl.textContent = title;
      if (body) {
        rec.bodyEl.textContent = body;
        rec.bodyEl.style.display = "";
      } else {
        rec.bodyEl.textContent = "";
        rec.bodyEl.style.display = "none";
      }
    }

    scheduleToastDismiss(key, ttlMs);
  }

  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;

    if (data.type === "pm-local-embed-ready") {
      const entry = cards.get(String(data.coin || "").toUpperCase());
      if (entry && entry.iframe?.contentWindow === event.source) {
        if (Number.isFinite(data.slot)) entry.reportedSlot = data.slot;
        postWidthToCard(entry, true);
        const route = parseRoute() || currentRoute;
        if (route && Number.isFinite(data.slot) && (data.slot !== route.slot || data.period !== route.period)) {
          navigateCardToRoute(entry, route, false);
        }
      }
      return;
    }

    if (data.type === "pm-local-embed-toast") {
      const coin = String(data.coin || "").toUpperCase();
      const entry = cards.get(coin);
      if (!entry || entry.iframe?.contentWindow !== event.source) return;
      const title = typeof data.title === "string" ? data.title.trim() : "";
      const body = typeof data.body === "string" ? data.body.trim() : "";
      if (!title && !body) return;
      showBridgedToast(coin, String(data.toastId || Date.now()), title || body, title ? body : "", data.variant);
      if (data.variant === "success") {
        globalThis.pmLocalPositionBadges?.scheduleFastRefresh?.();
      }
      return;
    }

    if (data.type === "pm-local-embed-trade-click") {
      const coin = String(data.coin || "").toUpperCase();
      const entry = cards.get(coin);
      if (!entry || entry.iframe?.contentWindow !== event.source) return;
      globalThis.pmLocalPositionBadges?.scheduleFastRefresh?.();
      return;
    }

    if (data.type === "pm-local-embed-metrics") {
      const entry = cards.get(String(data.coin || "").toUpperCase());
      if (!entry || entry.iframe?.contentWindow !== event.source) return;

      if (Number.isFinite(data.slot)) {
        entry.reportedSlot = data.slot;
        if (entry.navTimer && data.slot === entry.expectedSlot) {
          clearTimeout(entry.navTimer);
          entry.navTimer = null;
        }
        const route = parseRoute() || currentRoute;
        if (route && (data.slot !== route.slot || data.period !== route.period)) {
          if (Date.now() - entry.lastAutoSyncAt > 2000) {
            navigateCardToRoute(entry, route, false);
          }
        }
      }

      if (data.ready) {
        entry.frameReady = true;
        entry.loadFailed = false;
        entry.retryCount = 0;
        if (entry.watchdogTimer) {
          clearTimeout(entry.watchdogTimer);
          entry.watchdogTimer = null;
        }
        if (entry.retryTimer) {
          clearTimeout(entry.retryTimer);
          entry.retryTimer = null;
        }
        setCardOverlay(entry, "hidden", "");
      }
      if (Number.isFinite(data.height) && data.height > 100) {
        const nextH = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.ceil(data.height) + 12));
        if (Math.abs(nextH - entry.lastHeight) >= 2) {
          entry.lastHeight = nextH;
          entry.wrap.style.height = `${nextH}px`;
          entry.iframe.style.height = `${Math.max(nextH + 40, 760)}px`;
        }
      }
    }
  });

  function applyEnabled(value) {
    const next = value === true;
    if (next === enabled) {
      if (enabled) scheduleSync(true);
      return;
    }
    enabled = next;
    if (!enabled) {
      unmount();
    } else {
      scheduleSync(true);
    }
  }

  function isContainerHealthy() {
    if (!containerEl || !containerEl.isConnected) return false;
    if (containerEl.getClientRects().length === 0) return false;
    const route = parseRoute() || currentRoute;
    const target = findMountTarget(route);
    if (!target) return false;
    if (target.mode === "sidebar") {
      return containerEl.parentElement === target.host && containerEl.dataset.layout === "sidebar";
    }
    return containerEl.previousElementSibling === target.bar && containerEl.dataset.layout !== "sidebar";
  }

  function start() {
    const markMainReady = () => {
      if (mainPageReady) return;
      mainPageReady = true;
      if (enabled) scheduleSync(true);
    };
    if (!mainPageReady) {
      window.addEventListener("load", () => setTimeout(markMainReady, 150), { once: true });
      setTimeout(markMainReady, 2400);
    }

    if (chrome?.storage?.local) {
      chrome.storage.local.get(STORAGE_KEY, (stored) => {
        applyEnabled(stored?.[STORAGE_KEY]);
      });
      chrome.storage.onChanged?.addListener((changes, area) => {
        if (area === "local" && STORAGE_KEY in changes) {
          if (changes[STORAGE_KEY].newValue === true) mainPageReady = true;
          applyEnabled(changes[STORAGE_KEY].newValue);
        }
      });
    }

    let lastHref = window.location.href;
    const checkRouteChange = () => {
      if (!enabled || !mainPageReady) return;
      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        scheduleSync(true);
        return;
      }
      if (!isContainerHealthy()) {
        scheduleSync(true);
        return;
      }
      const route = parseRoute() || currentRoute;
      const target = findMountTarget(route);
      if (target && target.mode === "inline") updateWideLayout(target.bar);
    };

    if (typeof MutationObserver === "function") {
      new MutationObserver((changes) => {
        if (!enabled || !mainPageReady) return;
        const relevant = changes.some((change) => {
          if (change.addedNodes.length === 0 && change.removedNodes.length === 0) return false;
          const el = change.target instanceof Element ? change.target : change.target.parentElement;
          if (!el) return true;
          if (el.closest("#trade-widget, #pm-local-streak-stats, #pm-local-trend-toolbar, #pm-local-coin-switcher, #pm-local-recent-circles, #pm-local-past-menu, #pm-local-current-streak, #pm-local-future-pos-strip, #pm-local-multi-trade, #pm-local-toast-stack, .pm-local-pos-badge, .pm-local-menu-pos-badge, .pm-local-coin-pos-dot")) {
            return false;
          }
          return true;
        });
        if (relevant) {
          if (!isContainerHealthy()) {
            scheduleSync(true);
          } else {
            const route = parseRoute() || currentRoute;
            const target = findMountTarget(route);
            if (target && target.mode === "inline") updateWideLayout(target.bar);
          }
        }
      }).observe(document.documentElement, { childList: true, subtree: true });
    }

    document.addEventListener("click", (event) => {
      if (!enabled) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && !target.closest(".pm-local-mt-past-pill")) {
        closeAllPastMenus();
      }
      const link = target ? target.closest('a[href*="/event/"]') : null;
      if (!link) return;
      setTimeout(() => scheduleSync(true), 180);
      setTimeout(() => scheduleSync(true), 600);
      setTimeout(() => scheduleSync(true), 1300);
    }, true);

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeAllPastMenus();
    });

    window.addEventListener("popstate", () => scheduleSync(true));
    window.addEventListener("resize", () => {
      if (!enabled || !mainPageReady) return;
      if (!isContainerHealthy()) {
        scheduleSync(true);
      } else {
        const route = parseRoute() || currentRoute;
        const target = findMountTarget(route);
        if (target) applyLayoutMode(target);
      }
    });
    const retryFailedCards = () => {
      if (!enabled || !mainPageReady) return;
      const route = parseRoute() || currentRoute;
      if (!route) return;
      let idx = 0;
      for (const entry of cards.values()) {
        if (entry.loadFailed) {
          beginCardHardLoad(entry, route, { delayMs: idx * IFRAME_STAGGER_MS, isRetry: false });
          idx++;
        }
      }
    };
    window.addEventListener("online", retryFailedCards);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && enabled && mainPageReady) {
        scheduleSync(true);
        retryFailedCards();
      }
    });
    setInterval(() => {
      checkRouteChange();
      syncAllCardHistory();
    }, 1200);
  }

  globalThis.pmLocalMultiTrade = {
    syncHistory: syncAllCardHistory,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
