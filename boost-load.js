(() => {
  "use strict";

  if (window.__pmLocalBoostLoadInstalled) return;
  window.__pmLocalBoostLoadInstalled = true;

  const BOOST_SCRIPT_RE = /\/cdn-cgi\/challenge-platform\/scripts\/precursor\/|\/_next\/static\//i;
  const CONNECT_LIVE_RE = /^https:\/\/connect-live\.polymarket\.com\//i;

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
        let urlStr = "";
        if (typeof input === "string") {
          urlStr = input;
        } else if (typeof URL !== "undefined" && input instanceof URL) {
          urlStr = input.href;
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
})();
