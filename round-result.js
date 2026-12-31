(() => {
  "use strict";

  const markerClass = "pm-local-round-estimate";
  const duplicateClass = "pm-local-duplicate-round";
  const storageKey = "pm-local-round-prices-v1";
  const openStorageKey = "pm-local-round-opens-v1";
  const templateStorageKey = "pm-local-price-templates-v1";
  const results = new Map();
  const openPrices = new Map();
  const seriesTemplates = new Map();
  const attemptedHtml = new Set();
  const nextRequestAtByKey = new Map();
  let sourceCache = null;
  let pendingKey = null;
  let rateLimitUntil = 0;
  let rateLimitStrikes = 0;
  let scheduled = false;

  function round(url) {
    const match = url.pathname.match(/\/event\/([a-z0-9]+)-updown-(5m|15m)-(\d+)\/?$/i);
    if (!match) return null;
    const start = Number(match[3]);
    const duration = match[2] === "5m" ? 300 : 900;
    return { symbol: match[1].toUpperCase(), series: `${match[1]}-${match[2]}`,
      start, end: start + duration };
  }

  function isOfficialCircle(anchor) {
    return Array.from(anchor.classList).some((name) => /^bg-pk-(green|red)-\d+(?:\/\d+)?$/.test(name));
  }

  function clearDuplicates() {
    for (const element of document.querySelectorAll(`.${duplicateClass}`)) {
      element.classList.remove(duplicateClass);
    }
  }

  function syncDuplicates(bar, current) {
    const links = Array.from(bar.querySelectorAll("a[href]"))
      .filter((anchor) => !anchor.closest("#price-chart-container, #pm-local-recent-circles, #pm-local-future-pos-strip, #pm-local-multi-trade"))
      .map((anchor) => ({ anchor, url: new URL(anchor.href), info: round(new URL(anchor.href)) }))
      .filter(({ url, info }) => url.origin === location.origin && info?.series === current.series);
    const officialStarts = new Set(
      links
        .filter(({ anchor }) => isOfficialCircle(anchor) && anchor.getClientRects().length > 0)
        .map(({ info }) => info.start),
    );
    const recentBox = bar.querySelector("#pm-local-recent-circles");
    if (recentBox) {
      for (const anchor of recentBox.querySelectorAll("a.pm-local-recent-circle[href]")) {
        if (anchor.dataset?.provisional === "true" || anchor.dataset?.direction === "pending") continue;
        if (anchor.getClientRects().length === 0) continue;
        try {
          const parsed = new URL(anchor.href, location.origin);
          const info = parsed.origin === location.origin ? round(parsed) : null;
          if (info?.series === current.series) officialStarts.add(info.start);
        } catch { /* Ignore malformed href. */ }
      }
    }
    const hidden = new Set(
      links
        .filter(({ anchor, info }) => !isOfficialCircle(anchor) &&
          officialStarts.has(info.start) && info.start !== current.start)
        .map(({ anchor }) => anchor),
    );
    for (const element of document.querySelectorAll(`.${duplicateClass}`)) {
      if (!hidden.has(element)) element.classList.remove(duplicateClass);
    }
    for (const element of hidden) {
      if (!element.classList.contains(duplicateClass)) element.classList.add(duplicateClass);
    }
    return { links, officialStarts };
  }

  function parseDollarDisplay(text) {
    const match = String(text || "").trim().match(/^\$[\d,]+(?:\.(\d{1,8}))?$/);
    if (!match) return null;
    const value = price(match[0].replace(/[$,]/g, ""));
    if (value === null) return null;
    const decimals = match[1] ? match[1].length : 0;
    return { value, decimals, halfUlp: 0.5 * Math.pow(10, -decimals) };
  }

  function readTargetPrice(container) {
    if (!container) return null;
    const selector = container.id === "price-chart-container"
      ? "span.text-heading-2xl"
      : "#price-chart-container span.text-heading-2xl";
    for (const node of container.querySelectorAll(selector)) {
      if (!/目标价格|price\s*to\s*beat/i.test(node.parentElement?.textContent || "")) continue;
      const text = (node.querySelector(".pk-animated-label__text") || node).textContent.trim();
      const parsed = parseDollarDisplay(text);
      if (parsed) return parsed;
    }
    return null;
  }

  function templateSeries(url) {
    try {
      const parsed = url instanceof URL ? url : new URL(url, location.href);
      if (parsed.origin !== location.origin || parsed.pathname !== "/api/crypto/crypto-price") return null;
      const symbol = parsed.searchParams.get("symbol");
      const startMs = Date.parse(parsed.searchParams.get("eventStartTime") || "");
      const endMs = Date.parse(parsed.searchParams.get("endDate") || "");
      if (!symbol || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
      const durationSec = Math.round((endMs - startMs) / 1000);
      if (durationSec !== 300 && durationSec !== 900) return null;
      return {
        series: `${symbol.toLowerCase()}-${durationSec === 300 ? "5m" : "15m"}`,
        startSec: Math.round(startMs / 1000),
        endSec: Math.round(endMs / 1000),
        url: new URL(parsed.href),
      };
    } catch {
      return null;
    }
  }

  function rememberTemplate(rawUrl) {
    const parsed = templateSeries(rawUrl);
    if (!parsed) return false;
    const prev = seriesTemplates.get(parsed.series);
    parsed.url.searchParams.sort();
    if (prev && prev.href === parsed.url.href) return false;
    seriesTemplates.set(parsed.series, parsed.url);
    try {
      const obj = {};
      for (const [k, u] of seriesTemplates) obj[k] = u.href;
      localStorage.setItem(templateStorageKey, JSON.stringify(obj));
    } catch { /* Optional template cache. */ }
    return true;
  }

  function rememberOpen(series, start, value, exact = false, decimals = null, halfUlp = 0) {
    const num = price(value);
    if (!series || !Number.isFinite(start) || num === null) return false;
    const key = `${series}:${start}`;
    const prev = openPrices.get(key);
    if (prev && prev.exact && !exact) return false;
    const nextDecimals = exact ? null : decimals;
    const nextHalfUlp = exact ? 0 : (Number.isFinite(halfUlp) ? halfUlp : 0);
    if (prev && prev.value === num && prev.exact === exact &&
        prev.decimals === nextDecimals && prev.halfUlp === nextHalfUlp) return false;
    openPrices.set(key, { value: num, exact, decimals: nextDecimals, halfUlp: nextHalfUlp, at: Date.now() });
    try {
      const recent = Array.from(openPrices).sort((a, b) => b[1].at - a[1].at).slice(0, 30);
      localStorage.setItem(openStorageKey, JSON.stringify(Object.fromEntries(recent)));
    } catch { /* Optional open-price cache. */ }
    return true;
  }

  function isDistinctTarget(close, prevOpen, prevExact, prevDecimals = null, prevHalfUlp = 0) {
    if (!close || prevOpen === null) return false;
    if (prevExact) return Math.abs(close.value - prevOpen) > close.halfUlp;
    if (close.decimals === prevDecimals) return close.value !== prevOpen;
    return close.value !== prevOpen && Math.abs(close.value - prevOpen) > Math.max(close.halfUlp, prevHalfUlp || 0);
  }

  function context() {
    const current = round(new URL(location.href));
    if (!current) {
      clearDuplicates();
      globalThis.pmLocalStreaks?.update(null);
      return null;
    }
    const chart = Array.from(document.querySelectorAll("#price-chart-container"))
      .find((element) => element.getClientRects().length > 0);
    const bar = chart?.parentElement?.parentElement;
    if (!bar?.matches("div.relative.flex.flex-col")) {
      clearDuplicates();
      return null;
    }
    const { links, officialStarts } = syncDuplicates(bar, current);

    const nowMs = Date.now();
    if (current.start * 1000 <= nowMs && nowMs <= current.end * 1000 + 15000) {
      const liveOpen = readTargetPrice(chart);
      if (liveOpen) rememberOpen(current.series, current.start, liveOpen.value, false, liveOpen.decimals, liveOpen.halfUlp);
    }

    // Match the site's actual query, including its TWAP settings. Never
    // substitute spot prices or infer a price source from the coin alone.
    const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
    const cloneFor = (baseUrl, startSec, endSec) => {
      const cloned = new URL(baseUrl);
      cloned.searchParams.set("eventStartTime", iso(startSec));
      cloned.searchParams.set("endDate", iso(endSec));
      cloned.searchParams.sort();
      return cloned;
    };
    let template = (sourceCache?.start === current.start &&
      sourceCache.end === current.end &&
      sourceCache.symbol === current.symbol)
      ? sourceCache.url : null;
    if (!template) {
      const entries = performance.getEntriesByType("resource");
      for (let i = entries.length - 1; i >= 0; i--) {
        const name = entries[i].name;
        if (!name.includes("/api/crypto/crypto-price")) continue;
        try {
          const url = new URL(name, location.href);
          rememberTemplate(url);
          if (url.origin === location.origin &&
              url.pathname === "/api/crypto/crypto-price" &&
              url.searchParams.get("symbol") === current.symbol &&
              Date.parse(url.searchParams.get("eventStartTime")) === current.start * 1000 &&
              Date.parse(url.searchParams.get("endDate")) === current.end * 1000) {
            template = url;
            break;
          }
        } catch { /* Ignore malformed resource URL. */ }
      }
    }
    // A hydrated opening price may not trigger any client-side HTTP request.
    if (!template) {
      const query = Array.from(priceQueries(document)).find(({ queryKey: key }) =>
        key?.[2] === current.symbol && Date.parse(key[3]) === current.start * 1000 &&
        Date.parse(key[5]) === current.end * 1000);
      if (query) {
        const key = query.queryKey;
        template = new URL("/api/crypto/crypto-price", location.origin);
        template.search = new URLSearchParams({ symbol: key[2], eventStartTime: key[3],
          variant: key[4], endDate: key[5], twapEnabled: String(Boolean(key[6])),
          ...(key[6] ? { twapLookbackSeconds: String(key[7]) } : {}) }).toString();
        rememberTemplate(template);
      }
    }
    if (!template && sourceCache?.series === current.series && sourceCache.symbol === current.symbol) {
      template = cloneFor(sourceCache.url, current.start, current.end);
    }
    if (!template && seriesTemplates.has(current.series)) {
      template = cloneFor(seriesTemplates.get(current.series), current.start, current.end);
    }
    if (!template) {
      globalThis.pmLocalStreaks?.update({ current, priceUrl: null, prices: results });
      return null;
    }
    rememberTemplate(template);
    sourceCache = {
      start: current.start,
      end: current.end,
      symbol: current.symbol,
      series: current.series,
      url: template,
    };
    captureEnd(chart, current, template);
    globalThis.pmLocalStreaks?.update({ current, priceUrl: template, prices: results });

    const candidates = links
      .filter(({ anchor, info }) => info.start <= current.start &&
        info.end * 1000 <= Date.now() &&
        !officialStarts.has(info.start) &&
        anchor.getClientRects().length > 0 &&
        // Existing native result circles are already clear; keep them intact.
        !isOfficialCircle(anchor))
      .sort((a, b) => b.info.start - a.info.start)
      .slice(0, 4);
    if (candidates.length === 0) return null;

    let derivedAny = false;
    const items = candidates.map((candidate) => {
      const url = cloneFor(template, candidate.info.start, candidate.info.end);
      if (!results.has(url.href)) {
        const savedOpen = openPrices.get(`${candidate.info.series}:${candidate.info.start}`);
        if (savedOpen) {
          if (candidate.info.end === current.start && current.start * 1000 <= Date.now()) {
            const close = readTargetPrice(bar);
            if (isDistinctTarget(close, savedOpen.value, savedOpen.exact, savedOpen.decimals, savedOpen.halfUlp)) {
              remember(url.href, { openPrice: savedOpen.value, closePrice: close.value }, true);
              derivedAny = true;
            }
          } else {
            const nextOpen = openPrices.get(`${candidate.info.series}:${candidate.info.end}`);
            if (nextOpen && (nextOpen.exact || savedOpen.exact
              ? Math.abs(nextOpen.value - savedOpen.value) > Math.max(nextOpen.halfUlp || 0, savedOpen.halfUlp || 0)
              : nextOpen.value !== savedOpen.value)) {
              remember(url.href, { openPrice: savedOpen.value, closePrice: nextOpen.value }, !(savedOpen.exact && nextOpen.exact));
              derivedAny = true;
            }
          }
        }
      }
      return { bar, candidate, key: url.href, url, current };
    });
    if (derivedAny) {
      globalThis.pmLocalStreaks?.update({ current, priceUrl: template, prices: results });
    }
    return { bar, current, items };
  }

  function lookupOfficialFallback(info) {
    try {
      const duration = info.end - info.start;
      const list = globalThis.pmLocalCoinSwitcher?.getRecentOutcomes?.(info.symbol, info.end, duration, 0);
      if (!Array.isArray(list)) return null;
      const hit = list.find((entry) => entry.start === info.start);
      return hit?.dir === "up" || hit?.dir === "down" ? hit.dir : null;
    } catch {
      return null;
    }
  }

  function price(value) {
    if ((typeof value !== "number" && typeof value !== "string") ||
        (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value))) return null;
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : null;
  }

  function render(state) {
    document.getElementById("pm-local-round-result")?.remove();
    const activeMarkers = new Set();
    const items = state?.items || [];

    for (const item of items) {
      const anchor = item.candidate.anchor;
      const result = results.get(item.key);
      const fallbackDir = result ? null : lookupOfficialFallback(item.candidate.info);
      if (!result && !fallbackDir) continue;

      let marker = anchor.querySelector(`.${markerClass}`);
      if (!marker) {
        marker = document.createElement("span");
        marker.className = markerClass;
        (anchor.querySelector(":scope > div") || anchor).append(marker);
      }
      activeMarkers.add(marker);

      if (result) {
        const signature = `${item.key}:${result.open}:${result.close}:${Boolean(result.approximate)}`;
        if (marker.dataset.signature === signature) continue;
        marker.dataset.signature = signature;
        marker.dataset.direction = result.direction;
        marker.textContent = result.direction === "up" ? "↑" : "↓";
        marker.setAttribute("aria-label", `按价格暂判 ${result.direction.toUpperCase()}，非官方结果`);
        marker.title = `目标价：${result.open}\n结束价：${result.close}\n` +
          (result.approximate ? "当前为价格暂判；原站价格数据更新后自动校正。\n" : "") +
          "按价格暂判，非官方结算；官方方向出现后自动移除。";
      } else {
        const signature = `${item.key}:past:${fallbackDir}`;
        if (marker.dataset.signature === signature) continue;
        marker.dataset.signature = signature;
        marker.dataset.direction = fallbackDir;
        marker.textContent = fallbackDir === "up" ? "↑" : "↓";
        marker.setAttribute("aria-label", `历史接口结果 ${fallbackDir.toUpperCase()}`);
        marker.title = "来自历史结果接口（等待页面圆点刷新）。";
      }
    }

    for (const element of document.querySelectorAll(`.${markerClass}`)) {
      if (!activeMarkers.has(element)) element.remove();
    }
  }

  function loadSaved() {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "{}");
      for (const [key, value] of Object.entries(saved)) {
        if (price(value?.open) === null || price(value?.close) === null ||
            !Number.isFinite(value.at) || value.at > Date.now() ||
            Date.now() - value.at > 86400000) continue;
        const existing = results.get(key);
        if (!existing || (existing.approximate && !value.approximate)) {
          results.set(key, { ...value, direction: value.close >= value.open ? "up" : "down" });
        }
        const parsed = templateSeries(key);
        if (parsed) {
          if (!seriesTemplates.has(parsed.series)) seriesTemplates.set(parsed.series, parsed.url);
          rememberOpen(parsed.series, parsed.startSec, value.open, !value.approximate);
          rememberOpen(parsed.series, parsed.endSec, value.close, !value.approximate);
        }
      }
    } catch { /* Public price caching is optional; other site storage is untouched. */ }
    try {
      const savedOpens = JSON.parse(localStorage.getItem(openStorageKey) || "{}");
      for (const [key, entry] of Object.entries(savedOpens)) {
        if (price(entry?.value) === null || !Number.isFinite(entry?.at) ||
            entry.at > Date.now() || Date.now() - entry.at > 86400000) continue;
        const prev = openPrices.get(key);
        if (!prev || (!prev.exact && entry.exact)) {
          openPrices.set(key, {
            value: price(entry.value),
            exact: Boolean(entry.exact),
            decimals: Number.isInteger(entry.decimals) ? entry.decimals : null,
            halfUlp: Number.isFinite(entry.halfUlp) ? entry.halfUlp : 0,
            at: entry.at,
          });
        }
      }
    } catch { /* Optional open-price cache. */ }
    try {
      const savedTemplates = JSON.parse(localStorage.getItem(templateStorageKey) || "{}");
      for (const [series, rawUrl] of Object.entries(savedTemplates)) {
        const parsed = templateSeries(rawUrl);
        if (parsed && parsed.series === series) {
          parsed.url.searchParams.sort();
          seriesTemplates.set(series, parsed.url);
        }
      }
    } catch { /* Optional template cache. */ }
  }

  function remember(key, data, approximate = false) {
    const open = price(data?.openPrice);
    const close = price(data?.closePrice);
    if (open === null || close === null) return false;
    if (approximate && results.has(key) && !results.get(key).approximate) return true;
    results.set(key, { open, close, approximate, at: Date.now(), direction: close >= open ? "up" : "down" });
    const parsed = templateSeries(key);
    if (parsed) {
      rememberOpen(parsed.series, parsed.startSec, open, !approximate);
      rememberOpen(parsed.series, parsed.endSec, close, !approximate);
    }
    try {
      const recent = Array.from(results).sort((a, b) => b[1].at - a[1].at).slice(0, 20);
      localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(recent)));
    } catch { /* Continue without persistence if site storage is unavailable. */ }
    return true;
  }

  function captureEnd(chart, current, template) {
    // Retain the actual ended page's displayed values across a full reload.
    // Never sample an active round or a historical page showing a live feed.
    const elapsed = Date.now() - current.end * 1000;
    if (elapsed < 0 || elapsed > 10000) return;
    const values = Array.from(chart.querySelectorAll("span.text-heading-2xl"))
      .map((element) => (element.querySelector(".pk-animated-label__text") || element).textContent.trim())
      .map((text) => parseDollarDisplay(text)?.value ?? null)
      .filter((num) => num !== null);
    // Rounded equal displays cannot establish the raw direction safely.
    if (values.length !== 2 || values[0] === values[1]) return;
    const url = new URL(template);
    url.searchParams.set("eventStartTime", new Date(current.start * 1000).toISOString().replace(".000Z", "Z"));
    url.searchParams.set("endDate", new Date(current.end * 1000).toISOString().replace(".000Z", "Z"));
    url.searchParams.sort();
    if (results.has(url.href)) return;
    remember(url.href, { openPrice: values[0], closePrice: values[1] }, true);
  }

  // The ended event's server snapshot can already contain both chart prices
  // while the separately cached price API still reports an incomplete window.
  // Parse data only: never execute scripts from the fetched event page.
  function* priceQueries(doc) {
    const stream = Array.from(doc.scripts).map((script) => {
      const match = script.textContent.trim().match(/^self\.__next_f\.push\(([\s\S]*)\);?$/);
      if (!match) return "";
      try {
        const chunk = JSON.parse(match[1]);
        return typeof chunk[1] === "string" ? chunk[1] : "";
      } catch { return ""; }
    }).join("");
    let position = 0;
    while ((position = stream.indexOf('"queryKey":["crypto-prices","price",', position)) !== -1) {
      const start = stream.lastIndexOf('{"dehydratedAt":', position);
      position += 1;
      if (start === -1) continue;
      let depth = 0, quoted = false, escaped = false;
      for (let end = start; end < stream.length; end++) {
        const char = stream[end];
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === "\\") escaped = true;
          else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if (char === "{" || char === "[") depth++;
        else if ((char === "}" || char === "]") && --depth === 0) {
          try {
            const query = JSON.parse(stream.slice(start, end + 1));
            yield query;
          } catch { /* Ignore incomplete or unrelated serialized records. */ }
          break;
        }
      }
    }
  }

  function matchesPriceQuery(query, info, state) {
    const params = state.url.searchParams;
    const key = query.queryKey;
    return key?.[2] === state.current.symbol &&
          Date.parse(key[3]) === info.start * 1000 &&
          key[4] === params.get("variant") &&
          Date.parse(key[5]) === info.end * 1000 &&
          Boolean(key[6]) === (params.get("twapEnabled") === "true") &&
          (!key[6] || Number(key[7]) === Number(params.get("twapLookbackSeconds"))) &&
          query.state?.status === "success" &&
          query.state.dataUpdatedAt >= info.start * 1000;
  }

  function boundaryPrices(item, previousOpen, previousExact = true) {
    if (price(previousOpen) === null) return null;
    if (item.candidate.info.end === item.current.start && item.current.start * 1000 <= Date.now()) {
      const opening = Array.from(priceQueries(document))
        .find((query) => matchesPriceQuery(query, item.current, item));
      let close = price(opening?.state.data?.openPrice);
      if (close === null) {
        // Client-side navigation may leave only the original page's hydration.
        // Read the labelled opening target, never the moving current price.
        const closeDisplay = readTargetPrice(item.bar);
        if (!isDistinctTarget(closeDisplay, previousOpen, previousExact)) return null;
        close = closeDisplay.value;
      }
      return { openPrice: previousOpen, closePrice: close, provisional: true };
    }
    const nextOpen = openPrices.get(`${item.candidate.info.series}:${item.candidate.info.end}`);
    if (nextOpen && (nextOpen.exact || previousExact
      ? Math.abs(nextOpen.value - previousOpen) > (nextOpen.halfUlp || 0)
      : nextOpen.value !== previousOpen)) {
      return { openPrice: previousOpen, closePrice: nextOpen.value, provisional: true };
    }
    return null;
  }

  function chartSnapshot(html, state) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const previous = Array.from(priceQueries(doc))
      .find((query) => matchesPriceQuery(query, state.candidate.info, state));
    if (previous) {
      const query = previous;
      if (query.state.dataUpdatedAt >= state.candidate.info.end * 1000 &&
          price(query.state.data?.openPrice) !== null &&
          price(query.state.data?.closePrice) !== null) return query.state.data;
    }
    // Adjacent windows share the exact boundary timestamp. With the same
    // price stream, variant and TWAP window, the new opening target is also
    // the prior closing boundary price. This is a provisional calculation,
    // never the new window's moving current price or an official outcome.
    return boundaryPrices(state, price(previous?.state.data?.openPrice));
  }

  async function read(url, type) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(url, { cache: "no-store", signal: controller.signal });
      return { status: response.status, data: response.ok ? await response[type]() : null };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function tryPastResultsFallback(item) {
    // Legacy ?symbol=...&variant=... endpoint returns HTTP 400 on several altcoins (e.g. BNB);
    // keep it for BTC only while altcoins use lookupOfficialFallback via includeOutcomesBySlug.
    if (item.current.symbol !== "BTC" || results.has(item.key)) return false;
    const params = item.url.searchParams;
    const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
    const fbUrl = new URL("/api/past-results", location.origin);
    const search = new URLSearchParams({
      symbol: item.current.symbol,
      variant: params.get("variant") || "fiveminute",
      assetType: "crypto",
      currentEventStartTime: iso(item.current.start),
      count: "4",
      endDate: iso(item.current.end),
      twapEnabled: params.get("twapEnabled") || "false",
    });
    if (params.get("twapEnabled") === "true" && params.get("twapLookbackSeconds")) {
      search.set("twapLookbackSeconds", params.get("twapLookbackSeconds"));
    }
    fbUrl.search = search.toString();
    try {
      const res = await read(fbUrl, "json");
      if (res.status !== 200 || res.data?.status !== "success") return false;
      const rows = Array.isArray(res.data?.data?.results) ? res.data.data.results : [];
      const candStartMs = item.candidate.info.start * 1000;
      let resolved = false;
      for (const row of rows) {
        const startMs = Date.parse(row?.startTime || "");
        const endMs = Date.parse(row?.endTime || "");
        const itemOpen = price(row?.openPrice);
        const itemClose = price(row?.closePrice);
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && itemOpen !== null) {
          const startSec = Math.round(startMs / 1000);
          const endSec = Math.round(endMs / 1000);
          rememberOpen(item.candidate.info.series, startSec, itemOpen, true);
          if (itemClose !== null) {
            rememberOpen(item.candidate.info.series, endSec, itemClose, true);
            const rowUrl = new URL(item.url);
            rowUrl.searchParams.set("eventStartTime", iso(startSec));
            rowUrl.searchParams.set("endDate", iso(endSec));
            rowUrl.searchParams.sort();
            if (remember(rowUrl.href, { openPrice: itemOpen, closePrice: itemClose }, false)) {
              if (startMs === candStartMs) resolved = true;
            }
          }
        }
        if (endMs === candStartMs && itemClose !== null) {
          rememberOpen(item.candidate.info.series, item.candidate.info.start, itemClose, true);
          const boundary = boundaryPrices(item, itemClose, true);
          if (boundary && remember(item.key, boundary, true)) resolved = true;
        }
        if (startMs === candStartMs && itemOpen !== null && itemClose === null) {
          const boundary = boundaryPrices(item, itemOpen, true);
          if (boundary && remember(item.key, boundary, true)) resolved = true;
        }
      }
      if (resolved) render(context());
      return resolved;
    } catch {
      return false;
    }
  }

  function pickNextItemToFetch(state, now) {
    const items = state?.items || [];
    // Prioritize candidates that have NO result yet before re-confirming approximate ones.
    const missing = items.find((item) =>
      !results.has(item.key) && now >= (nextRequestAtByKey.get(item.key) || 0));
    if (missing) return missing;
    return items.find((item) => {
      const existing = results.get(item.key);
      return existing?.approximate && now >= (nextRequestAtByKey.get(item.key) || 0);
    }) || null;
  }

  async function sync() {
    scheduled = false;
    const state = context();
    render(state);
    const now = Date.now();
    if (!state || document.hidden || pendingKey || now < rateLimitUntil) return;
    const target = pickNextItemToFetch(state, now);
    if (!target) return;

    pendingKey = target.key;
    let sawRateLimit = false;
    try {
      let hasApiOpen = false;
      try {
        const res = await read(target.url, "json");
        if (res.status === 429) {
          sawRateLimit = true;
          rateLimitStrikes++;
          rateLimitUntil = Date.now() + Math.min(15000, 5000 * rateLimitStrikes);
          await tryPastResultsFallback(target);
          return;
        }
        rateLimitStrikes = 0;
        const data = res.data;
        const apiOpen = price(data?.openPrice);
        if (apiOpen !== null) {
          hasApiOpen = true;
          rememberOpen(target.candidate.info.series, target.candidate.info.start, apiOpen, true);
        }
        const provisional = data?.completed !== true || data.incomplete !== false;
        if (remember(target.key, data, provisional)) {
          if (!provisional) return;
          render(context());
        }
        // The prior opening target is already in this compact API response.
        // Do not wait for a historical HTML request to retrieve it a second time.
        const boundary = boundaryPrices(target, apiOpen, true);
        if (boundary) {
          remember(target.key, boundary, true);
          return;
        }
      } catch { /* Try the ended event's own chart snapshot next. */ }
      if (!sawRateLimit && !hasApiOpen && !attemptedHtml.has(target.key)) {
        attemptedHtml.add(target.key);
        if (attemptedHtml.size > 30) {
          const first = attemptedHtml.values().next().value;
          attemptedHtml.delete(first);
        }
        const htmlRes = await read(target.candidate.url, "text");
        if (htmlRes.status === 429) {
          sawRateLimit = true;
          rateLimitStrikes++;
          rateLimitUntil = Date.now() + Math.min(15000, 5000 * rateLimitStrikes);
          return;
        }
        if (htmlRes.data) {
          const data = chartSnapshot(htmlRes.data, target);
          if (data) remember(target.key, data, data.provisional === true);
        }
      }
    } catch {
      // Never invent a direction when neither price source is ready.
    } finally {
      pendingKey = null;
      if (!sawRateLimit) {
        nextRequestAtByKey.set(target.key, Date.now() + (results.has(target.key) ? 10000 : 5000));
        if (nextRequestAtByKey.size > 40) {
          const oldest = nextRequestAtByKey.keys().next().value;
          nextRequestAtByKey.delete(oldest);
        }
      }
      schedule(true);
    }
  }

  let scheduleTimer = null;
  function schedule(immediate = false) {
    if (immediate) {
      if (scheduleTimer !== null) {
        clearTimeout(scheduleTimer);
        scheduleTimer = null;
      }
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(sync);
      return;
    }
    if (scheduled || scheduleTimer !== null) return;
    scheduleTimer = setTimeout(() => {
      scheduleTimer = null;
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(sync);
    }, 400);
  }

  function start() {
    loadSaved();
    try {
      if (typeof PerformanceObserver === "function") {
        new PerformanceObserver((list) => {
          let updated = false;
          for (const entry of list.getEntries()) {
            if (typeof entry?.name === "string" && entry.name.includes("/api/crypto/crypto-price")) {
              if (rememberTemplate(entry.name)) updated = true;
            }
          }
          if (updated) schedule(false);
        }).observe({ type: "resource", buffered: true });
      }
    } catch { /* Fallback to performance.getEntriesByType and localStorage. */ }
    new MutationObserver((changes) => {
      const relevant = changes.some((change) => {
        if (change.addedNodes.length === 0 && change.removedNodes.length === 0) return false;
        const el = change.target instanceof Element ? change.target : change.target.parentElement;
        if (!el) return true;
        if (el.closest(`#trade-widget, #pm-local-streak-stats, #pm-local-coin-switcher, #pm-local-recent-circles, #pm-local-past-menu, #pm-local-current-streak, #pm-local-future-pos-strip, #pm-local-multi-trade, #pm-local-toast-stack, .pm-local-pos-badge, .pm-local-menu-pos-badge, .pm-local-coin-pos-dot, .${markerClass}`)) return false;
        return true;
      });
      if (relevant) schedule(false);
    }).observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener("popstate", () => schedule(true));
    window.addEventListener("resize", () => schedule(false));
    window.addEventListener("storage", (event) => {
      if (event.key === storageKey || event.key === openStorageKey || event.key === templateStorageKey) {
        loadSaved();
        schedule(true);
      }
    });
    document.addEventListener("visibilitychange", () => schedule(true));
    setInterval(() => schedule(false), 2000);
    schedule(true);
  }

  globalThis.pmLocalSyncDuplicates = () => schedule(true);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
