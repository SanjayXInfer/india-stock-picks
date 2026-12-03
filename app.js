"use strict";
// Dashboard logic. Reads data.json (served live by the local FastAPI app, or as a static file on
// GitHub Pages) and does all grouping/ranking client-side so the lookback selector works offline.
// All scraped text is inserted with textContent / el() — never innerHTML — to prevent injection.

const GROUP = { Buy: "bull", Accumulate: "bull", Sell: "bear", Reduce: "bear", Hold: "neutral" };
const GROUP_LABEL = { bull: "Buy", bear: "Sell", neutral: "Hold" };
const ist = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
});
const inr = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });

let DATA = null;
let sortKey = "published", sortDir = -1;
const TABS = ["all", "intraday", "short", "long", "global"];
let TAB = "all";
const TAB_TITLE = { all: "All recommendations", intraday: "Intraday trades", short: "Short-term & swing trades", long: "Long-term investments" };
const TAB_EMPTY = {
  all: "No recommendations in this window yet.",
  intraday: "No intraday calls in this window. They're usually published 07:00–09:15 IST on trading days.",
  short: "No short-term or swing calls in this window.",
  long: "No long-term calls in this window.",
};
const TAB_NOTE = {
  all: "Every recommendation, whatever its horizon.",
  intraday: "Calls for the current session only. Exit by the close; respect the stop-loss.",
  short: "Short-term and positional trades (days to ~3 months), plus calls with a stop-loss but no stated horizon.",
  long: "Investment calls, mostly brokerage reports with 6–12 month targets.",
};

// Which horizon tab a recommendation belongs to. Unstated horizon + stop-loss = a trading call.
function bucketOf(r) {
  if (r.horizon === "intraday") return "intraday";
  if (r.horizon === "short-term" || r.horizon === "positional") return "short";
  if (r.horizon === "long-term") return "long";
  return r.stop_loss ? "short" : null;
}

// symbol -> most specific Nifty sector (from NSE index constituents) and that sector's call for the next session.
let SECTOR_OF = new Map();
function buildSectorMap() {
  SECTOR_OF = new Map();
  const g = DATA.global;
  if (!g || !g.available) return;
  const byKey = new Map(g.sectors.map((s) => [s.key, s]));
  for (const key of [...g.priority].reverse()) {
    const s = byKey.get(key);
    if (s) for (const sym of s.members) SECTOR_OF.set(sym, s);
  }
}

// ---------- helpers ----------
function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else n.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) n.append(c instanceof Node ? c : String(c));
  return n;
}
const safeUrl = (u) => (typeof u === "string" && /^https:\/\//.test(u) ? u : null);
const fmtPrice = (v) => (v == null ? "—" : "₹" + inr.format(v));
const fmtTime = (iso) => (iso ? ist.format(new Date(iso)) : "—");
const pct = (v) => (v == null || !isFinite(v) ? "—" : (v > 0 ? "+" : "") + v.toFixed(1) + "%");
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const actClass = (a) => "act act-" + (GROUP[a] || "neutral");
const who = (r) => [r.analyst, r.brokerage].filter(Boolean).join(", ") || "—";

// "Today" = since the previous weekday's 15:30 IST close, so evening/weekend "stocks to buy tomorrow"
// pieces count towards the next session (Monday includes Friday evening + weekend). Holidays are ignored.
function cutoff(mode) {
  const now = Date.now();
  if (mode === "24h") return now - 24 * 3600e3;
  if (mode === "72h") return now - 72 * 3600e3;
  const istNow = new Date(now + 5.5 * 3600e3); // shift so UTC getters read IST wall-clock
  const prev = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate() - 1, 15, 30));
  while (prev.getUTCDay() === 0 || prev.getUTCDay() === 6) prev.setUTCDate(prev.getUTCDate() - 1);
  return prev.getTime() - 5.5 * 3600e3;
}

function refPrice(symbol, recs) {
  const s = DATA.stocks[symbol];
  if (s && s.cmp) return { price: s.cmp, live: true };
  const m = median(recs.map((r) => r.cmp_at_reco).filter((v) => v));
  return m ? { price: m, live: false } : null;
}

