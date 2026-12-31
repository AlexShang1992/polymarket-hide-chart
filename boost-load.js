(() => {
  "use strict";

  if (window.__pmLocalBoostLoadInstalled) return;
  window.__pmLocalBoostLoadInstalled = true;

  const BOOST_SCRIPT_RE = /\/cdn-cgi\/challenge-platform\/scripts\/precursor\/|\/_next\/static\//i;
  const CONNECT_LIVE_RE = /^https:\/\/connect-live\.polymarket\.com\//i;
  const isEmbedFrame = window.top !== window && window.location.hash.includes("pm-local-widget-embed");

  // Inside embedded trade-card iframes ONLY, short-circuit endpoints belonging solely to hidden sections
  // (comments, related perpetuals, deposit onramp, view counters) so each iframe loads far fewer resources.
  // Never intercept auth, CLOB, wallet, balance, positions, Cloudflare, geoblock, or event market endpoints.
  const EMBED_SKIP_RULES = [
    { re: /^https:\/\/gamma-api\.polymarket\.com\/comments\b/i, body: "[]" },
    { re: /^https:\/\/api\.perpetuals\.polymarket\.com\//i, body: "{}" },
    { re: /^https:\/\/data-api\.fun\.xyz\//i, body: "{}" },
    { re: /^https:\/\/(?:www\.)?polymarket\.com\/(?:api\/)?internal\/view\/events\b/i, body: "{}" },
  ];

  function matchEmbedSkip(urlStr) {
    if (!isEmbedFrame || !urlStr) return null;
    for (const rule of EMBED_SKIP_RULES) {
      if (rule.re.test(urlStr)) return rule.body;
    }
    return null;
  }

  function extractUrl(input) {
    if (typeof input === "string") return input;
    if (typeof URL !== "undefined" && input instanceof URL) return input.href;
    if (typeof Request !== "undefined" && input instanceof Request) return input.url;
    return "";
  }

  function maybeBoostScript(node) {
    try {
      if (!node || node.nodeType !== 1 || node.tagName !== "SCRIPT") return;
      const src = (typeof node.getAttribute === "function" && node.getAttribute("src")) || node.src || "";
      if (!src || !BOOST_SCRIPT_RE.test(src)) return;
      const current = node.fetchPriority;
      if (!current || current === "auto" || current === "low") {
        node.fetchPriority = "high";
        if (typeof node.setAttribute === "function") {
          node.setAttribute("fetchpriority", "high");
        }
      }
    } catch { /* Never interfere with page DOM insertion. */ }
  }

  function wrapSingleNode(proto, methodName) {
    if (!proto || typeof proto[methodName] !== "function") return;
    const orig = proto[methodName];
    proto[methodName] = function (node) {
      maybeBoostScript(node);
      return orig.apply(this, arguments);
    };
  }

  function wrapVariadicNodes(proto, methodName) {
    if (!proto || typeof proto[methodName] !== "function") return;
    const orig = proto[methodName];
    proto[methodName] = function () {
      for (let i = 0; i < arguments.length; i++) {
        maybeBoostScript(arguments[i]);
      }
      return orig.apply(this, arguments);
    };
  }

  wrapSingleNode(typeof Node !== "undefined" ? Node.prototype : null, "appendChild");
  wrapSingleNode(typeof Node !== "undefined" ? Node.prototype : null, "insertBefore");
  wrapVariadicNodes(typeof Element !== "undefined" ? Element.prototype : null, "append");
  wrapVariadicNodes(typeof Element !== "undefined" ? Element.prototype : null, "prepend");

  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        const urlStr = extractUrl(input);
        const skipBody = matchEmbedSkip(urlStr);
        if (skipBody !== null) {
          return Promise.resolve(new Response(skipBody, {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
          }));
        }
        if (urlStr && CONNECT_LIVE_RE.test(urlStr)) {
          if (!init) {
            return origFetch.call(this, input, { priority: "low" });
          }
          if (typeof init === "object" && !("priority" in init)) {
            return origFetch.call(this, input, Object.assign({}, init, { priority: "low" }));
          }
        }
      } catch { /* Fall through to unmodified fetch. */ }
      return origFetch.apply(this, arguments);
    };
  }

  if (isEmbedFrame && typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        const full = typeof url === "string" ? new URL(url, window.location.href).href : String(url || "");
        this.__pmEmbedSkipBody = matchEmbedSkip(full);
      } catch {
        this.__pmEmbedSkipBody = null;
      }
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const skipBody = this.__pmEmbedSkipBody;
      if (skipBody !== null && skipBody !== undefined) {
        const xhr = this;
        queueMicrotask(() => {
          try {
            const responseVal = xhr.responseType === "json" ? JSON.parse(skipBody) : skipBody;
            Object.defineProperty(xhr, "readyState", { configurable: true, get: () => 4 });
            Object.defineProperty(xhr, "status", { configurable: true, get: () => 200 });
            Object.defineProperty(xhr, "statusText", { configurable: true, get: () => "OK" });
            Object.defineProperty(xhr, "responseText", { configurable: true, get: () => skipBody });
            Object.defineProperty(xhr, "response", { configurable: true, get: () => responseVal });
            xhr.dispatchEvent(new Event("readystatechange"));
            xhr.dispatchEvent(new Event("load"));
            xhr.dispatchEvent(new Event("loadend"));
          } catch { /* Ignore synthetic XHR delivery failure. */ }
        });
        return;
      }
      return origSend.apply(this, arguments);
    };
  }
})();
