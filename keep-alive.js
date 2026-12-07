(() => {
  "use strict";

  // Run in MAIN world at document_start on Polymarket updown event pages.
  // Keep Polymarket believing the page stays visible across macOS Space / display switches
  // so it never pauses or closes its live price/orderbook WebSockets.
  const defineGetter = (proto, prop, value) => {
    try {
      Object.defineProperty(proto, prop, {
        configurable: true,
        enumerable: true,
        get: () => value,
      });
    } catch { /* Ignore non-configurable properties. */ }
  };

  defineGetter(Document.prototype, "hidden", false);
  defineGetter(Document.prototype, "webkitHidden", false);
  defineGetter(Document.prototype, "visibilityState", "visible");
  defineGetter(Document.prototype, "webkitVisibilityState", "visible");
  defineGetter(document, "hidden", false);
  defineGetter(document, "visibilityState", "visible");

  const swallowVisibility = (event) => {
    event.stopImmediatePropagation();
  };
  for (const eventName of ["visibilitychange", "webkitvisibilitychange"]) {
    window.addEventListener(eventName, swallowVisibility, true);
    document.addEventListener(eventName, swallowVisibility, true);
  }

  // Track main-thread Polymarket WebSockets transparently so a half-open zombie socket
  // can be nudged to reconnect seamlessly without ever reloading the page.
  const trackedSockets = new Set();
  const NativeWebSocket = window.WebSocket;
  if (typeof NativeWebSocket === "function") {
    try {
      window.WebSocket = new Proxy(NativeWebSocket, {
        construct(target, args) {
          const ws = Reflect.construct(target, args, target);
          const url = String(args[0] || "");
          if (/^wss:\/\/[^/]*polymarket\.com\b/i.test(url)) {
            const record = { ws, url, openedAt: Date.now(), lastMessageAt: Date.now() };
            trackedSockets.add(record);
            ws.addEventListener("message", () => {
              record.lastMessageAt = Date.now();
            });
            ws.addEventListener("close", () => {
              trackedSockets.delete(record);
            });
          }
          return ws;
        },
      });
    } catch { /* Leave native WebSocket intact if non-writable. */ }
  }

  // On returning focus after switching away, gently nudge Polymarket's online listeners
  // and reconnect any main-thread socket that went completely silent while away.
  let blurredAt = null;
  let lastNudgeAt = 0;

  window.addEventListener("blur", () => {
    if (blurredAt === null) blurredAt = Date.now();
  });

  function onReturn() {
    const now = Date.now();
    const awayMs = blurredAt === null ? 0 : now - blurredAt;
    blurredAt = null;
    if (awayMs < 5000 || now - lastNudgeAt < 10000) return;
    lastNudgeAt = now;

    try {
      window.dispatchEvent(new Event("online"));
    } catch { /* Ignore dispatch errors. */ }

    for (const record of Array.from(trackedSockets)) {
      if (record.ws.readyState === NativeWebSocket.OPEN &&
          now - record.lastMessageAt > 20000 &&
          now - record.openedAt > 20000) {
        try {
          record.ws.close(4000, "pm-keepalive-reconnect");
        } catch { /* Ignore close errors. */ }
      }
    }
  }

  window.addEventListener("focus", onReturn);
  window.addEventListener("pageshow", onReturn);
})();