// ---------- aggregation ----------
// opinion = one analyst/brokerage's call (action) on one stock, possibly syndicated to several sites.
function groupStocks(recs) {
  const bySym = new Map();
  for (const r of recs) {
    if (!bySym.has(r.symbol)) bySym.set(r.symbol, []);
    bySym.get(r.symbol).push(r);
  }
  const out = [];
  for (const [symbol, rs] of bySym) {
    const groups = { bull: new Map(), bear: new Map(), neutral: new Map() };
    for (const r of rs) {
      const g = groups[GROUP[r.action] || "neutral"];
      if (!g.has(r.opinion)) g.set(r.opinion, []);
      g.get(r.opinion).push(r);
    }
    const counts = Object.fromEntries(Object.entries(groups).map(([k, m]) => [k, {
      analysts: m.size,
      sites: new Set([...m.values()].flat().map((r) => r.source)).size,
    }]));
    const primary = ["bull", "bear", "neutral"].sort((a, b) =>
      counts[b].analysts - counts[a].analysts || counts[b].sites - counts[a].sites)[0];
    const prim = [...groups[primary].values()];
    const primRecs = prim.flat();
    const targets = primRecs.flatMap((r) => [r.target, r.target_high]).filter((v) => v);
    const ref = refPrice(symbol, rs);
    // average upside per opinion (each analyst's mean target), not per syndicated copy
    const opTargets = prim.map((ops) => mean(ops.flatMap((r) => [r.target, r.target_high]).filter((v) => v))).filter((v) => v);
    out.push({
      symbol,
      company: rs[0].company,
      primary,
      counts,
      opinions: prim,
      allRecs: rs,
      sites: [...new Set(primRecs.map((r) => r.source_label))],
      tmin: targets.length ? Math.min(...targets) : null,
      tmax: targets.length ? Math.max(...targets) : null,
      upside: ref && opTargets.length ? (mean(opTargets) / ref.price - 1) * 100 : null,
      ref,
      latest: Math.max(...rs.map((r) => Date.parse(r.published) || 0)),
    });
  }
  return out;
}

// ---------- rendering ----------
function renderHeader() {
  const u = document.getElementById("updated");
  u.textContent = DATA.last_run ? `Updated ${fmtTime(DATA.last_run)} IST` : "No scrape yet";
  document.getElementById("disclaimer").textContent = DATA.disclaimer;
  document.getElementById("refresh").hidden = DATA.mode !== "local";
  document.getElementById("extractor-note").textContent = DATA.extractor === "heuristic"
    ? "Extraction ran in regex mode (no LLM): reasons are short excerpts and some fields may be missing."
    : "";
}

function renderConsensus(stocks) {
  const box = document.getElementById("consensus");
  box.replaceChildren();
  const picks = stocks.filter((s) => s.counts[s.primary].analysts >= 2)
    .sort((a, b) => b.counts[b.primary].analysts - a.counts[a.primary].analysts
      || b.counts[b.primary].sites - a.counts[a.primary].sites || b.latest - a.latest);
  if (!picks.length) {
    const lb = document.getElementById("lookback");
    const msg = stocks.length
      ? "No stock has 2 or more independent analysts here yet. Single-analyst calls are in the table below."
      : TAB_EMPTY[TAB];
    box.append(el("div", { class: "empty" }, el("div", { class: "empty-icon", text: stocks.length ? "◎" : "○" }),
      el("p", { text: msg }),
      lb.value !== "72h" ? el("button", { class: "btn btn-ghost", "data-widen": "1", text: "Show the last 3 days" }) : null));
    return;
  }
  for (const s of picks) box.append(card(s));
}

