(() => {
  "use strict";

  const panelId = "pm-local-streak-stats";
  const recentCirclesId = "pm-local-recent-circles";
  const cacheKey = "pm-local-streak-history-v1";
  const windows = [["2小时", 7200], ["6小时", 21600], ["24小时", 86400], ["72小时", 259200], ["7天", 604800]];
  const historySeconds = windows[windows.length - 1][1];
  let active = null;
  let pending = false;
  let scheduled = false;

  function positive(value) {
    if ((typeof value !== "number" && typeof value !== "string") ||
        (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value))) return null;
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : null;
  }

  function summarize(rows, slot, duration, seconds) {
    const summary = { up: 0, down: 0, alt: 0, missing: 0, provisional: 0, known: 0 };
    let lastDirection = null;
    let run = 0;
    let altRun = 0;
    // Iterate expected slots, so a missing round always breaks a run. Never
    // include slot itself: it is the currently running round.
    for (let start = slot - seconds; start < slot; start += duration) {
      const row = rows.get(start);
      if (!row || !["up", "down"].includes(row.direction)) {
        summary.missing++;
        lastDirection = null;
        run = 0;
        altRun = 0;
        continue;
      }
      summary.known++;
      if (row.provisional) summary.provisional++;
      run = lastDirection === row.direction ? run + 1 : 1;
      altRun = lastDirection && lastDirection !== row.direction ? altRun + 1 : 1;
      lastDirection = row.direction;
      summary[row.direction] = Math.max(summary[row.direction], run);
      if (altRun >= 2) {
        summary.alt = Math.max(summary.alt, altRun);
      }
    }
    return summary;
  }

  function findVisibleBar() {
    const chart = Array.from(document.querySelectorAll("#price-chart-container"))
      .find((element) => element.getClientRects().length > 0);
    const bar = chart?.parentElement?.parentElement;
    return bar?.matches("div.relative.flex.flex-col") ? bar : null;
  }

  function hasNativeOfficialCircles(bar) {
    return Array.from(bar.querySelectorAll("a[href]")).some((anchor) =>
      !anchor.closest("#price-chart-container") &&
      !anchor.closest(`#${recentCirclesId}`) &&
      !anchor.closest("#pm-local-future-pos-strip") &&
      !anchor.closest("#pm-local-multi-trade") &&
      Array.from(anchor.classList).some((name) => /^bg-pk-(green|red)-\d+(?:\/\d+)?$/.test(name)) &&
      anchor.getClientRects().length > 0,
    );
  }

  function findPastButton(bar) {
    return bar.querySelector('button[aria-label="View past events"]') ||
      Array.from(bar.querySelectorAll("button")).find((btn) => /^\s*(过去|Past)\s*$/i.test(btn.textContent || "")) ||
      null;
  }

  function formatHHMM(seconds) {
    const d = new Date(seconds * 1000);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function createTriangleSvg(direction) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS ? document.createElementNS(ns, "svg") : document.createElement("svg");
    svg.setAttribute("viewBox", "0 0 10 10");
    svg.setAttribute("aria-hidden", "true");
    const poly = document.createElementNS ? document.createElementNS(ns, "polygon") : document.createElement("polygon");
    poly.setAttribute("points", direction === "up" ? "5,1.5 9,8 1,8" : "1,2 9,2 5,8.5");
    svg.append(poly);
    return svg;
  }

  function renderRecentCircles(state) {
    const existing = document.getElementById(recentCirclesId);
    if (!state) {
      existing?.remove();
      return;
    }
    const bar = findVisibleBar();
    if (!bar) return;

    if (hasNativeOfficialCircles(bar)) {
      existing?.remove();
      return;
    }

    const pastBtn = findPastButton(bar);
    if (!pastBtn?.parentElement) return;

    const periodSlug = state.duration === 300 ? "5m" : "15m";
    const visiblePillStarts = new Set();
    for (const anchor of bar.querySelectorAll("a[href]")) {
      if (anchor.closest("#price-chart-container") || anchor.closest(`#${recentCirclesId}`) || anchor.closest("#pm-local-future-pos-strip") || anchor.closest("#pm-local-multi-trade")) continue;
      if (anchor.getClientRects().length === 0) continue;
      try {
        const parsed = new URL(anchor.href, location.origin);
        const m = parsed.pathname.match(/\/event\/([a-z0-9]+)-updown-(5m|15m)-(\d+)\/?$/i);
        if (m && m[1].toLowerCase() === state.coinSlug && m[2].toLowerCase() === periodSlug) {
          visiblePillStarts.add(Number(m[3]));
        }
      } catch { /* Ignore malformed href. */ }
    }

    const items = [];
    for (let i = 4; i >= 1; i--) {
      const start = state.slot - i * state.duration;
      const row = state.rows.get(start);
      if (!row || (row.direction !== "up" && row.direction !== "down")) continue;
      if (row.provisional && visiblePillStarts.has(start)) continue;
      items.push({ start, direction: row.direction, provisional: Boolean(row.provisional) });
    }

    if (items.length === 0) {
      existing?.remove();
      globalThis.pmLocalSyncDuplicates?.();
      return;
    }

    let box = existing;
    if (!box) {
      box = document.createElement("div");
      box.id = recentCirclesId;
      box.setAttribute("role", "group");
      box.setAttribute("aria-label", "近期已结束期次结果");
    }
    if (pastBtn.nextElementSibling !== box) {
      pastBtn.after(box);
    }

    const signature = JSON.stringify([state.key, items]);
    if (box.dataset.signature === signature && box.childElementCount === items.length) return;
    box.dataset.signature = signature;
    box.replaceChildren();

    const langMatch = location.pathname.match(/^(\/[a-z]{2}(?:-[a-z]{2})?)(?=\/event\/)/i);
    const langPrefix = langMatch ? langMatch[1] : "";

    for (const item of items) {
      const link = document.createElement("a");
      link.className = "pm-local-recent-circle";
      link.dataset.direction = item.direction;
      link.dataset.start = String(item.start);
      if (item.provisional) link.dataset.provisional = "true";
      link.href = `${langPrefix}/event/${state.coinSlug}-updown-${periodSlug}-${item.start}`;
      const label = `${formatHHMM(item.start)}-${formatHHMM(item.start + state.duration)} ${item.direction.toUpperCase()}${item.provisional ? "（暂判）" : ""}`;
      link.setAttribute("aria-label", `${label}，点击查看该期`);
      link.title = `${label}（点击查看该期）`;
      link.append(createTriangleSvg(item.direction));
      box.append(link);
    }
    globalThis.pmLocalSyncDuplicates?.();
  }

  function render(state) {
    renderRecentCircles(state);
    const toolbar = document.getElementById("pm-local-trend-toolbar");
    let panel = document.getElementById(panelId);
    if (!toolbar || !state) { panel?.remove(); return; }
    if (!panel) {
      panel = document.createElement("div");
      panel.id = panelId;
      panel.setAttribute("role", "group");
      panel.setAttribute("aria-label", "已结束期次最长连续涨跌统计");
    }
    if (panel.parentElement !== toolbar) toolbar.append(panel);
    if (state.renderedRevision === state.revision && panel.childElementCount > 0) return;
    const summaries = windows.map(([, seconds]) => summarize(state.rows, state.slot, state.duration, seconds));
    state.renderedRevision = state.revision;
    const signature = JSON.stringify([state.key, summaries, state.loading, state.error]);
    if (panel.dataset.signature === signature) return;
    panel.dataset.signature = signature;
    panel.dataset.slot = String(state.slot);
    panel.dataset.periodSeconds = String(state.duration);
    panel.replaceChildren();
    const table = document.createElement("table");
    const head = document.createElement("thead");
    const header = document.createElement("tr");
    for (const label of ["时间范围", "连续 UP", "连续 DOWN", "连续震荡"]) {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = label;
      header.append(cell);
    }
    head.append(header);
    const body = document.createElement("tbody");
    for (const [index, [label, seconds]] of windows.entries()) {
      const summary = summaries[index];
      const row = document.createElement("tr");
      row.dataset.hours = String(seconds / 3600);
      row.dataset.up = String(summary.up);
      row.dataset.down = String(summary.down);
      row.dataset.alt = String(summary.alt);
      const time = document.createElement("th");
      time.scope = "row";
      time.textContent = label;
      row.append(time);
      const count = (key) => summary.known ? `${summary.missing ? "≥" : ""}${summary[key]}` : "—";
      for (const key of ["up", "down", "alt"]) {
        const cell = document.createElement("td");
        const number = document.createElement("strong");
        number.textContent = count(key);
        cell.append(" ", number, " 期");
        row.append(cell);
      }
      row.title = (state.loading ? "读取中…\n" : "") + (state.error ? "更新失败，自动重试中。\n" : "") +
        `当前为${state.duration / 60}分钟一期。统计最近${seconds / state.duration}个已结束窗口，` +
        `不含当前运行期。UP／DOWN分别取最长连续期数；连续震荡指 UP/DOWN 一替一换（如 UP→DOWN→UP→DOWN）的最长连续期数（至少 2 期计为震荡），范围外不延长。\n` +
        `已知${summary.known}期，缺${summary.missing}期，按价格暂判${summary.provisional}期。` +
        (summary.missing ? "缺期会打断连续，≥表示已知数据的下限。" : "") +
        "官方结果优先；最终价大于或等于目标价暂判UP，否则暂判DOWN。";
      body.append(row);
    }
    table.append(head, body);
    panel.append(table);
  }

  function seriesCacheKey(state) {
    return `${cacheKey}:${state.series}`;
  }

  function loadCache(state) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(seriesCacheKey(state)) || "null");
      if (saved?.series !== state.series || !Number.isFinite(saved.at) ||
          saved.at > Date.now() || Date.now() - saved.at > historySeconds * 1000 || !Array.isArray(saved.rows)) return;
      let loaded = false;
      for (const [start, row] of saved.rows) {
        if (Number.isInteger(start) && start >= state.slot - historySeconds && start < state.slot &&
            start % state.duration === 0 && ["up", "down"].includes(row?.direction) && !row.provisional) {
          state.rows.set(start, { direction: row.direction, provisional: false });
          loaded = true;
        }
      }
      if (loaded) state.revision++;
    } catch { /* Historical public result caching is optional. */ }
  }

  function saveCache(state) {
    try {
      sessionStorage.setItem(seriesCacheKey(state), JSON.stringify({ series: state.series, at: Date.now(),
        rows: Array.from(state.rows).filter(([, row]) => !row.provisional) }));
    } catch { /* Statistics remain usable without browser storage. */ }
  }

  async function getJSON(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      // Use the current browser's network/proxy settings and same-site APIs.
      const response = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally { clearTimeout(timer); }
  }

  function priceURL(state, start) {
    const url = new URL(state.source.priceUrl);
    url.searchParams.set("eventStartTime", new Date(start * 1000).toISOString().replace(".000Z", "Z"));
    url.searchParams.set("endDate", new Date((start + state.duration) * 1000).toISOString().replace(".000Z", "Z"));
    url.searchParams.sort();
    return url;
  }

  async function fillPrevious(state) {
    if (!state.source?.priceUrl) return;
    const start = state.slot - state.duration;
    if (state.rows.get(start) && !state.rows.get(start).provisional) return;
    // Reuse the existing temporary-arrow calculation when available.
    const saved = state.source.prices.get(priceURL(state, start).href);
    if (positive(saved?.open) !== null && positive(saved?.close) !== null) {
      const dir = saved.close >= saved.open ? "up" : "down";
      const prev = state.rows.get(start);
      if (!prev || prev.direction !== dir || !prev.provisional) {
        state.rows.set(start, { direction: dir, provisional: true });
        state.revision++;
      }
      render(state);
      // Avoid duplicating /api/crypto/crypto-price requests once round-result.js
      // already has a provisional price; /api/past-results handles confirmation.
      return;
    }
    if (Date.now() - state.slot * 1000 < 15000) return;
    if (Date.now() < state.nextPriceAt) return;
    state.nextPriceAt = Date.now() + 15000;
    try {
      const previous = await getJSON(priceURL(state, start));
      const open = positive(previous?.openPrice);
      let close = positive(previous?.closePrice);
      if (open === null) return;
      if (close === null) {
        // The new round's opening target is the same timestamp and price stream
        // as the just-ended closing boundary. Never use the new live quote.
        const current = await getJSON(priceURL(state, state.slot));
        close = positive(current?.openPrice);
      }
      if (close !== null && active === state &&
          (!state.rows.has(start) || state.rows.get(start).provisional)) {
        const dir = close >= open ? "up" : "down";
        const prev = state.rows.get(start);
        if (!prev || prev.direction !== dir || !prev.provisional) {
          state.rows.set(start, { direction: dir, provisional: true });
          state.revision++;
        }
      }
    } catch (err) {
      if (String(err?.message || "").includes("429")) {
        state.nextPriceAt = Date.now() + 30000;
      }
    }
  }

  async function refreshHistory(state) {
    const starts = [];
    for (let start = state.slot - state.duration; start >= state.slot - historySeconds; start -= state.duration) {
      // Recheck recent results so official publication replaces provisional
      // prices; reuse older confirmed rounds cached for this browser tab.
      if (start >= state.slot - 50 * state.duration || !state.rows.has(start) || state.rows.get(start).provisional) starts.push(start);
    }
    const batches = [];
    for (let i = 0; i < starts.length; i += 50) batches.push(starts.slice(i, i + 50));
    state.nextHistoryAt = Date.now() + 15000;
    let failures = 0;
    // Two read-only requests at a time; the site's limit is 50 slugs/request.
    for (let i = 0; i < batches.length && active === state; i += 2) {
      await Promise.all(batches.slice(i, i + 2).map(async (batch) => {
        const url = new URL("/api/past-results", location.origin);
        url.search = new URLSearchParams({ includeOutcomesBySlug: "true", outcomesOnly: "true" }).toString();
        const slugPrefix = `${state.coinSlug}-updown-${state.duration === 300 ? "5m" : "15m"}-`;
        for (const start of batch) url.searchParams.append("pastEventSlugs", `${slugPrefix}${start}`);
        try {
          const data = await getJSON(url);
          const outcomes = data?.data?.outcomesBySlug;
          if (data?.status !== "success" || !outcomes || typeof outcomes !== "object" || Array.isArray(outcomes)) throw new Error("History unavailable");
          if (active !== state) return;
          let changed = false;
          for (const start of batch) {
            const direction = outcomes[`${slugPrefix}${start}`];
            if (["up", "down"].includes(direction)) {
              const prev = state.rows.get(start);
              if (!prev || prev.direction !== direction || prev.provisional) {
                state.rows.set(start, { direction, provisional: false });
                changed = true;
              }
            }
          }
          if (changed) {
            state.revision++;
            render(state);
          }
        } catch { failures++; }
      }));
    }
    if (active !== state) return;
    const prevSlot = state.rows.get(state.slot - state.duration);
    const confirmed = Boolean(prevSlot && !prevSlot.provisional);
    state.nextHistoryAt = Date.now() + (confirmed && failures === 0 ? 60000 : 15000);
    const nextError = failures > 0;
    if (state.error !== nextError) {
      state.error = nextError;
      state.revision++;
    }
    saveCache(state);
  }

  async function refresh() {
    scheduled = false;
    const state = active;
    render(state);
    if (!state || pending || document.hidden) return;
    pending = true;
    try {
      // Start the latest-round price fallback immediately, independently of
      // downloading the full historical window.
      const jobs = [];
      if (Date.now() >= state.nextHistoryAt) jobs.push(refreshHistory(state));
      jobs.push(fillPrevious(state));
      await Promise.allSettled(jobs);
    } finally {
      pending = false;
      if (active === state) {
        if (state.loading) {
          state.loading = false;
          state.revision++;
        }
        render(state);
      } else schedule();
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(refresh);
  }

  // Shared only inside this extension's isolated content-script world.
  globalThis.pmLocalStreaks = {
    update(source) {
      if (!source || !source.current?.symbol) { active = null; render(null); return; }
      const coinSlug = source.current.symbol.toLowerCase();
      const duration = source.current.end - source.current.start;
      const slot = Math.floor(Date.now() / (duration * 1000)) * duration;
      const series = source.current.series;
      const key = `${series}:${slot}`;
      if (active?.key !== key) {
        active = { key, series, coinSlug, slot, duration, source, rows: new Map(), loading: true,
          error: false, nextHistoryAt: 0, nextPriceAt: 0, revision: 0, renderedRevision: -1 };
        loadCache(active);
        schedule();
      } else {
        active.source = source;
        const now = Date.now();
        const panel = document.getElementById(panelId);
        const toolbar = document.getElementById("pm-local-trend-toolbar");
        const bar = findVisibleBar();
        const needsRecent = bar && !hasNativeOfficialCircles(bar) && Boolean(findPastButton(bar)) &&
          !document.getElementById(recentCirclesId)?.isConnected;
        if (!panel || !panel.isConnected || (toolbar && panel.parentElement !== toolbar) ||
            needsRecent ||
            active.renderedRevision !== active.revision ||
            now >= active.nextHistoryAt || (source.priceUrl && now >= active.nextPriceAt)) {
          schedule();
        }
      }
    },
    syncDom() {
      if (active) render(active);
    },
  };

  window.addEventListener("popstate", () => {
    active = null;
    render(null);
  });
  setInterval(() => {
    if (active && !/\/event\/[a-z0-9]+-updown-(5m|15m)-\d+\/?$/i.test(location.pathname)) {
      active = null;
      render(null);
    }
  }, 2000);
})();
