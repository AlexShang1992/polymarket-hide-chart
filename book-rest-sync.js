(() => {
  "use strict";

  const isEmbedFrame = window.top !== window && (
    document.documentElement?.classList?.contains("pm-local-embed-mode") ||
    window.location.hash.includes("pm-local-widget-embed")
  );
  if (window.top !== window && !isEmbedFrame) return;

  // Polymarket's post-Nex CLOB WebSocket accumulates multi-second FIFO lag on high-frequency
  // BTC 5m/15m markets while REST /books stays ~100ms real-time.
  // When enabled on an active visible 5m/15m round, mute the lagging WS asset subscription
  // (keeping the socket alive so Polymarket's keepAlive stays green) and drive Polymarket's
  // own official bookWorker.api.queueFetchBooks() every ~850ms.
  // Main trade page stays crisp at 850ms; embedded companion cards run at 1250ms with small
  // random stagger so 4 frames never burst CLOB REST /books simultaneously.
  const SYNC_INTERVAL_MS = isEmbedFrame ? 1250 : 850;
  const INITIAL_DELAY_MS = isEmbedFrame ? 900 + Math.floor(Math.random() * 350) : 600;

  let enabled = document.documentElement?.dataset?.pmLocalRestSync !== "0";
  let savedParams = null;
  let activeSlug = null;
  let activeAssetId = null;
  let activeTickSize = 0.01;
  let wsMuted = false;
  let fetchCount = 0;
  let lastFetchAt = 0;
  let lastError = null;
  let tickTimer = null;
  let busy = false;

  function parseLiveRound(now) {
    const match = window.location.pathname.match(/\/event\/([a-z0-9]+-updown-(5m|15m)-(\d+))\/?$/i);
    if (!match) return null;
    const slug = match[1].toLowerCase();
    const durationMs = match[2].toLowerCase() === "5m" ? 300000 : 900000;
    const startMs = Number(match[3]) * 1000;
    const endMs = startMs + durationMs;
    return {
      slug,
      startMs,
      endMs,
      active: now >= startMs - 5000 && now < endMs + 5000,
    };
  }

  function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), ms);
    });
    return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
  }

  function extractMarketAsset(params, expectedSlug) {
    if (!params || !Array.isArray(params.markets) || params.markets.length === 0) return null;
    const matched = expectedSlug
      ? params.markets.find((m) => String(m?.slug || "").toLowerCase() === expectedSlug)
      : null;
    const market = matched || (isEmbedFrame ? null : params.markets[0]);
    const tokenId = Array.isArray(market?.clobTokenIds) ? market.clobTokenIds[0] : "";
    if (!tokenId) return null;
    const tick = Number(market?.orderPriceMinTickSize);
    return {
      slug: String(market?.slug || "").toLowerCase(),
      assetId: String(tokenId),
      tickSize: Number.isFinite(tick) && tick > 0 ? tick : 0.01,
    };
  }

  async function restoreWebSocketIfMuted() {
    if (!wsMuted || !savedParams) {
      wsMuted = false;
      return;
    }
    const bookApi = globalThis.__sharedWorkers?.book?.api;
    if (!bookApi || typeof bookApi.update !== "function") {
      wsMuted = false;
      return;
    }
    try {
      const state = await withTimeout(bookApi.getState(), 1500);
      const curParams = state?.internalState?.connectionParams;
      // Only restore if Polymarket hasn't already replaced connectionParams with a new market.
      if (curParams && curParams.mode === "assetIds" &&
          Array.isArray(curParams.assetIds) && curParams.assetIds.length === 0) {
        await withTimeout(bookApi.update(savedParams), 2000);
      }
    } catch { /* Ignore restore errors if worker reset. */ }
    wsMuted = false;
  }

  async function step() {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      const round = parseLiveRound(now);
      const visible = document.visibilityState === "visible";

      if (!enabled || !visible || !round?.active) {
        if (!enabled && wsMuted) {
          await restoreWebSocketIfMuted();
        }
        return;
      }

      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const bookApi = globalThis.__sharedWorkers?.book?.api;
      if (!bookApi || typeof bookApi.getState !== "function" || typeof bookApi.queueFetchBooks !== "function") {
        return;
      }

      const state = await withTimeout(bookApi.getState(), 2000);
      if (!state) return;

      const connParams = state.internalState?.connectionParams;
      if (connParams && connParams.mode === "markets" && Array.isArray(connParams.markets) && connParams.markets.length > 0) {
        const extracted = extractMarketAsset(connParams, round.slug);
        if (extracted) {
          savedParams = connParams;
          activeSlug = extracted.slug;
          activeAssetId = extracted.assetId;
          activeTickSize = extracted.tickSize;
          wsMuted = false;
        }
      }

      // If route changed to a new round and we don't have the new round's asset yet, wait for Polymarket to subscribe it.
      if (!activeAssetId || activeSlug !== round.slug) {
        return;
      }

      // Mute the lagging WebSocket subscription while keeping connectionParams truthy so keepAlive stays healthy.
      const subCount = state.transportState?.subscribedAssetIds?.length ?? 0;
      if (state.transportState?.connected && subCount > 0 && typeof bookApi.update === "function") {
        await withTimeout(bookApi.update({ mode: "assetIds", assetIds: [] }), 2000);
        wsMuted = true;
      }

      await withTimeout(
        bookApi.queueFetchBooks({
          type: "asset",
          assets: [{ id: activeAssetId, tickSize: activeTickSize }],
        }),
        2000,
      );
      fetchCount += 1;
      lastFetchAt = Date.now();
      lastError = null;
    } catch (error) {
      lastError = String(error);
    } finally {
      busy = false;
    }
  }

  function scheduleNext(delayMs = SYNC_INTERVAL_MS) {
    if (tickTimer !== null) {
      clearTimeout(tickTimer);
      tickTimer = null;
    }
    // Pause completely while tab is hidden (visibilitychange resumes immediately).
    if (document.visibilityState !== "visible") return;
    tickTimer = setTimeout(async () => {
      tickTimer = null;
      await step();
      if (document.visibilityState === "visible") {
        scheduleNext(SYNC_INTERVAL_MS);
      }
    }, delayMs);
  }

  function syncEnabledFromDom() {
    const next = document.documentElement?.dataset?.pmLocalRestSync !== "0";
    if (next === enabled) return;
    enabled = next;
    if (!enabled) {
      void restoreWebSocketIfMuted();
    } else {
      scheduleNext(50);
    }
  }

  window.addEventListener("pm-local-rest-sync-change", syncEnabledFromDom);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      if (enabled) scheduleNext(250);
    } else if (tickTimer !== null) {
      clearTimeout(tickTimer);
      tickTimer = null;
    }
  });
  window.addEventListener("popstate", () => {
    if (enabled) scheduleNext(300);
  });

  scheduleNext(INITIAL_DELAY_MS);

  try {
    Object.defineProperty(window, "__pmBookRestSyncDebug", {
      configurable: true,
      get() {
        return {
          enabled,
          activeSlug,
          activeAssetId,
          activeTickSize,
          wsMuted,
          fetchCount,
          lastFetchAgoMs: lastFetchAt ? Date.now() - lastFetchAt : null,
          lastError,
        };
      },
    });
  } catch { /* Debug getter is optional. */ }
})();