function card(s) {
  const c = s.counts[s.primary];
  const others = ["bull", "bear", "neutral"].filter((g) => g !== s.primary && s.counts[g].analysts);
  const actions = [...new Set(s.opinions.flat().map((r) => r.action))];
  const horizons = [...new Set(s.opinions.flat().map((r) => r.horizon).filter(Boolean))];

  const ops = el("ul", { class: "opinions" });
  for (const group of ["bull", "bear", "neutral"]) {
    const m = new Map();
    for (const r of s.allRecs.filter((r) => (GROUP[r.action] || "neutral") === group)) {
      if (!m.has(r.opinion)) m.set(r.opinion, []);
      m.get(r.opinion).push(r);
    }
    for (const rs of m.values()) {
      const r = rs.find((x) => x.reason) || rs[0];
      const parts = [
        r.target ? "Target " + fmtPrice(r.target) + (r.target_high ? "–" + inr.format(r.target_high) : "") : null,
        r.stop_loss ? "SL " + fmtPrice(r.stop_loss) : null,
        r.cmp_at_reco ? "at " + fmtPrice(r.cmp_at_reco) : null,
        r.horizon,
        fmtTime(r.published),
      ].filter(Boolean);
      ops.append(el("li", {},
        el("div", { class: "op-head" }, el("span", { class: actClass(r.action), text: r.action }), " ", who(r)),
        el("div", { class: "op-meta", text: parts.join(" · ") }),
        r.reason ? el("p", { class: "op-reason", text: r.reason }) : null,
        el("div", { class: "op-links" }, rs.map((x) => safeUrl(x.url)
          ? el("a", { href: x.url, target: "_blank", rel: "noopener noreferrer nofollow", title: x.title, text: x.source_label + " ↗" })
          : el("span", { text: x.source_label }))),
      ));
    }
  }

  return el("article", { class: "card card-" + s.primary },
    el("div", { class: "card-top" },
      el("div", {}, el("div", { class: "sym", text: s.symbol }), el("div", { class: "company", text: s.company || "" })),
      el("div", { class: "badges" },
        el("span", { class: "badge", title: "Distinct analysts/brokerages" }, el("b", { text: c.analysts }), " analysts"),
        el("span", { class: "badge", title: "Websites carrying these calls" }, el("b", { text: c.sites }), " sites"))),
    el("div", {},
      actions.map((a) => [el("span", { class: actClass(a), text: a }), " "]),
      others.map((g) => el("span", { class: "conflict", text: ` ⚠ ${s.counts[g].analysts} ${GROUP_LABEL[g]}` })),
      horizons.length ? el("span", { class: "company", text: "  " + horizons.join(", ") }) : null),
    el("div", { class: "stats" },
      el("div", { class: "stat" }, el("div", { class: "l", text: "Target range" }),
        el("div", { class: "v", text: s.tmin == null ? "—" : s.tmin === s.tmax ? fmtPrice(s.tmin) : `${fmtPrice(s.tmin)}–${inr.format(s.tmax)}` })),
      el("div", { class: "stat" }, el("div", { class: "l", text: "Avg upside" }),
        el("div", { class: "v " + (s.upside > 0 ? "up" : s.upside < 0 ? "down" : ""), text: pct(s.upside) })),
      el("div", { class: "stat", title: s.ref && s.ref.live ? "Delayed price" : "Median price at recommendation" },
        el("div", { class: "l", text: s.ref && s.ref.live ? "CMP (delayed)" : "Price at reco" }),
        el("div", { class: "v", text: s.ref ? fmtPrice(s.ref.price) : "—" }))),
    sectorCue(s.symbol),
    el("div", { class: "chips" }, s.sites.map((x) => el("span", { class: "chip", text: x }))),
    el("details", {}, el("summary", { text: "Reasons & sources" }), ops),
  );
}

function callClass(c) { return c === "Up" ? "act act-bull" : c === "Down" ? "act act-bear" : "act act-neutral"; }
const CALL_LABEL = { Up: "Bullish", Down: "Bearish", Neutral: "No clear cue" };

function sectorCue(symbol) {
  const sec = SECTOR_OF.get(symbol);
  if (!sec) return null;
  const t = sec.today;
  return el("div", { class: "sector-cue", title: "Global cue for this stock's Nifty sector (see the Global cues tab)" },
    el("span", { class: "small", text: "Sector: " + sec.label + " · global cue " }),
    t ? el("span", { class: callClass(t.call), text: CALL_LABEL[t.call] + " " + pct(t.exp) }) : el("span", { class: "small", text: "n/a" }));
}

function renderTable(recs, stocks) {
  const info = new Map(stocks.map((s) => [s.symbol, s]));
  const q = document.getElementById("f-search").value.trim().toLowerCase();
  const fa = document.getElementById("f-action").value;
  const fh = document.getElementById("f-horizon").value;
  const fs = document.getElementById("f-source").value;
  const fmin = +document.getElementById("f-min").value;

  let rows = recs.map((r) => {
    const s = info.get(r.symbol);
    const g = GROUP[r.action] || "neutral";
    const ref = s && s.ref;
    return { ...r, n: s ? s.counts[g].analysts : 1, who: who(r),
      upside: ref && r.target ? (r.target / ref.price - 1) * 100 : null };
  }).filter((r) =>
    (!q || r.symbol.toLowerCase().includes(q) || (r.company || "").toLowerCase().includes(q))
    && (!fa || r.action === fa) && (!fh || r.horizon === fh) && (!fs || r.source === fs) && r.n >= fmin);

  rows.sort((a, b) => {
    const x = a[sortKey], y = b[sortKey];
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (typeof x === "number" ? x - y : String(x).localeCompare(String(y))) * sortDir;
  });
  document.getElementById("all-count").textContent = `(${rows.length})`;
  document.querySelectorAll("#all-table th[data-k]").forEach((th) => {
    th.classList.toggle("asc", th.dataset.k === sortKey && sortDir === 1);
    th.classList.toggle("desc", th.dataset.k === sortKey && sortDir === -1);
  });

  const tb = document.querySelector("#all-table tbody");
  tb.replaceChildren(...rows.map((r) => el("tr", {},
    el("td", { class: "small", text: fmtTime(r.published) }),
    el("td", {}, el("b", { text: r.symbol }), el("div", { class: "small", text: r.company || "" })),
    el("td", {}, el("span", { class: actClass(r.action), text: r.action })),
    el("td", { class: "num", text: r.target ? fmtPrice(r.target) + (r.target_high ? "–" + inr.format(r.target_high) : "") : "—" }),
    el("td", { class: "num", text: fmtPrice(r.stop_loss) }),
    el("td", { class: "num " + (r.upside > 0 ? "up" : r.upside < 0 ? "down" : ""), text: pct(r.upside) }),
    el("td", { text: r.horizon || "—" }),
    el("td", { text: r.who }),
    el("td", {}, safeUrl(r.url)
      ? el("a", { href: r.url, target: "_blank", rel: "noopener noreferrer nofollow", title: r.title, text: r.source_label + " ↗" })
      : r.source_label),
    el("td", { class: "num", text: r.n }),
    el("td", { class: "reason", text: r.reason || "" }),
  )));
  if (!rows.length) tb.append(el("tr", {}, el("td", { colspan: 11, class: "small", text: "No recommendations match." })));
}

