"use strict";

const stateKey = "pmLocalTrendLayout";
const screenKey = "pmLocalLastScreen";
const handledTriggerTabs = new Map();

function normalizeSymbol(symbol) {
  const upper = String(symbol || "").toUpperCase();
  return /^[A-Z0-9]{2,12}$/.test(upper) ? upper : "BTC";
}

function trendUrlForSymbol(symbol) {
  return `https://www.binance.com/zh-CN/trade/${normalizeSymbol(symbol)}_USDT?type=spot#pm-local-chart-fullscreen`;
}

function finite(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function computeLayout(screen) {
  const availLeft = Math.round(finite(screen?.availLeft, 0));
  const availTop = Math.round(finite(screen?.availTop, 0));
  const availWidth = Math.max(800, Math.round(finite(screen?.availWidth, 1440)));
  const availHeight = Math.max(600, Math.round(finite(screen?.availHeight, 900)));
  // When another display sits to the left (availLeft > 0), tucking negative relative to availLeft
  // would spill onto the left display. Keep both windows cleanly inside the current display.
  const hasLeftScreen = screen?.hasLeftScreen === true || availLeft > 0;

  if (hasLeftScreen) {
    const bnWidth = Math.min(776, Math.max(480, availWidth - 1144));
    return {
      initialPopup: { left: availLeft, top: availTop, width: availWidth, height: availHeight },
      dockedPopup: { left: availLeft, top: availTop, width: bnWidth, height: availHeight },
      main: {
        state: "normal",
        left: availLeft + bnWidth,
        top: availTop,
        width: Math.max(500, availWidth - bnWidth),
        height: availHeight,
      },
    };
  }

  // Leftmost display: keep visible Binance slice around ~20.5% (~310px on 1512px screen) so the right
  // Chrome window still has >768px for Polymarket even with the 360px MetaMask side panel open.
  // Keep Binance window ~2x as wide and tuck its left half off-screen (>50% on-screen for Chrome).
  const sliceWidth = Math.min(360, Math.max(290, Math.round(availWidth * 0.205)));
  const dockedWidth = sliceWidth * 2 - 8;
  const dockedLeft = availLeft + sliceWidth - dockedWidth;

  return {
    initialPopup: { left: availLeft, top: availTop, width: availWidth, height: availHeight },
    dockedPopup: { left: dockedLeft, top: availTop, width: dockedWidth, height: availHeight },
    main: {
      state: "normal",
      left: availLeft + sliceWidth,
      top: availTop,
      width: Math.max(500, availWidth - sliceWidth),
      height: availHeight,
    },
  };
}

async function readState() {
  try {
    const stored = await chrome.storage?.local?.get(stateKey);
    return stored?.[stateKey] || null;
  } catch {
    return null;
  }
}

async function writeState(value) {
  try {
    await chrome.storage?.local?.set({ [stateKey]: value });
  } catch { /* Local persistence is optional. */ }
}

async function readLastScreen() {
  try {
    const stored = await chrome.storage?.local?.get(screenKey);
    return stored?.[screenKey] || null;
  } catch {
    return null;
  }
}

async function saveLastScreen(screen) {
  if (!screen || !Number.isFinite(screen.availWidth) || !Number.isFinite(screen.availHeight)) return;
  try {
    await chrome.storage?.local?.set({ [screenKey]: screen });
  } catch { /* Optional screen cache. */ }
}

async function getBuiltInDisplayScreen() {
  if (!chrome?.system?.display?.getInfo) return null;
  try {
    const displays = await chrome.system.display.getInfo();
    if (!Array.isArray(displays) || displays.length === 0) return null;
    const target = displays.find((d) => d?.isInternal) ||
      displays.find((d) => d?.isPrimary) ||
      displays[0];
    const wa = target?.workArea || target?.bounds;
    const fb = target?.bounds || wa;
    if (!wa || !Number.isFinite(wa.width) || !Number.isFinite(wa.height)) return null;
    const fLeft = Math.round(finite(fb.left, wa.left));
    const fTop = Math.round(finite(fb.top, wa.top));
    const fRight = fLeft + Math.round(finite(fb.width, wa.width));
    const fBottom = fTop + Math.round(finite(fb.height, wa.height));
    const hasLeftScreen = displays.some((d) => {
      if (!d || d === target || !d.bounds) return false;
      const dl = d.bounds.left;
      const dt = d.bounds.top;
      const dr = dl + d.bounds.width;
      const db = dt + d.bounds.height;
      return dr <= fLeft + 10 && db > fTop && dt < fBottom;
    });
    return {
      availLeft: Math.round(finite(wa.left, 0)),
      availTop: Math.round(finite(wa.top, 0)),
      availWidth: Math.round(wa.width),
      availHeight: Math.round(wa.height),
      boundsLeft: fLeft,
      boundsTop: fTop,
      boundsRight: fRight,
      boundsBottom: fBottom,
      hasLeftScreen,
    };
  } catch {
    return null;
  }
}

async function resolveBuiltInScreen(fallbackScreen) {
  const builtIn = await getBuiltInDisplayScreen();
  if (builtIn) {
    await saveLastScreen(builtIn);
    return builtIn;
  }
  if (fallbackScreen && Number.isFinite(fallbackScreen.availWidth) && Number.isFinite(fallbackScreen.availHeight)) {
    await saveLastScreen(fallbackScreen);
    return fallbackScreen;
  }
  return await readLastScreen();
}

function isWindowOnScreen(win, screen) {
  if (!win || !screen) return false;
  if (!Number.isFinite(win.left) || !Number.isFinite(win.top) ||
      !Number.isFinite(win.width) || !Number.isFinite(win.height)) return false;
  const cx = win.left + win.width / 2;
  const cy = win.top + win.height / 2;
  const left = finite(screen.boundsLeft, finite(screen.availLeft, 0));
  const top = finite(screen.boundsTop, finite(screen.availTop, 0));
  const right = finite(screen.boundsRight, left + finite(screen.availWidth, 1440));
  const bottom = finite(screen.boundsBottom, top + finite(screen.availHeight, 900));
  return cx >= left && cx < right && cy >= top && cy < bottom;
}

async function alignMain(mainWindowId, mainBounds) {
  if (!Number.isInteger(mainWindowId)) return;
  try {
    const current = await chrome.windows.get(mainWindowId);
    if (current.state !== "fullscreen") {
      await chrome.windows.update(mainWindowId, { ...mainBounds, focused: true });
    }
  } catch { /* Main window may have been closed. */ }
}

async function openSplitTrend(screen, mainWindowId, pmTabId = null, keepFullWidth = false, symbol = "BTC") {
  const targetSymbol = normalizeSymbol(symbol);
  const targetUrl = trendUrlForSymbol(targetSymbol);
  const effectiveScreen = await resolveBuiltInScreen(screen);
  const layout = computeLayout(effectiveScreen);
  const saved = await readState();
  const trackedTabId = Number.isInteger(pmTabId) ? pmTabId : (Number.isInteger(saved?.pmTabId) ? saved.pmTabId : null);
  let existingId = null;
  let existingTab = null;

  if (Number.isInteger(saved?.popupId)) {
    try {
      const existing = await chrome.windows.get(saved.popupId, { populate: true });
      if (existing?.id) {
        existingId = existing.id;
        existingTab = existing.tabs?.[0] || null;
      }
    } catch {
      existingId = null;
    }
  }

  if (existingId !== null) {
    const coinRe = new RegExp(`/trade/${targetSymbol}_USDT(?:[/?#]|$)`, "i");
    const sameCoin = coinRe.test(existingTab?.url || "");
    if (!sameCoin && Number.isInteger(existingTab?.id)) {
      await chrome.tabs.update(existingTab.id, { url: targetUrl });
      await chrome.windows.update(existingId, {
        state: "normal",
        ...(keepFullWidth ? {} : layout.initialPopup),
        focused: true,
      });
      await alignMain(mainWindowId, layout.main);
      await writeState({
        popupId: existingId,
        dockedPopup: layout.dockedPopup,
        mainWindowId,
        pmTabId: trackedTabId,
        symbol: targetSymbol,
        keepFullWidth,
        pendingDock: !keepFullWidth,
      });
      return { ok: true, reused: true, navigated: true, popupId: existingId, pmTabId: trackedTabId, symbol: targetSymbol, layout };
    }
    if (!keepFullWidth) {
      await chrome.windows.update(existingId, {
        state: "normal",
        ...layout.dockedPopup,
        focused: true,
      });
    }
    await alignMain(mainWindowId, layout.main);
    await writeState({
      popupId: existingId,
      dockedPopup: layout.dockedPopup,
      mainWindowId,
      pmTabId: trackedTabId,
      symbol: targetSymbol,
      keepFullWidth,
      pendingDock: false,
    });
    return { ok: true, reused: true, popupId: existingId, pmTabId: trackedTabId, symbol: targetSymbol, layout };
  }

  await alignMain(mainWindowId, layout.main);
  const created = await chrome.windows.create({
    url: targetUrl,
    type: "popup",
    ...layout.initialPopup,
  });
  const popupId = created?.id ?? null;
  if (popupId !== null) {
    await writeState({
      popupId,
      dockedPopup: layout.dockedPopup,
      mainWindowId,
      pmTabId: trackedTabId,
      symbol: targetSymbol,
      keepFullWidth,
      pendingDock: !keepFullWidth,
    });
  }
  return { ok: true, reused: false, popupId, pmTabId: trackedTabId, symbol: targetSymbol, layout };
}

async function resolveNormalWindowId(candidateId) {
  if (Number.isInteger(candidateId)) {
    try {
      const win = await chrome.windows.get(candidateId);
      if (win?.id && win.type === "normal") return win.id;
    } catch { /* Fall through to find a normal window. */ }
  }
  const normalWindows = await chrome.windows.getAll({ windowTypes: ["normal"] });
  const focused = normalWindows.find((win) => win.focused) || normalWindows[0];
  return focused?.id ?? null;
}

async function findBuiltInNormalWindowId(effectiveScreen, candidateWindowId = null) {
  try {
    const normalWindows = await chrome.windows.getAll({ windowTypes: ["normal"] });
    const onBuiltIn = effectiveScreen
      ? normalWindows.filter((win) => isWindowOnScreen(win, effectiveScreen))
      : normalWindows;
    const preferred = (Number.isInteger(candidateWindowId)
      ? onBuiltIn.find((win) => win.id === candidateWindowId)
      : null) || onBuiltIn.find((win) => win.focused) || onBuiltIn[0];
    return preferred?.id ?? null;
  } catch {
    return null;
  }
}

async function openWorkspace(screen, candidateWindowId, period = "5m") {
  const safePeriod = period === "15m" ? "15m" : "5m";
  const duration = safePeriod === "15m" ? 900 : 300;
  const slot = Math.floor(Date.now() / (duration * 1000)) * duration;
  const polymarketUrl = `https://polymarket.com/zh/event/btc-updown-${safePeriod}-${slot}`;

  const effectiveScreen = await resolveBuiltInScreen(screen);
  const layout = computeLayout(effectiveScreen);
  let mainWindowId = await findBuiltInNormalWindowId(effectiveScreen, candidateWindowId);

  let pmTabId = null;
  if (mainWindowId !== null) {
    const tab = await chrome.tabs.create({ windowId: mainWindowId, url: polymarketUrl, active: true });
    pmTabId = tab?.id ?? null;
  } else {
    const created = await chrome.windows.create({
      url: polymarketUrl,
      type: "normal",
      left: layout.main.left,
      top: layout.main.top,
      width: layout.main.width,
      height: layout.main.height,
      focused: true,
    });
    mainWindowId = created?.id ?? null;
    pmTabId = created?.tabs?.[0]?.id ?? null;
  }

  return await openSplitTrend(effectiveScreen, mainWindowId, pmTabId);
}

async function isPolymarketTab(tabId) {
  if (!Number.isInteger(tabId)) return false;
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: "pm-ping" });
    return reply?.polymarket === true;
  } catch {
    return false;
  }
}

