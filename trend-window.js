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
    const stored = await chrome.storage?.session?.get(stateKey);
    return stored?.[stateKey] || null;
  } catch {
    return null;
  }
}

async function writeState(value) {
  try {
    await chrome.storage?.session?.set({ [stateKey]: value });
  } catch { /* Session persistence is optional. */ }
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

async function openSplitTrend(screen, mainWindowId) {
  const layout = computeLayout(screen);
  const saved = await readState();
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
    await writeState({ popupId: existingId, dockedPopup: layout.dockedPopup, mainWindowId });
    return { ok: true, reused: true, popupId: existingId, layout };
  }

  await alignMain(mainWindowId, layout.main);
  const created = await chrome.windows.create({
    url: destination,
    type: "popup",
    ...layout.initialPopup,
  });
  const popupId = created?.id ?? null;
  if (popupId !== null) {
    await writeState({ popupId, dockedPopup: layout.dockedPopup, mainWindowId, pendingDock: true });
  }
  return { ok: true, reused: false, popupId, layout };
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
  if (mainWindowId !== null) {
    await chrome.tabs.create({ windowId: mainWindowId, url: polymarketUrl, active: true });
  } else {
    const created = await chrome.windows.create({ url: polymarketUrl, type: "normal" });
    mainWindowId = created?.id ?? null;
  }

  return await openSplitTrend(screen, mainWindowId);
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
  if (message?.type === "pm-open-trend-window") {
    (async () => {
      try {
        sendResponse(await openSplitTrend(message.screen, sender.tab?.windowId));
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