function renderHealth() {
  const tb = document.querySelector("#health tbody");
  tb.replaceChildren(...DATA.sources.map((s) => {
    const status = !s.enabled ? ["Disabled", "status-off"] : s.error && !s.last_success ? ["Failing", "status-err"]
      : s.error ? ["Partial", "status-err"] : s.last_success ? ["OK", "status-ok"] : ["Never run", "status-off"];
    return el("tr", {},
      el("td", { text: s.label }),
      el("td", { class: status[1], text: status[0] }),
      el("td", { text: fmtTime(s.last_success) }),
      el("td", { class: "num", text: s.new_articles ?? 0 }),
      el("td", { class: "num", text: s.picks ?? 0 }),
      el("td", { class: "small", text: s.error || "" }));
  }));
}

function fillSelect(id, values, labels = {}) {
  const sel = document.getElementById(id);
  const cur = sel.value;
  sel.replaceChildren(sel.options[0]);
  for (const v of values) sel.append(el("option", { value: v, text: labels[v] || v }));
  sel.value = values.includes(cur) ? cur : "";
}

function renderTabCounts() {
  const since = cutoff(document.getElementById("lookback").value);
  const inWin = DATA.recommendations.filter((r) => (Date.parse(r.published) || 0) >= since);
  const n = { all: new Set(inWin.map((r) => r.symbol)).size };
  for (const b of ["intraday", "short", "long"]) n[b] = new Set(inWin.filter((r) => bucketOf(r) === b).map((r) => r.symbol)).size;
  for (const [k, v] of Object.entries(n)) {
    const c = document.getElementById("tc-" + k);
    c.textContent = v;
    c.classList.toggle("zero", !v);
    c.title = `${v} stock${v === 1 ? "" : "s"} in the selected window`;
  }
  const g = DATA.global, c = document.getElementById("tc-global");
  if (g && g.available) {
    const up = g.sectors.filter((s) => s.today?.call === "Up").length, dn = g.sectors.filter((s) => s.today?.call === "Down").length;
    c.replaceChildren(el("span", { class: "up", text: "▲" + up }), " ", el("span", { class: "down", text: "▼" + dn }));
    c.title = `${up} sectors with a bullish cue, ${dn} bearish`;
  }
}

function tile(label, value, sub, cls = "") {
  return el("div", { class: "tile " + cls }, el("div", { class: "tile-l", text: label }),
    el("div", { class: "tile-v", text: value }), sub ? el("div", { class: "tile-s", text: sub }) : null);
}

function renderSummary(recs, stocks) {
  const ops = (g) => new Set(recs.filter((r) => (GROUP[r.action] || "neutral") === g).map((r) => r.opinion)).size;
  const bull = ops("bull"), bear = ops("bear"), hold = ops("neutral");
  const cons = stocks.filter((s) => s.counts[s.primary].analysts >= 2).length;
  const ups = stocks.filter((s) => s.primary === "bull" && s.upside != null).sort((a, b) => b.upside - a.upside);
  const tail = stocks.filter((s) => s.primary === "bull" && SECTOR_OF.get(s.symbol)?.today?.call === "Up");
  document.getElementById("summary").replaceChildren(
    tile("Stocks", stocks.length, `${recs.length} calls from ${new Set(recs.map((r) => r.source)).size} sites`),
    tile("Consensus", cons, "2+ independent analysts", cons ? "accent" : ""),
    tile("Buy · Sell · Hold", `${bull} · ${bear} · ${hold}`, "distinct opinions"),
    tile("Top upside", ups.length ? pct(ups[0].upside) : "—", ups.length ? ups[0].symbol : "no targets yet", ups.length ? "good" : ""),
    tile("Buys with a global tailwind", tail.length, tail.length ? tail.slice(0, 4).map((s) => s.symbol).join(", ") : "sector cue bullish today", tail.length ? "good" : ""),
  );
}