async function closeWorkspace(candidateWindowId, extraTabId = null) {
  const saved = await readState();
  const windowsToClose = new Set();
  const tabsToClose = new Set();
  const closedWindows = [];
  const closedTabs = [];

  if (Number.isInteger(saved?.popupId)) windowsToClose.add(saved.popupId);

  // Also locate any open Binance *_USDT popup windows even after extension reloads.
  try {
    const popupWindows = await chrome.windows.getAll({ populate: true, windowTypes: ["popup"] });
    const binanceTabs = await chrome.tabs.query({
      url: [
        "https://www.binance.com/*/trade/*_USDT*",
        "https://binance.com/*/trade/*_USDT*",
      ],
    });
    const popupIds = new Set(popupWindows.map((win) => win.id));
    for (const tab of binanceTabs) {
      if (popupIds.has(tab.windowId)) windowsToClose.add(tab.windowId);
    }
  } catch { /* Fall back to saved popupId only. */ }

  for (const winId of windowsToClose) {
    try {
      await chrome.windows.remove(winId);
      closedWindows.push(winId);
    } catch { /* Trend popup may already be closed. */ }
  }

  if (Number.isInteger(saved?.pmTabId)) tabsToClose.add(saved.pmTabId);
  if (Number.isInteger(extraTabId)) tabsToClose.add(extraTabId);

  // Locate open Polymarket BTC updown tabs even after extension reloads or switching tabs.
  try {
    const pmTabs = await chrome.tabs.query({
      url: [
        "https://polymarket.com/*/event/*-updown-*",
        "https://www.polymarket.com/*/event/*-updown-*",
        "https://polymarket.com/event/*-updown-*",
        "https://www.polymarket.com/event/*-updown-*",
      ],
    });
    for (const tab of pmTabs) {
      if (Number.isInteger(tab.id)) tabsToClose.add(tab.id);
    }
  } catch { /* Ignore query error. */ }

  const mainWindowId = await resolveNormalWindowId(candidateWindowId ?? saved?.mainWindowId);
  if (mainWindowId !== null) {
    try {
      const activeTabs = await chrome.tabs.query({ active: true, windowId: mainWindowId });
      const activeId = activeTabs[0]?.id;
      if (Number.isInteger(activeId) && !tabsToClose.has(activeId) && await isPolymarketTab(activeId)) {
        tabsToClose.add(activeId);
      }
    } catch { /* Ignore active tab query error. */ }
  }

  for (const tabId of tabsToClose) {
    try {
      await chrome.tabs.remove(tabId);
      closedTabs.push(tabId);
    } catch { /* Tab may already be closed. */ }
  }

  try {
    await chrome.storage?.local?.remove(stateKey);
  } catch { /* Ignore storage cleanup failure. */ }

  return { ok: true, closedWindows, closedTabs };
}

