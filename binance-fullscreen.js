(() => {
  "use strict";

  // Bridge popup toggle (pmLocalBinanceMirror, default enabled) to MAIN-world binance-ws-shim.js.
  const mirrorKey = "pmLocalBinanceMirror";
  const mirrorLocalKey = "pm-local-bn-mirror";
  const applyMirrorFlag = (value) => {
    const on = value !== false;
    document.documentElement.dataset.pmLocalBnMirror = on ? "1" : "0";
    try { localStorage.setItem(mirrorLocalKey, on ? "1" : "0"); } catch { /* Optional sync cache. */ }
    window.dispatchEvent(new Event("pm-local-bn-mirror-change"));
  };
  if (chrome?.storage?.local) {
    chrome.storage.local.get(mirrorKey, (stored) => {
      applyMirrorFlag(stored?.[mirrorKey]);
    });
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area === "local" && mirrorKey in changes) {
        applyMirrorFlag(changes[mirrorKey].newValue);
      }
    });
  }

  // Bridge MAIN-world binance-ws-shim.js public market streams via background service worker
  // to wss://data-stream.binance.vision (immune to HTTP 451 geo-block and page connect-src CSP).
  const bridgePorts = new Map();
  const postToPage = (payload) => {
    try {
      window.postMessage({ __pmBnWs: "b2c", ...payload }, window.location.origin);
    } catch { /* Ignore if page is tearing down. */ }
  };

  const cleanupAllPorts = () => {
    for (const port of bridgePorts.values()) {
      try { port.disconnect(); } catch { /* Ignore disconnect error. */ }
    }
    bridgePorts.clear();
  };

  if (chrome?.runtime?.connect) {
    window.addEventListener("message", (event) => {
      if (event.source !== window) return;
      const msg = event.data;
      if (!msg || msg.__pmBnWs !== "c2b") return;

      if (msg.action === "open" && typeof msg.url === "string") {
        const prev = bridgePorts.get(msg.id);
        if (prev) {
          try { prev.disconnect(); } catch { /* Ignore. */ }
          bridgePorts.delete(msg.id);
        }
        let port;
        try {
          port = chrome.runtime.connect({ name: "pm-binance-ws-bridge" });
        } catch {
          postToPage({ id: msg.id, type: "error" });
          postToPage({ id: msg.id, type: "close", code: 1006, reason: "bridge-connect-failed", wasClean: false });
          return;
        }
        bridgePorts.set(msg.id, port);
        port.onMessage.addListener((reply) => {
          if (!reply || typeof reply.type !== "string") return;
          postToPage({ id: msg.id, ...reply });
          if (reply.type === "close") {
            bridgePorts.delete(msg.id);
            try { port.disconnect(); } catch { /* Ignore. */ }
          }
        });
        port.onDisconnect.addListener(() => {
          if (bridgePorts.get(msg.id) === port) {
            bridgePorts.delete(msg.id);
            postToPage({ id: msg.id, type: "close", code: 1006, reason: "bridge-disconnected", wasClean: false });
          }
        });
        try {
          port.postMessage({ action: "open", url: msg.url });
        } catch {
          bridgePorts.delete(msg.id);
          postToPage({ id: msg.id, type: "close", code: 1006, reason: "bridge-send-failed", wasClean: false });
        }
      } else if (msg.action === "send") {
        const port = bridgePorts.get(msg.id);
        if (!port) return;
        try {
          port.postMessage({ action: "send", data: msg.data });
        } catch { /* Ignore closed port. */ }
      } else if (msg.action === "close") {
        const port = bridgePorts.get(msg.id);
        if (!port) return;
        try {
          port.postMessage({ action: "close", code: msg.code, reason: msg.reason });
        } catch { /* Ignore closed port. */ }
      }
    });
    window.addEventListener("pagehide", cleanupAllPorts);
    window.addEventListener("beforeunload", cleanupAllPorts);
  }

  const triggerHash = "#pm-local-chart-fullscreen";
  // Only activate fullscreen docking when explicitly opened from the extension's "趋势" button.
  if (window.location.hash !== triggerHash) return;
  document.documentElement.classList.add("pm-local-binance-trend");

  let done = false;
  let lastClickAt = 0;
  let observer = null;
  let timer = null;
  const deadline = Date.now() + 20000;

  function finish(expanded = false) {
    if (done) return;
    done = true;
    observer?.disconnect();
    observer = null;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (window.location.hash === triggerHash) {
      try {
        history.replaceState(history.state, "", window.location.pathname + window.location.search);
      } catch { /* Ignore history restriction. */ }
    }
    if (expanded && chrome?.runtime?.sendMessage) {
      // Wait a short beat for Binance's fullscreen chart view to settle before docking narrow.
      setTimeout(() => {
        try {
          chrome.runtime.sendMessage({ type: "pm-dock-trend-window" }, () => {
            void chrome.runtime.lastError;
          });
        } catch { /* Ignore if background worker is unavailable. */ }
      }, 250);
    }
  }

  function isExpanded(icon) {
    const header = icon.closest(".coinInfoTable");
    if (!header) return false;
    const rect = header.getBoundingClientRect();
    return rect.width > 0 && rect.top <= 8 && rect.width >= window.innerWidth - 16;
  }

  function attempt() {
    if (done) return;
    if (Date.now() > deadline) {
      finish();
      return;
    }
    const icon = document.querySelector(".coinInfoTable svg.chart-fullscreen-icon");
    if (!icon || icon.getClientRects().length === 0) return;
    if (isExpanded(icon)) {
      finish(true);
      return;
    }
    // Wait between clicks in case React has not finished hydrating handlers yet.
    const now = Date.now();
    if (now - lastClickAt < 400) return;
    lastClickAt = now;
    const target = icon.closest("button, [role='button']") || icon.parentElement || icon;
    target.click();
    requestAnimationFrame(() => {
      const current = document.querySelector(".coinInfoTable svg.chart-fullscreen-icon");
      if (current && isExpanded(current)) finish(true);
    });
  }

  const badgeId = "pm-local-binance-coin-badge";

  function parsePairLabel(pathname = window.location.pathname) {
    const match = String(pathname || "").match(/\/trade\/([a-z0-9]+)_([a-z0-9]+)/i);
    return match ? match[1].toUpperCase() : null;
  }

  function ensureCoinBadge() {
    const label = parsePairLabel();
    if (!label || !document.body) return;
    let badge = document.getElementById(badgeId);
    if (!badge) {
      badge = document.createElement("div");
      badge.id = badgeId;
      badge.setAttribute("aria-label", "当前趋势币种");
      document.body.append(badge);
    } else if (badge.parentElement !== document.body) {
      document.body.append(badge);
    }
    if (badge.textContent !== label) badge.textContent = label;
  }

  function start() {
    ensureCoinBadge();
    window.addEventListener("popstate", ensureCoinBadge);
    setInterval(ensureCoinBadge, 1500);
    observer = new MutationObserver(() => {
      ensureCoinBadge();
      attempt();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    timer = setInterval(attempt, 300);
    attempt();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
