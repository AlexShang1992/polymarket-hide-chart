(() => {
  "use strict";

  // Run in MAIN world at document_start on Binance BTC_USDT trade pages.
  // Binance blocks stream.binance.com / bstream.binance.com with HTTP 451 on HK/US IPs,
  // and blocks direct page WebSockets to data-stream.binance.vision via connect-src CSP.
  // Bridge public spot market streams through the extension's background service worker
  // to Binance's official unrestricted mirror: wss://data-stream.binance.vision.
  const NativeWebSocket = window.WebSocket;
  if (typeof NativeWebSocket !== "function") return;

  const PUBLIC_STREAM_RE = /^wss:\/\/(?:stream|bstream)\.binance\.com(?::\d+)?(\/(?:stream|ws)(?:\/[^?]*)?(?:\?.*)?)$/i;
  const sockets = new Map();
  const nativePublicSockets = new Set();
  let nextId = 1;
  let bridgedCount = 0;
  let messageCount = 0;
  let lastMessageAt = 0;
  let lastUrl = null;

  function readMirrorEnabled() {
    const attr = document.documentElement?.dataset?.pmLocalBnMirror;
    if (attr === "0") return false;
    if (attr === "1") return true;
    try {
      if (window.localStorage?.getItem("pm-local-bn-mirror") === "0") return false;
    } catch { /* Ignore storage restrictions. */ }
    return true;
  }

  let mirrorEnabled = readMirrorEnabled();

  function toMirrorUrl(rawUrl) {
    const match = String(rawUrl || "").match(PUBLIC_STREAM_RE);
    if (!match) return null;
    return `wss://data-stream.binance.vision${match[1]}`;
  }

  class BridgedWebSocket extends EventTarget {
    constructor(originalUrl, mirrorUrl) {
      super();
      this._id = nextId++;
      this.url = String(originalUrl);
      this.readyState = 0; // CONNECTING
      this.bufferedAmount = 0;
      this.extensions = "";
      this.protocol = "";
      this.binaryType = "blob";
      this._onopen = null;
      this._onmessage = null;
      this._onerror = null;
      this._onclose = null;

      sockets.set(this._id, this);
      bridgedCount += 1;
      lastUrl = mirrorUrl;

      window.postMessage(
        { __pmBnWs: "c2b", action: "open", id: this._id, url: mirrorUrl },
        window.location.origin,
      );
    }

    get onopen() { return this._onopen; }
    set onopen(fn) { this._onopen = typeof fn === "function" ? fn : null; }
    get onmessage() { return this._onmessage; }
    set onmessage(fn) { this._onmessage = typeof fn === "function" ? fn : null; }
    get onerror() { return this._onerror; }
    set onerror(fn) { this._onerror = typeof fn === "function" ? fn : null; }
    get onclose() { return this._onclose; }
    set onclose(fn) { this._onclose = typeof fn === "function" ? fn : null; }

    send(data) {
      if (this.readyState === 0) {
        throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", "InvalidStateError");
      }
      if (this.readyState !== 1) return;
      window.postMessage(
        { __pmBnWs: "c2b", action: "send", id: this._id, data: String(data) },
        window.location.origin,
      );
    }

    close(code = 1000, reason = "") {
      if (this.readyState === 2 || this.readyState === 3) return;
      this.readyState = 2; // CLOSING
      window.postMessage(
        { __pmBnWs: "c2b", action: "close", id: this._id, code, reason: String(reason || "") },
        window.location.origin,
      );
    }

    _emit(type, event) {
      const handler = this[`_on${type}`];
      if (handler) {
        try {
          handler.call(this, event);
        } catch { /* Match browser handler isolation. */ }
      }
      this.dispatchEvent(event);
    }
  }

  BridgedWebSocket.CONNECTING = 0;
  BridgedWebSocket.OPEN = 1;
  BridgedWebSocket.CLOSING = 2;
  BridgedWebSocket.CLOSED = 3;
  BridgedWebSocket.prototype.CONNECTING = 0;
  BridgedWebSocket.prototype.OPEN = 1;
  BridgedWebSocket.prototype.CLOSING = 2;
  BridgedWebSocket.prototype.CLOSED = 3;

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.__pmBnWs !== "b2c") return;
    const sock = sockets.get(msg.id);
    if (!sock) return;

    if (msg.type === "open") {
      if (sock.readyState !== 0) return;
      sock.readyState = 1;
      sock._emit("open", new Event("open"));
    } else if (msg.type === "message") {
      if (sock.readyState !== 1) return;
      messageCount += 1;
      lastMessageAt = Date.now();
      sock._emit("message", new MessageEvent("message", { data: msg.data, origin: "wss://data-stream.binance.vision" }));
    } else if (msg.type === "error") {
      sock._emit("error", new Event("error"));
    } else if (msg.type === "close") {
      if (sock.readyState === 3) return;
      sock.readyState = 3;
      sockets.delete(msg.id);
      const closeEv = typeof CloseEvent === "function"
        ? new CloseEvent("close", {
          code: msg.code ?? 1006,
          reason: msg.reason ?? "",
          wasClean: Boolean(msg.wasClean),
        })
        : Object.assign(new Event("close"), {
          code: msg.code ?? 1006,
          reason: msg.reason ?? "",
          wasClean: Boolean(msg.wasClean),
        });
      sock._emit("close", closeEv);
    }
  });

  window.addEventListener("pm-local-bn-mirror-change", () => {
    const next = readMirrorEnabled();
    if (next === mirrorEnabled) return;
    mirrorEnabled = next;
    if (!mirrorEnabled) {
      for (const sock of Array.from(sockets.values())) {
        try { sock.close(4000, "mirror-disabled"); } catch { /* Ignore close error. */ }
      }
    } else {
      for (const sock of Array.from(nativePublicSockets)) {
        try { sock.close(4000, "mirror-enabled"); } catch { /* Ignore close error. */ }
      }
    }
  });

  try {
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args, newTarget) {
        const mirrorUrl = toMirrorUrl(args[0]);
        if (mirrorUrl && mirrorEnabled) {
          return new BridgedWebSocket(args[0], mirrorUrl);
        }
        const sock = Reflect.construct(target, args, newTarget);
        if (mirrorUrl) {
          nativePublicSockets.add(sock);
          try {
            sock.addEventListener("close", () => nativePublicSockets.delete(sock), { once: true });
          } catch { /* Ignore if non-standard socket. */ }
        }
        return sock;
      },
    });
  } catch { /* Leave native WebSocket intact if non-writable. */ }

  try {
    Object.defineProperty(window, "__pmBinanceWsDebug", {
      configurable: true,
      get() {
        let openCount = 0;
        for (const s of sockets.values()) {
          if (s.readyState === 1) openCount += 1;
        }
        return {
          mirrorEnabled,
          bridgedCount,
          activeCount: sockets.size,
          nativePublicCount: nativePublicSockets.size,
          openCount,
          messageCount,
          lastMessageAgoMs: lastMessageAt ? Date.now() - lastMessageAt : null,
          lastUrl,
        };
      },
    });
  } catch { /* Debug getter is optional. */ }
})();