async function dockTrendWindow(windowId) {
  if (!Number.isInteger(windowId)) return { ok: false };
  const saved = await readState();
  if (!saved || saved.popupId !== windowId || !saved.pendingDock || !saved.dockedPopup) {
    return { ok: false };
  }
  await chrome.windows.update(windowId, {
    state: "normal",
    ...saved.dockedPopup,
  });
  await writeState({ ...saved, pendingDock: false });
  if (Number.isInteger(saved.mainWindowId)) {
    try {
      await chrome.windows.update(saved.mainWindowId, { focused: true });
    } catch { /* Ignore if main window closed. */ }
  }
  return { ok: true, dockedPopup: saved.dockedPopup };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "pm-open-workspace") {
    (async () => {
      try {
        sendResponse(await openWorkspace(message.screen, message.mainWindowId ?? sender.tab?.windowId, message.period));
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();
    return true;
  }
  if (message?.type === "pm-close-workspace") {
    (async () => {
      try {
        const extraTabId = message.includeSenderTab ? sender.tab?.id : null;
        sendResponse(await closeWorkspace(message.mainWindowId ?? sender.tab?.windowId, extraTabId));
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();
    return true;
  }
  if (message?.type === "pm-open-trend-window") {
    (async () => {
      try {
        sendResponse(await openSplitTrend(message.screen, sender.tab?.windowId, sender.tab?.id, false, message.symbol));
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();
    return true;
  }
  if (message?.type === "pm-dock-trend-window") {
    (async () => {
      try {
        sendResponse(await dockTrendWindow(sender.tab?.windowId));
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();
    return true;
  }
  return false;
});

function parseTriggerUrl(rawUrl) {
  if (!rawUrl) return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/^(www\.)?polymarket\.com$/i.test(url.hostname)) return null;
  const match = url.pathname.match(/^(\/[a-z]{2}(?:-[a-z]{2})?)?\/event\/([a-z0-9]+)-updown-(5m|15m)\/?$/i);
  if (!match) return null;
  const action = url.searchParams.get("pm_action") ||
    (url.hash === "#pm-local-workspace" ? "workspace" : url.hash === "#pm-local-close" ? "close" : null);
  if (action !== "workspace" && action !== "close" && action !== "reload") return null;

  const num = (key) => {
    const val = url.searchParams.get(key);
    if (val === null || val === "") return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };
  const sw = num("sw");
  const sh = num("sh");
  const screen = (sw !== null && sh !== null)
    ? { availLeft: num("sl") ?? 0, availTop: num("st") ?? 0, availWidth: sw, availHeight: sh }
    : null;

  const coin = match[2].toLowerCase();
  const period = match[3].toLowerCase();
  const duration = period === "5m" ? 300 : 900;
  const slot = Math.floor(Date.now() / (duration * 1000)) * duration;
  const liveUrl = `${url.origin}${match[1] || ""}/event/${coin}-updown-${period}-${slot}`;
  const keepFullWidth = url.searchParams.get("keep_full") === "1";
  return { action, liveUrl, screen, keepFullWidth, symbol: coin.toUpperCase() };
}

async function handleExternalTrigger(tabId, rawUrl, windowId) {
  const trigger = parseTriggerUrl(rawUrl);
  if (!trigger || !Number.isInteger(tabId)) return;

  const now = Date.now();
  const dedupKey = `${tabId}:${trigger.action}`;
  const prev = handledTriggerTabs.get(dedupKey);
  if (prev && now - prev < 5000) return;
  handledTriggerTabs.set(dedupKey, now);
  for (const [k, ts] of handledTriggerTabs) {
    if (now - ts > 15000) handledTriggerTabs.delete(k);
  }

  try {
    if (trigger.action === "reload") {
      try { await chrome.tabs.remove(tabId); } catch { /* Ignore. */ }
      chrome.runtime.reload();
      return;
    }
    if (trigger.action === "close") {
      await closeWorkspace(windowId, tabId);
      return;
    }
    const effectiveScreen = await resolveBuiltInScreen(trigger.screen);
    const layout = computeLayout(effectiveScreen);
    await chrome.tabs.update(tabId, { url: trigger.liveUrl });

    let mainWindowId = null;
    if (Number.isInteger(windowId)) {
      try {
        const win = await chrome.windows.get(windowId);
        if (win?.type === "normal" && (!effectiveScreen || isWindowOnScreen(win, effectiveScreen))) {
          mainWindowId = win.id;
        }
      } catch { /* Look up or create a built-in display window below. */ }
    }

    if (mainWindowId === null) {
      const builtInWinId = await findBuiltInNormalWindowId(effectiveScreen);
      if (builtInWinId !== null) {
        await chrome.tabs.move(tabId, { windowId: builtInWinId, index: -1 });
        await chrome.tabs.update(tabId, { active: true });
        mainWindowId = builtInWinId;
      } else {
        const created = await chrome.windows.create({
          tabId,
          type: "normal",
          left: layout.main.left,
          top: layout.main.top,
          width: layout.main.width,
          height: layout.main.height,
          focused: true,
        });
        mainWindowId = created?.id ?? null;
      }
    }

    await openSplitTrend(effectiveScreen, mainWindowId, tabId, trigger.keepFullWidth, trigger.symbol);
  } catch { /* Ignore if tab was closed before completion. */ }
}

chrome.tabs.onCreated.addListener((tab) => {
  const rawUrl = tab.pendingUrl || tab.url;
  if (rawUrl) handleExternalTrigger(tab.id, rawUrl, tab.windowId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) handleExternalTrigger(tabId, changeInfo.url, tab.windowId);
});

// Relay public Binance market-data WebSockets via official unrestricted mirror
// (wss://data-stream.binance.vision) so Binance BTC_USDT charts stay live on HK/US IPs.
const BINANCE_VISION_WS_RE = /^wss:\/\/data-stream\.binance\.vision\/(?:stream|ws)(?:\/[^?]*)?(?:\?.*)?$/i;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "pm-binance-ws-bridge") return;
  let ws = null;
  let disconnected = false;

  const safePost = (msg) => {
    if (disconnected) return;
    try {
      port.postMessage(msg);
    } catch {
      disconnected = true;
    }
  };

  const closeSocket = (code = 1000, reason = "") => {
    if (!ws) return;
    const target = ws;
    ws = null;
    try {
      if (target.readyState === WebSocket.OPEN || target.readyState === WebSocket.CONNECTING) {
        target.close(code, reason);
      }
    } catch { /* Ignore close errors. */ }
  };

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.action === "open") {
      if (typeof msg.url !== "string" || !BINANCE_VISION_WS_RE.test(msg.url)) {
        safePost({ type: "error" });
        safePost({ type: "close", code: 1008, reason: "disallowed-url", wasClean: false });
        return;
      }
      closeSocket(1000, "reopen");
      try {
        const sock = new WebSocket(msg.url);
        ws = sock;
        sock.addEventListener("open", () => {
          if (ws === sock) safePost({ type: "open" });
        });
        sock.addEventListener("message", (ev) => {
          if (ws === sock && typeof ev.data === "string") {
            safePost({ type: "message", data: ev.data });
          }
        });
        sock.addEventListener("error", () => {
          if (ws === sock) safePost({ type: "error" });
        });
        sock.addEventListener("close", (ev) => {
          if (ws === sock) {
            ws = null;
            safePost({
              type: "close",
              code: ev.code,
              reason: ev.reason,
              wasClean: ev.wasClean,
            });
          }
        });
      } catch {
        safePost({ type: "error" });
        safePost({ type: "close", code: 1006, reason: "ws-init-failed", wasClean: false });
      }
    } else if (msg.action === "send") {
      if (ws && ws.readyState === WebSocket.OPEN && typeof msg.data === "string") {
        try { ws.send(msg.data); } catch { /* Ignore send errors. */ }
      }
    } else if (msg.action === "close") {
      closeSocket(Number.isInteger(msg.code) ? msg.code : 1000, String(msg.reason || ""));
    }
  });

  port.onDisconnect.addListener(() => {
    disconnected = true;
    closeSocket(1000, "port-disconnected");
  });
});
