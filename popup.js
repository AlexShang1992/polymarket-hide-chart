(() => {
  "use strict";

  const openButton = document.getElementById("open-workspace");
  const closeButton = document.getElementById("close-workspace");
  const toolButton = document.getElementById("open-tool");
  const restSyncToggle = document.getElementById("rest-sync-toggle");
  const binanceMirrorToggle = document.getElementById("binance-mirror-toggle");
  const multiTradeToggle = document.getElementById("multi-trade-toggle");
  const restSyncKey = "pmLocalBookRestSync";
  const binanceMirrorKey = "pmLocalBinanceMirror";
  const multiTradeKey = "pmLocalMultiTrade";
  const toolUrl = "http://206.187.205.84:8765/";

  if (restSyncToggle && chrome?.storage?.local) {
    chrome.storage.local.get(restSyncKey, (stored) => {
      restSyncToggle.checked = stored?.[restSyncKey] !== false;
    });
    restSyncToggle.addEventListener("change", () => {
      chrome.storage.local.set({ [restSyncKey]: restSyncToggle.checked });
    });
  }

  if (binanceMirrorToggle && chrome?.storage?.local) {
    chrome.storage.local.get(binanceMirrorKey, (stored) => {
      binanceMirrorToggle.checked = stored?.[binanceMirrorKey] !== false;
    });
    binanceMirrorToggle.addEventListener("change", () => {
      chrome.storage.local.set({ [binanceMirrorKey]: binanceMirrorToggle.checked });
    });
  }

  if (multiTradeToggle && chrome?.storage?.local) {
    chrome.storage.local.get(multiTradeKey, (stored) => {
      multiTradeToggle.checked = stored?.[multiTradeKey] === true;
    });
    multiTradeToggle.addEventListener("change", () => {
      chrome.storage.local.set({ [multiTradeKey]: multiTradeToggle.checked });
    });
  }

  async function runAction(button, type) {
    if (!button) return;
    button.disabled = true;
    try {
      const current = await chrome.windows.getCurrent();
      const screenInfo = {
        availLeft: window.screen.availLeft ?? 0,
        availTop: window.screen.availTop ?? 0,
        availWidth: window.screen.availWidth,
        availHeight: window.screen.availHeight,
      };
      await chrome.runtime.sendMessage({
        type,
        period: "5m",
        mainWindowId: current?.id ?? null,
        screen: screenInfo,
      });
      window.close();
    } catch {
      button.disabled = false;
    }
  }

  openButton?.addEventListener("click", () => runAction(openButton, "pm-open-workspace"));
  closeButton?.addEventListener("click", () => runAction(closeButton, "pm-close-workspace"));
  toolButton?.addEventListener("click", async () => {
    toolButton.disabled = true;
    try {
      await chrome.tabs.create({ url: toolUrl, active: true });
      window.close();
    } catch {
      toolButton.disabled = false;
    }
  });
})();
