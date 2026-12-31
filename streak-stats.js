(() => {
  "use strict";

  const panelId = "pm-local-streak-stats";
  const recentCirclesId = "pm-local-recent-circles";
  const pastMenuId = "pm-local-past-menu";
  const currentStreakId = "pm-local-current-streak";
  const hiddenNativePastClass = "pm-local-hidden-native-past";
  const cacheKey = "pm-local-streak-history-v1";
  const windows = [["2小时", 7200], ["6小时", 21600], ["24小时", 86400], ["72小时", 259200], ["7天", 604800]];
  const historySeconds = windows[windows.length - 1][1];
  const PAST_MENU_COUNT = 24;
  let active = null;
  let pending = false;
  let scheduled = false;
  let pastMenuOpen = false;

  const BJ_HM_FMT = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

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
    return bar.querySelector(`button[aria-label="View past events"]:not(.pm-local-past-btn)`) ||
      Array.from(bar.querySelectorAll("button")).find((btn) =>
        !btn.closest(`#${recentCirclesId}`) && /^\s*(过去|Past)\s*$/i.test(btn.textContent || "")) ||
      null;
  }

  function restoreHiddenNativePast() {
    for (const el of document.querySelectorAll(`.${hiddenNativePastClass}`)) {
      el.classList.remove(hiddenNativePastClass);
    }
  }

  function formatHHMM(seconds) {
    try {
      return BJ_HM_FMT.format(new Date(seconds * 1000));
    } catch {
      const d = new Date(seconds * 1000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }
  }

  function formatRange(start, duration) {
    return `${formatHHMM(start)}-${formatHHMM(start + duration)}`;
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

  function createChevronSvg() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS ? document.createElementNS(ns, "svg") : document.createElement("svg");
    svg.setAttribute("viewBox", "0 0 12 12");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS ? document.createElementNS(ns, "path") : document.createElement("path");
    path.setAttribute("d", "M2.5 4.5L6 8L9.5 4.5");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.6");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
    return svg;
  }

  function computeCurrentStreak(rows, slot, duration) {
    let latestStart = slot - duration;
    let pendingLatest = false;
    let latestRow = rows.get(latestStart);
    if (!latestRow || !["up", "down"].includes(latestRow.direction)) {
      pendingLatest = true;
      latestStart -= duration;
      latestRow = rows.get(latestStart);
    }
    if (!latestRow || !["up", "down"].includes(latestRow.direction)) {
      return {
        dir: null,
        run: 0,
        streakMode: "",
        streakStarts: new Set(),
        pendingLatest,
        provisional: false,
        latestStart: null,
        items: [],
      };
    }

    const dir = latestRow.direction;
    let run = 0;
    let runProvisional = false;
    for (let s = latestStart; s >= slot - historySeconds; s -= duration) {
      const r = rows.get(s);
      if (!r || r.direction !== dir) break;
      run++;
      if (r.provisional) runProvisional = true;
    }

    const streakStarts = new Set();
    let streakMode = "";
    if (run >= 3) {
      streakMode = dir;
      for (let i = 0; i < run; i++) streakStarts.add(latestStart - i * duration);
    }

    const items = [];
    for (let i = 1; i <= 6; i++) {
      const s = slot - i * duration;
      const r = rows.get(s);
      items.push({ start: s, dir: r?.direction || null, provisional: Boolean(r?.provisional) });
    }

    return {
      dir,
      run,
      streakMode,
      streakStarts,
      pendingLatest,
      provisional: runProvisional,
      latestStart,
      items,
    };
  }

  function ensurePastMenuEl() {
    let menu = document.getElementById(pastMenuId);
    if (!menu) {
      menu = document.createElement("div");
      menu.id = pastMenuId;
      menu.className = "pm-local-past-menu";
      menu.style.display = "none";
      document.body.append(menu);
    }
    return menu;
  }

  function positionPastMenu(menu) {
    const box = document.getElementById(recentCirclesId);
    if (!box || !menu) return;
    const rect = box.getBoundingClientRect();
    const menuWidth = Math.max(118, menu.offsetWidth || 118);
    const maxLeft = Math.max(8, window.innerWidth - menuWidth - 8);
    const left = Math.min(Math.max(8, rect.left), maxLeft);
    const top = Math.min(window.innerHeight - 80, rect.bottom + 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function closePastMenu() {
    pastMenuOpen = false;
    const box = document.getElementById(recentCirclesId);
    const btn = box?.querySelector(".pm-local-past-btn");
    const menu = document.getElementById(pastMenuId);
    if (btn) btn.setAttribute("aria-expanded", "false");
    if (menu) menu.style.display = "none";
  }

  function populatePastMenu(menu, state, oldestExposedStart, streakInfo, langPrefix, periodSlug) {
    menu.replaceChildren();
    const header = document.createElement("div");
    header.className = "pm-local-past-menu-head";
    header.textContent = `早于 ${formatHHMM(oldestExposedStart)}（不重叠）`;
    menu.append(header);

    for (let i = 1; i <= PAST_MENU_COUNT; i++) {
      const start = oldestExposedStart - i * state.duration;
      const row = state.rows.get(start);
      const dir = row?.direction === "up" || row?.direction === "down" ? row.direction : null;
      const inStreak = Boolean(streakInfo?.streakMode && streakInfo?.streakStarts?.has(start));

      const item = document.createElement("a");
      item.className = "pm-local-past-item";
      if (inStreak) item.dataset.inStreak = streakInfo.streakMode;
      item.href = `${langPrefix}/event/${state.coinSlug}-updown-${periodSlug}-${start}`;

      const dot = document.createElement("span");
      dot.className = "pm-local-past-dot";
      if (dir) {
        dot.dataset.direction = dir;
        if (row.provisional) dot.dataset.provisional = "true";
        dot.append(createTriangleSvg(dir));
      } else {
        dot.dataset.direction = "pending";
        dot.textContent = "·";
      }

      const timeEl = document.createElement("span");
      timeEl.className = "pm-local-past-time";
      timeEl.textContent = formatHHMM(start);

      item.append(dot, timeEl);
      if (inStreak) {
        const tagEl = document.createElement("span");
        tagEl.className = "pm-local-past-dir";
        tagEl.dataset.direction = dir;
        tagEl.textContent = "延续";
        item.append(tagEl);
      } else if (!dir) {
        const tagEl = document.createElement("span");
        tagEl.className = "pm-local-past-dir";
        tagEl.dataset.direction = "pending";
        tagEl.textContent = "待确认";
        item.append(tagEl);
      }
      menu.append(item);
    }
  }

  function buildStreakBadge(badge, state, info) {
    if (!info?.dir || info.run < 3) {
      badge.style.display = "none";
      return;
    }
    badge.style.display = "";

    const mode = info.dir;
    const label = info.dir === "up" ? "连涨" : "连跌";
    const text = `${info.pendingLatest ? "前" : ""}${label} ${info.run} 期`;

    const firstStart = info.latestStart - (info.run - 1) * state.duration;
    const streakSpan = `${formatHHMM(firstStart)} 起`;
    const summaryLine = `当前连续 ${info.dir.toUpperCase()} ${info.run} 期（${streakSpan}）${info.pendingLatest ? "，最新一期结算中" : ""}`;
    const detailLines = info.items.map((x) => {
      const tag = x.dir ? `${x.dir.toUpperCase()}${x.provisional ? "（暂判）" : ""}` : "结算中";
      const mark = info.streakStarts.has(x.start) ? " ← 计入当前" : "";
      return `${formatHHMM(x.start)}  ${tag}${mark}`;
    });
    const title = `${summaryLine}\n${detailLines.join("\n")}`;

    const sig = `${mode}|${text}|${info.pendingLatest}|${title}`;
    if (badge.dataset.signature === sig) return;
    badge.dataset.signature = sig;
    badge.dataset.mode = mode;
    if (info.pendingLatest || info.provisional) {
      badge.dataset.provisional = "true";
    } else {
      delete badge.dataset.provisional;
    }
    badge.textContent = text;
    badge.title = title;
  }

  function findNativePastTarget(bar) {
    const pastBtn = findPastButton(bar);
    if (!pastBtn) return null;
    // On BTC pages, native "过去" + 4 unlabeled circles sit together inside one rounded-full wrapper.
    const pill = pastBtn.closest("div.rounded-full");
    if (pill && pill !== bar && pill.parentElement && pill.querySelectorAll("a[href]").length > 0) {
      return pill;
    }
    return pastBtn;
  }

  function mountRecentStrip(bar, box, nativeTarget) {
    if (nativeTarget && nativeTarget.parentElement) {
      if (nativeTarget.nextElementSibling !== box) {
        nativeTarget.after(box);
      }
      return true;
    }
    const toolbar = document.getElementById("pm-local-trend-toolbar");
    if (toolbar && toolbar.parentElement === bar) {
      if (toolbar.previousElementSibling !== box) {
        toolbar.before(box);
      }
      return true;
    }
    if (box.parentElement !== bar) {
      bar.append(box);
    }
    return true;
  }

  function localizeNativePills(bar) {
    if (!bar) return;
    for (const anchor of bar.querySelectorAll('a[href*="-updown-"]')) {
      if (anchor.closest(`#price-chart-container, #${recentCirclesId}, #pm-local-future-pos-strip, #pm-local-multi-trade`)) continue;
      const p = anchor.querySelector("p");
      if (!p) continue;
      try {
        const parsed = new URL(anchor.href, location.origin);
        const m = parsed.pathname.match(/\/event\/([a-z0-9]+)-updown-(5m|15m)-(\d+)\/?$/i);
        if (!m) continue;
        const start = Number(m[3]);
        if (!Number.isFinite(start)) continue;
        const bj = formatHHMM(start);
        if (p.dataset.pmBjTime !== bj) {
          p.dataset.pmBjTime = bj;
        }
      } catch { /* Ignore malformed href. */ }
    }
  }

  function renderRecentCircles(state) {
    const existing = document.getElementById(recentCirclesId);
    if (!state) {
      closePastMenu();
      document.getElementById(pastMenuId)?.remove();
      existing?.remove();
      restoreHiddenNativePast();
      return;
    }
    const bar = findVisibleBar();
    if (!bar) return;

    const periodSlug = state.duration === 300 ? "5m" : "15m";
    const streakInfo = computeCurrentStreak(state.rows, state.slot, state.duration);

    // Always show the exact 4 most recently ended continuous slots right before the current live round.
    const items = [];
    for (let i = 4; i >= 1; i--) {
      const start = state.slot - i * state.duration;
      const row = state.rows.get(start);
      const dir = row?.direction === "up" || row?.direction === "down" ? row.direction : null;
      items.push({
        start,
        direction: dir,
        provisional: Boolean(row?.provisional),
        inStreak: streakInfo.streakStarts.has(start) ? streakInfo.streakMode : "",
      });
    }
    const oldestExposedStart = items[0].start;

    let box = existing;
    if (!box) {
      box = document.createElement("div");
      box.id = recentCirclesId;
      box.setAttribute("role", "group");
      box.setAttribute("aria-label", "近期已结束期次（北京时间）");

      const myPastBtn = document.createElement("button");
      myPastBtn.type = "button";
      myPastBtn.className = "pm-local-past-btn";
      myPastBtn.setAttribute("aria-expanded", "false");
      myPastBtn.title = "查看更早历史期次（北京时间，与右侧 4 期无缝衔接不重叠）";
      const lbl = document.createElement("span");
      lbl.textContent = "过去";
      myPastBtn.append(lbl, createChevronSvg());

      const dotsWrap = document.createElement("div");
      dotsWrap.className = "pm-local-recent-dots";

      const badge = document.createElement("span");
      badge.id = currentStreakId;

      myPastBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        pastMenuOpen = !pastMenuOpen;
        myPastBtn.setAttribute("aria-expanded", pastMenuOpen ? "true" : "false");
        const menu = ensurePastMenuEl();
        if (pastMenuOpen && active) {
          const langMatch = location.pathname.match(/^(\/[a-z]{2}(?:-[a-z]{2})?)(?=\/event\/)/i);
          const lp = langMatch ? langMatch[1] : "";
          const ps = active.duration === 300 ? "5m" : "15m";
          const oldest = Number(box.dataset.oldestExposed) || (active.slot - 4 * active.duration);
          const latestStreak = computeCurrentStreak(active.rows, active.slot, active.duration);
          populatePastMenu(menu, active, oldest, latestStreak, lp, ps);
          menu.style.display = "flex";
          positionPastMenu(menu);
        } else {
          menu.style.display = "none";
        }
      });

      box.append(myPastBtn, dotsWrap, badge);
    }

    // Hide the redundant native "过去" button / unlabeled circle pill on Row 1 while our labeled Beijing-time chips sit in its place.
    const nativeTarget = findNativePastTarget(bar);
    for (const el of document.querySelectorAll(`.${hiddenNativePastClass}`)) {
      if (el !== nativeTarget) el.classList.remove(hiddenNativePastClass);
    }
    if (nativeTarget && !nativeTarget.classList.contains(hiddenNativePastClass)) {
      nativeTarget.classList.add(hiddenNativePastClass);
    }

    mountRecentStrip(bar, box, nativeTarget);
    localizeNativePills(bar);

    const langMatch = location.pathname.match(/^(\/[a-z]{2}(?:-[a-z]{2})?)(?=\/event\/)/i);
    const langPrefix = langMatch ? langMatch[1] : "";
    box.dataset.oldestExposed = String(oldestExposedStart);

    const dotsWrap = box.querySelector(".pm-local-recent-dots");
    const badge = box.querySelector(`#${currentStreakId}`);
    const signature = JSON.stringify([state.key, oldestExposedStart, items]);
    if (box.dataset.signature !== signature || dotsWrap.childElementCount !== items.length) {
      box.dataset.signature = signature;
      dotsWrap.replaceChildren();

      for (const item of items) {
        const link = document.createElement("a");
        link.className = "pm-local-recent-circle";
        link.dataset.direction = item.direction || "pending";
        link.dataset.start = String(item.start);
        if (item.provisional) link.dataset.provisional = "true";
        if (item.inStreak) link.dataset.inStreak = item.inStreak;
        link.href = `${langPrefix}/event/${state.coinSlug}-updown-${periodSlug}-${item.start}`;

        const dot = document.createElement("span");
        dot.className = "pm-local-recent-dot";
        dot.dataset.direction = item.direction || "pending";
        if (item.direction) {
          dot.append(createTriangleSvg(item.direction));
        } else {
          dot.textContent = "·";
        }

        const timeSpan = document.createElement("span");
        timeSpan.className = "pm-local-recent-time";
        timeSpan.textContent = formatHHMM(item.start);

        const rangeText = formatRange(item.start, state.duration);
        const streakNote = item.inStreak ? ` · 属于当前连续 ${item.inStreak.toUpperCase()}` : "";
        const label = item.direction
          ? `北京时间 ${rangeText} ${item.direction.toUpperCase()}${item.provisional ? "（暂判）" : ""}${streakNote}`
          : `北京时间 ${rangeText} 结算中…`;
        link.setAttribute("aria-label", `${label}，点击查看该期`);
        link.title = `${label}（点击查看该期）`;

        link.append(dot, timeSpan);
        dotsWrap.append(link);
      }
      globalThis.pmLocalSyncDuplicates?.();
    }

    if (badge) buildStreakBadge(badge, state, streakInfo);

    if (pastMenuOpen) {
      const menu = ensurePastMenuEl();
      populatePastMenu(menu, state, oldestExposedStart, streakInfo, langPrefix, periodSlug);
      menu.style.display = "flex";
      positionPastMenu(menu);
    }
  }

  function render(state) {
    try {
      renderRecentCircles(state);
    } catch { /* Never let recent-strip errors block streak table or history refresh. */ }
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

  function seedFromCoinSwitcher(state) {
    try {
      const list = globalThis.pmLocalCoinSwitcher?.getRecentOutcomes?.(state.coinSlug, state.slot, state.duration, 0);
      if (!Array.isArray(list) || list.length === 0) return;
      let seeded = false;
      for (const item of list) {
        if (!Number.isInteger(item?.start) || item.start < state.slot - historySeconds || item.start >= state.slot) continue;
        if (item.dir !== "up" && item.dir !== "down") continue;
        const prev = state.rows.get(item.start);
        if (!prev || prev.provisional) {
          state.rows.set(item.start, { direction: item.dir, provisional: false });
          seeded = true;
        }
      }
      if (seeded) state.revision++;
    } catch { /* Optional cross-script seed. */ }
  }

  async function refreshHistory(state) {
    seedFromCoinSwitcher(state);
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
    let saw429 = false;

    const fetchBatch = async (batch) => {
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
      } catch (err) {
        failures++;
        if (String(err?.message || "").includes("429")) saw429 = true;
      }
    };

    // Phase 1: immediately fetch the latest 50 slots (~4h on 5m) in a single lightweight request
    // so recent chips, past dropdown, current streak badge, and 2h stats render ASAP.
    if (batches.length > 0 && active === state) {
      await fetchBatch(batches[0]);
    }

    // Phase 2: yield briefly on cold start before backfilling 6h-7d history so we don't compete
    // with main-page auth, orderbook, and trading hydration, and pace batches gently to avoid 429.
    if (batches.length > 1 && active === state && !saw429) {
      if (batches.length > 4) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      for (let i = 1; i < batches.length && active === state && !saw429; i += 2) {
        await Promise.all(batches.slice(i, i + 2).map(fetchBatch));
        if (i + 2 < batches.length && active === state && !saw429) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    }

    if (active !== state) return;
    const prevSlot = state.rows.get(state.slot - state.duration);
    const confirmed = Boolean(prevSlot && !prevSlot.provisional);
    if (saw429) {
      state.nextHistoryAt = Date.now() + 30000;
    } else {
      state.nextHistoryAt = Date.now() + (confirmed && failures === 0 ? 60000 : 15000);
    }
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
        seedFromCoinSwitcher(active);
        schedule();
      } else {
        active.source = source;
        const now = Date.now();
        const panel = document.getElementById(panelId);
        const toolbar = document.getElementById("pm-local-trend-toolbar");
        const bar = findVisibleBar();
        const needsRecent = bar && !document.getElementById(recentCirclesId)?.isConnected;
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
    closePastMenu();
    active = null;
    render(null);
  });
  document.addEventListener("click", (event) => {
    if (!pastMenuOpen) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || (!target.closest(`#${recentCirclesId}`) && !target.closest(`#${pastMenuId}`))) {
      closePastMenu();
    }
  }, true);
  window.addEventListener("scroll", () => {
    if (pastMenuOpen) positionPastMenu(document.getElementById(pastMenuId));
  }, true);
  window.addEventListener("resize", () => {
    if (pastMenuOpen) positionPastMenu(document.getElementById(pastMenuId));
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closePastMenu();
  });
  setInterval(() => {
    if (!active) return;
    if (!/\/event\/[a-z0-9]+-updown-(5m|15m)-\d+\/?$/i.test(location.pathname)) {
      active = null;
      render(null);
      return;
    }
    const latestSlot = Math.floor(Date.now() / (active.duration * 1000)) * active.duration;
    if (latestSlot !== active.slot && active.source) {
      globalThis.pmLocalStreaks.update(active.source);
    }
  }, 2000);
})();
