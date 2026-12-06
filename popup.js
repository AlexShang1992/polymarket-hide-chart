(() => {
  "use strict";

  const openButton = document.getElementById("open-workspace");
  const closeButton = document.getElementById("close-workspace");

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
})();
