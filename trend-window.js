"use strict";

const destination = "https://www.binance.com/zh-CN/trade/BTC_USDT?type=spot#pm-local-chart-fullscreen";
const stateKey = "pmLocalTrendLayout";

function finite(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function computeLayout(screen) {
  const availLeft = Math.round(finite(screen?.availLeft, 0));
  const availTop = Math.round(finite(screen?.availTop, 0));
  const availWidth = Math.max(800, Math.round(finite(screen?.availWidth, 1440)));
  const availHeight = Math.max(600, Math.round(finite(screen?.availHeight, 900)));

  // Keep visible Binance slice around ~20.5% (~310px on 1512px screen) so the right Chrome window
  // still has >768px for Polymarket even with the 360px MetaMask side panel open (no layout collapse).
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

async function alignMain(mainWindowId, mainBounds) {
  if (!Number.isInteger(mainWindowId)) return;
  try {
    const current = await chrome.windows.get(mainWindowId);
    if (current.state !== "fullscreen") {
      await chrome.windows.update(mainWindowId, { ...mainBounds, focused: true });
    }
  } catch { /* Main window may have been closed. */ }
}

async function openSplitTrend(screen, mainWindowId, pmTabId = null) {
  const layout = computeLayout(screen);
  const saved = await readState();
  const trackedTabId = Number.isInteger(pmTabId) ? pmTabId : (Number.isInteger(saved?.pmTabId) ? saved.pmTabId : null);
  let existingId = null;

  if (Number.isInteger(saved?.popupId)) {
    try {
      const existing = await chrome.windows.get(saved.popupId);
      if (existing?.id) existingId = existing.id;
    } catch {
      existingId = null;
    }
  }

  if (existingId !== null) {
    await chrome.windows.update(existingId, {
      state: "normal",
      ...layout.dockedPopup,
      focused: true,
    });
    await alignMain(mainWindowId, layout.main);
    await writeState({ popupId: existingId, dockedPopup: layout.dockedPopup, mainWindowId, pmTabId: trackedTabId });
    return { ok: true, reused: true, popupId: existingId, pmTabId: trackedTabId, layout };
  }

  await alignMain(mainWindowId, layout.main);
  const created = await chrome.windows.create({
    url: destination,
    type: "popup",
    ...layout.initialPopup,
  });
  const popupId = created?.id ?? null;
  if (popupId !== null) {
    await writeState({ popupId, dockedPopup: layout.dockedPopup, mainWindowId, pmTabId: trackedTabId, pendingDock: true });
  }
  return { ok: true, reused: false, popupId, pmTabId: trackedTabId, layout };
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

async function openWorkspace(screen, candidateWindowId, period = "5m") {
  const safePeriod = period === "15m" ? "15m" : "5m";
  const duration = safePeriod === "15m" ? 900 : 300;
  const slot = Math.floor(Date.now() / (duration * 1000)) * duration;
  const polymarketUrl = `https://polymarket.com/zh/event/btc-updown-${safePeriod}-${slot}`;

  let mainWindowId = await resolveNormalWindowId(candidateWindowId);
  let pmTabId = null;
  if (mainWindowId !== null) {
    const tab = await chrome.tabs.create({ windowId: mainWindowId, url: polymarketUrl, active: true });
    pmTabId = tab?.id ?? null;
  } else {
    const created = await chrome.windows.create({ url: polymarketUrl, type: "normal" });
    mainWindowId = created?.id ?? null;
    pmTabId = created?.tabs?.[0]?.id ?? null;
  }

  return await openSplitTrend(screen, mainWindowId, pmTabId);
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

  // Also locate any open Binance BTC_USDT popup windows even after extension reloads.
  try {
    const popupWindows = await chrome.windows.getAll({ populate: true, windowTypes: ["popup"] });
    const binanceTabs = await chrome.tabs.query({
      url: [
        "https://www.binance.com/*/trade/BTC_USDT*",
        "https://binance.com/*/trade/BTC_USDT*",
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
        sendResponse(await openSplitTrend(message.screen, sender.tab?.windowId, sender.tab?.id));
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