function render() {
  if (!DATA) return;
  renderHeader();
  buildSectorMap();
  renderTabCounts();
  document.querySelectorAll(".tabs [role=tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === TAB)));
  const isGlobal = TAB === "global";
  document.getElementById("picks-panel").hidden = isGlobal;
  document.getElementById("global-panel").hidden = !isGlobal;
  document.getElementById("lookback-wrap").hidden = isGlobal;
  if (isGlobal) { renderGlobal(); return; }
  document.getElementById("tab-title").textContent = TAB_TITLE[TAB];
  document.getElementById("tab-note").textContent = TAB_NOTE[TAB];
  const since = cutoff(document.getElementById("lookback").value);
  const recs = DATA.recommendations.filter((r) => (Date.parse(r.published) || 0) >= since
    && (TAB === "all" || bucketOf(r) === TAB));
  const stocks = groupStocks(recs);
  renderSummary(recs, stocks);
  renderConsensus(stocks);
  const uniq = (k) => [...new Set(DATA.recommendations.map((r) => r[k]).filter(Boolean))].sort();
  fillSelect("f-action", uniq("action"));
  fillSelect("f-horizon", uniq("horizon"));
  fillSelect("f-source", uniq("source"), Object.fromEntries(DATA.sources.map((s) => [s.name, s.label])));
  renderTable(recs, stocks);
  renderHealth();
}

// ---------- global cues tab ----------
const gLabel = (t) => (DATA.global.globals[t] || {}).label || t;
const gMarket = (t) => DATA.global.markets[(DATA.global.globals[t] || {}).market] || "";
const pctN = (v, d = 1) => (v == null ? "—" : (v > 0 ? "+" : "") + v.toFixed(d) + "%");
const rate = (v) => (v == null ? "—" : Math.round(v * 100) + "%");
const dayFmt = new Intl.DateTimeFormat("en-IN", { weekday: "short", day: "2-digit", month: "short", timeZone: "UTC" });
const fmtDay = (iso) => dayFmt.format(new Date(iso + "T00:00:00Z"));
const fmtDate = (iso) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
const signCls = (v) => (v > 0 ? "up" : v < 0 ? "down" : "");

function picksBySector() {
  // Buy/Sell opinions from the last 3 days, by sector, to answer "what to buy where the cue is good".
  const since = Date.now() - 72 * 3600e3;
  const out = new Map();
  for (const r of DATA.recommendations) {
    if ((Date.parse(r.published) || 0) < since) continue;
    const sec = SECTOR_OF.get(r.symbol);
    if (!sec) continue;
    if (!out.has(sec.key)) out.set(sec.key, new Map());
    const m = out.get(sec.key);
    const g = GROUP[r.action] || "neutral";
    const k = r.symbol + "|" + g;
    if (!m.has(k)) m.set(k, { symbol: r.symbol, group: g, ops: new Set(), horizons: new Set() });
    m.get(k).ops.add(r.opinion);
    if (bucketOf(r)) m.get(k).horizons.add(bucketOf(r));
  }
  return out;
}

function renderGlobal() {
  const g = DATA.global;
  const box = document.getElementById("g-sectors");
  if (!g || !g.available) {
    box.replaceChildren(el("div", { class: "empty", text: "No global market data yet. Run `python dev.py markets` (or wait for the next scheduled run)." }));
    return;
  }
  document.getElementById("g-title").textContent = "Sector outlook for India's session on " + fmtDay(g.target_session);
  document.getElementById("g-sub").textContent = `Global moves since India's close on ${fmtDay(g.india_last_session)}. `
    + `Learned from ${g.sessions} Indian sessions since ${fmtDate(g.history_from)}. Market data updated ${fmtTime(g.updated)} IST.`;
  document.getElementById("g-from").textContent = fmtDate(g.history_from);

  const picks = picksBySector();
  const order = { Up: 0, Down: 1, Neutral: 2 };
  const secs = [...g.sectors].sort((a, b) => (order[a.today?.call] ?? 3) - (order[b.today?.call] ?? 3)
    || Math.abs(b.today?.exp || 0) - Math.abs(a.today?.exp || 0));
  box.replaceChildren(...secs.map((s) => sectorCard(s, picks.get(s.key))));
  const tiltSecs = [...g.sectors].filter((s) => s.today).sort((a, b) => b.today.exp - a.today.exp);
  document.getElementById("g-tilt").replaceChildren(...tiltSecs.map((s) => el("a", {
    class: "tilt-pill tilt-" + s.today.call.toLowerCase(), href: "#global",
    title: `${s.label}: ${CALL_LABEL[s.today.call]}, expected ${pctN(s.today.exp, 2)}, P(up) ${rate(s.today.p_up)}`,
    "data-sector": s.key },
    el("span", { class: "tilt-arrow", text: s.today.call === "Up" ? "▲" : s.today.call === "Down" ? "▼" : "•" }),
    el("span", { text: s.label }), el("b", { text: pctN(s.today.exp, 2) }))));

  // Overnight board grouped by market
  const board = document.getElementById("g-board");
  const byMarket = new Map();
  for (const b of g.board) { if (!byMarket.has(b.market)) byMarket.set(b.market, []); byMarket.get(b.market).push(b); }
  board.replaceChildren(...[...byMarket].map(([m, items]) => el("div", { class: "board-group" },
    el("h3", { text: g.markets[m] }),
    el("ul", {}, items.map((b) => el("li", { title: b.session ? "Last session " + b.session : "" },
      el("span", { text: b.label }),
      el("span", { class: "num " + signCls(b.move) + (Math.abs(b.z || 0) >= 1 ? " big" : ""), text: pctN(b.move, 2) })))))));

  // filters
  fillSelect("g-f-sector", g.sectors.map((s) => s.key), Object.fromEntries(g.sectors.map((s) => [s.key, s.label])));
  fillSelect("g-f-log", g.sectors.map((s) => s.key), Object.fromEntries(g.sectors.map((s) => [s.key, s.label])));
  fillSelect("g-f-market", Object.keys(g.markets).filter((m) => m !== "IN"), g.markets);
  renderPairs(); renderMatrix(); renderLog();
}

function sectorCard(s, picks) {
  const t = s.today;
  const tr = s.track;
  const drivers = el("ul", { class: "drivers" });
  for (const c of (t ? t.cues : [])) {
    const big = Math.abs(c.z) >= 1;
    drivers.append(el("li", {},
      el("div", { class: "drv-head" }, el("span", { text: gLabel(c.g) }),
        el("span", { class: "num " + signCls(c.move) + (big ? " big" : ""), text: pctN(c.move, 2) })),
      el("div", { class: "small", text: `${big ? "Big " : "Small "}${c.move >= 0 ? "rise" : "fall"} like this before (${c.n}×): `
        + `${s.label} up ${rate(c.up)} of the time, avg ${pctN(c.avg, 2)}` })));
  }
  const pk = picks ? [...picks.values()].filter((p) => p.group !== "neutral")
    .sort((a, b) => b.ops.size - a.ops.size) : [];
  return el("article", { class: "card card-" + (t ? { Up: "bull", Down: "bear", Neutral: "neutral" }[t.call] : "neutral"), id: "sec-" + s.key },
    el("div", { class: "card-top" },
      el("div", {}, el("div", { class: "sym", text: s.label }),
        el("div", { class: "company", text: `Yesterday ${pctN(s.last_close_move, 2)} · normally up ${rate(s.base.up)} of sessions` })),
      t ? el("span", { class: callClass(t.call), text: CALL_LABEL[t.call] }) : el("span", { class: "small", text: "no data" })),
    t ? el("div", { class: "stats" },
      el("div", { class: "stat" }, el("div", { class: "l", text: "Expected" }), el("div", { class: "v " + signCls(t.exp), text: pctN(t.exp, 2) })),
      el("div", { class: "stat" }, el("div", { class: "l", text: "P(up)" }), el("div", { class: "v", text: rate(t.p_up) })),
      el("div", { class: "stat", title: `Walk-forward Up/Down calls: ${tr.calls} total, last ${tr.calls_60}. Always saying "Up" on the same days was right ${rate(tr.naive)}.` },
        el("div", { class: "l", text: "Track record" }),
        el("div", { class: "v", text: rate(tr.hit) }),
        el("div", { class: "small", text: `last 60: ${rate(tr.hit_60)}` }),
        el("div", { class: "small", text: `naive: ${rate(tr.naive)}` }))) : null,
    t && t.cues.length ? el("details", {}, el("summary", { text: `Drivers (${t.cues.length})` }), drivers) : null,
    el("div", { class: "chips" }, pk.length
      ? [el("span", { class: "small", text: "Picks (3d): " }), ...pk.slice(0, 12).map((p) => el("span", {
          class: "chip " + (p.group === "bull" ? "chip-bull" : "chip-bear"),
          title: `${p.ops.size} analyst(s), ${GROUP_LABEL[p.group]}; ${[...p.horizons].join(", ") || "horizon n/a"}`,
          text: p.symbol + (p.ops.size > 1 ? " ×" + p.ops.size : "") }))]
      : el("span", { class: "small", text: "No picks in this sector in the last 3 days" })),
  );
}

function renderPairs() {
  const g = DATA.global;
  const fs = document.getElementById("g-f-sector").value, fm = document.getElementById("g-f-market").value;
  const label = Object.fromEntries(g.sectors.map((s) => [s.key, s.label]));
  const baseUp = Object.fromEntries(g.sectors.map((s) => [s.key, s.base.up]));
  const latest = Object.fromEntries(g.board.map((b) => [b.ticker, b]));
  const rows = g.pairs.filter((p) => (!fs || p.sector === fs) && (!fm || g.globals[p.driver].market === fm))
    .sort((a, b) => Math.abs(b.corr || 0) - Math.abs(a.corr || 0));
  const edge = (v, base) => (v == null || base == null ? "" : v - base >= 0.1 ? " up" : base - v >= 0.1 ? " down" : "");
  document.querySelector("#g-pairs tbody").replaceChildren(...rows.map((p) => {
    const lt = latest[p.driver] || {};
    return el("tr", {},
      el("td", { text: label[p.sector] }),
      el("td", { text: gLabel(p.driver) }),
      el("td", { class: "small", text: gMarket(p.driver) }),
      el("td", { class: "num", text: p.corr == null ? "—" : p.corr.toFixed(2) }),
      el("td", { class: "num", text: p.corr_120 == null ? "—" : p.corr_120.toFixed(2) }),
      el("td", { class: "num" + edge(p.big_up?.up, baseUp[p.sector]), text: p.big_up ? `${rate(p.big_up.up)} (${p.big_up.n})` : "—" }),
      el("td", { class: "num " + signCls(p.big_up?.avg), text: pctN(p.big_up?.avg, 2) }),
      el("td", { class: "num" + edge(p.big_down?.up, baseUp[p.sector]), text: p.big_down ? `${rate(p.big_down.up)} (${p.big_down.n})` : "—" }),
      el("td", { class: "num " + signCls(p.big_down?.avg), text: pctN(p.big_down?.avg, 2) }),
      el("td", { class: "num", text: p.n }),
      el("td", { class: "num " + signCls(lt.move) + (Math.abs(lt.z || 0) >= 1 ? " big" : ""), text: pctN(lt.move, 2) }));
  }));
}

function corrColor(v) {
  // Diverging blue (together) <-> red (opposite), gray midpoint; saturates at |0.35| (strong for daily data).
  const a = Math.min(0.75, Math.abs(v) / 0.35 * 0.75); // capped so the number stays readable
  const pole = v >= 0 ? "var(--div-pos)" : "var(--div-neg)";
  return `color-mix(in oklab, ${pole} ${Math.round(a * 100)}%, var(--div-mid))`;
}

function renderMatrix() {
  const g = DATA.global;
  const t = document.getElementById("g-matrix");
  t.tHead.replaceChildren(el("tr", {}, el("th", { text: "Global instrument" }),
    g.sectors.map((s) => el("th", { class: "num rot", text: s.label }))));
  const rows = [];
  let lastM = null;
  for (const [tk, info] of Object.entries(g.globals)) {
    if (info.market !== lastM) {
      rows.push(el("tr", { class: "grp" }, el("td", { colspan: g.sectors.length + 1, text: g.markets[info.market] })));
      lastM = info.market;
    }
    const tr = el("tr", {}, el("td", { text: info.label }));
    for (const s of g.sectors) {
      const v = g.matrix[tk]?.[s.key];
      const td = el("td", { class: "num cell" + (v != null && Math.abs(v) >= 0.2 ? " strong" : ""),
        title: `${info.label} → ${s.label} next session: ${v == null ? "n/a" : v.toFixed(2)}`,
        text: v == null ? "" : v.toFixed(2).replace(/^(-?)0\./, "$1.") });
      if (v != null) td.style.background = corrColor(v);
      tr.append(td);
    }
    rows.push(tr);
  }
  t.tBodies[0].replaceChildren(...rows);
}

function renderLog() {
  const g = DATA.global;
  const fs = document.getElementById("g-f-log").value;
  const only = document.getElementById("g-f-calls").checked;
  const rows = [];
  for (const s of g.sectors) {
    if (fs && s.key !== fs) continue;
    for (const r of s.log) if (!only || r.call !== "Neutral") rows.push({ ...r, label: s.label });
  }
  rows.sort((a, b) => b.date.localeCompare(a.date) || a.label.localeCompare(b.label));
  const shown = rows.slice(0, 600);
  const tb = document.querySelector("#g-log tbody");
  tb.replaceChildren(...shown.map((r) => {
    const res = r.call === "Neutral" ? ["—", ""] : (r.call === "Up") === (r.actual > 0) ? ["✓ right", "status-ok"] : ["✗ wrong", "status-err"];
    return el("tr", {},
      el("td", { text: fmtDay(r.date) }),
      el("td", { text: r.label }),
      el("td", {}, el("span", { class: callClass(r.call), text: CALL_LABEL[r.call] })),
      el("td", { class: "num " + signCls(r.exp), text: pctN(r.exp, 2) }),
      el("td", { class: "num", text: rate(r.p_up) }),
      el("td", { class: "num " + signCls(r.actual), text: pctN(r.actual, 2) }),
      el("td", { class: res[1], text: res[0] }),
      el("td", { class: "small", text: r.cues.map((c) => `${gLabel(c.g)} ${pctN(c.move, 1)}`).join(" · ") }));
  }));
  if (!shown.length) tb.append(el("tr", {}, el("td", { colspan: 8, class: "small", text: "No rows." })));
}

async function load() {
  try {
    const res = await fetch("data.json", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    DATA = await res.json();
    render();
  } catch (e) {
    document.getElementById("updated").textContent = "Could not load data (" + e.message + ")";
  }
}

async function refresh() {
  const btn = document.getElementById("refresh");
  btn.disabled = true;
  btn.textContent = "Refreshing…";
  try {
    await fetch("api/refresh", { method: "POST" });
    for (;;) {
      await new Promise((r) => setTimeout(r, 3000));
      const st = await (await fetch("api/status", { cache: "no-store" })).json();
      if (!st.running) break;
    }
    await load();
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh now";
  }
}

// ---------- wiring ----------
{
  // ?lookback=today|24h|72h in the URL wins (shareable), else the viewer's last choice.
  let v = new URLSearchParams(location.search).get("lookback");
  try { v = v || localStorage.getItem("lookback"); } catch (_) {}
  if (["today", "24h", "72h"].includes(v)) document.getElementById("lookback").value = v;
}
document.getElementById("lookback").addEventListener("change", (e) => {
  try { localStorage.setItem("lookback", e.target.value); } catch (_) {}
  render();
});
for (const id of ["f-search", "f-action", "f-horizon", "f-source", "f-min"]) {
  document.getElementById(id).addEventListener("input", render);
}
document.querySelectorAll("#all-table th[data-k]").forEach((th) => th.addEventListener("click", () => {
  if (sortKey === th.dataset.k) sortDir = -sortDir; else { sortKey = th.dataset.k; sortDir = th.dataset.k === "published" || th.dataset.k === "n" ? -1 : 1; }
  render();
}));
document.getElementById("refresh").addEventListener("click", refresh);
function setTab(t, push = true) {
  TAB = TABS.includes(t) ? t : "all";
  try { localStorage.setItem("tab", TAB); } catch (_) {}
  if (push) history.replaceState(null, "", "#" + TAB);
  render();
}
document.querySelectorAll(".tabs [role=tab]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
window.addEventListener("hashchange", () => setTab(location.hash.slice(1), false));
{
  let t = location.hash.slice(1);
  try { t = t || localStorage.getItem("tab"); } catch (_) {}
  TAB = TABS.includes(t) ? t : "all";
}
document.addEventListener("click", (e) => {
  const w = e.target.closest("[data-widen]");
  if (w) { const lb = document.getElementById("lookback"); lb.value = "72h"; lb.dispatchEvent(new Event("change")); }
  const pill = e.target.closest("[data-sector]");
  if (pill) {
    e.preventDefault();
    const card = document.getElementById("sec-" + pill.dataset.sector);
    if (card) { card.scrollIntoView({ behavior: "smooth", block: "center" }); card.classList.add("flash"); setTimeout(() => card.classList.remove("flash"), 1200); }
  }
});
for (const id of ["g-f-sector", "g-f-market"]) document.getElementById(id).addEventListener("input", () => DATA && renderPairs());
for (const id of ["g-f-log", "g-f-calls"]) document.getElementById(id).addEventListener("input", () => DATA && renderLog());
load();
setInterval(load, 5 * 60 * 1000); // pick up scheduled scrapes without a manual reload
