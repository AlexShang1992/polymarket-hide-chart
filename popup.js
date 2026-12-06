(() => {
  "use strict";

  const button = document.getElementById("open-workspace");
  if (!button) return;

  button.addEventListener("click", async () => {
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
        type: "pm-open-workspace",
        period: "5m",
        mainWindowId: current?.id ?? null,
        screen: screenInfo,
      });
      window.close();
    } catch {
      button.disabled = false;
    }
  });
})();
