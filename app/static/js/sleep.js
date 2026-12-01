// Sleep page: one night at a time (stages, heart rate and SpO2 on one clock, with a shared
// cursor), then the same signals night after night, then how they relate to each other.
import uPlot from "../vendor/uPlot.esm.js";
import { cssVar, esc, setTimeZone, fmtDate, fmtTime, fmtDuration, relTime } from "./format.js";
import { withAlpha } from "./rowchart.js";

const $ = (id) => document.getElementById(id);
const PREFS_KEY = "fahr.sleep.prefs.v1";
const prefs = Object.assign({ range: 30, sx: "deep_min", sy: "hr_low" }, loadPrefs());
function loadPrefs() { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; } }
function savePrefs() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* private mode */ } }

const STAGE = {
  AWAKE: { label: "Awake", v: "--st-awake" },
  REM: { label: "REM", v: "--st-rem" },
  LIGHT: { label: "Light", v: "--st-light" },
  DEEP: { label: "Deep", v: "--st-deep" },
  RESTLESS: { label: "Restless", v: "--st-rem" },
  ASLEEP: { label: "Asleep", v: "--st-light" },
};
const LANES = { STAGES: ["AWAKE", "REM", "LIGHT", "DEEP"], CLASSIC: ["AWAKE", "RESTLESS", "ASLEEP"] };
const STACK = { STAGES: ["DEEP", "LIGHT", "REM", "AWAKE"], CLASSIC: ["ASLEEP", "RESTLESS", "AWAKE"] };
const stageColor = (s) => cssVar(STAGE[s]?.v || "--muted");
const lanesFor = (type) => LANES[type] || LANES.STAGES;

let data = null;               // /api/sleep
let nights = [];               // newest first
let sel = 0;                   // index into nights
const details = new Map();     // night -> /api/sleep/night/{night}
let lastStatus = null;
const charts = { night: [], trend: [], scatter: null };

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
  const body = r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error(body?.detail || body || `HTTP ${r.status}`);
  return body;
}

// ------------------------------------------------------------- formatting ----
const nightTs = (night) => Date.parse(`${night}T12:00:00Z`) / 1000;
const dayFmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const dowFmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
const shortTime = (ts) => fmtTime(ts).replace(":00", "");
const num = (v, d = 1) => (v == null ? "–" : (+v).toFixed(d).replace(/\.0$/, ""));
const signed = (v, d = 1) => (v == null ? "" : `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}`);
function hm(min) {
  if (min == null) return "–";
  min = Math.round(min);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} m`;
}
function clockFromAnchor(h) {
  // Hours after 18:00 → clock time, independent of time zone.
  const m = Math.round((18 + h) * 60) % 1440;
  const hh = Math.floor(m / 60), mm = m % 60;
  return `${hh % 12 || 12}:${String(mm).padStart(2, "0")} ${hh < 12 ? "AM" : "PM"}`;
}
function fmtMetric(key, v) {
  const meta = data.correlations.metrics.find((m) => m.key === key);
  if (v == null) return "–";
  switch (meta?.unit) {
    case "min": return hm(v);
    case "clock": return clockFromAnchor(v);
    case "bpm": return `${num(v)} bpm`;
    case "%": return `${num(v)}%`;
    default: return num(v);
  }
}
const median = (xs) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};

// --------------------------------------------------------- chart helpers ----
const AXIS_FONT = "11px system-ui";
function hourSplits(lo, hi, px) {
  const step = [1, 2, 3, 4, 6].find((s) => (hi - lo) / s <= Math.max(2, Math.floor(px / 60))) || 6;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
  return out;
}
function niceSplits(min, max, px, steps = [1, 2, 5, 10, 20, 50]) {
  const step = steps.find((s) => (max - min) / s <= Math.max(2, Math.floor(px / 26))) || steps[steps.length - 1];
  const out = [];
  // Leave out a label sitting exactly on the bottom edge: it collides with the time axis.
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) if (v > min + 1e-9) out.push(+v.toFixed(3));
  return out;
}
function clip(u, fn) {
  const { ctx } = u, { left, top, width, height } = u.bbox;
  ctx.save(); ctx.beginPath(); ctx.rect(left, top, width, height); ctx.clip();
  fn(ctx, u.bbox);
  ctx.restore();
}
function roundRect(ctx, x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function attachTouch(u) {
  const move = (e) => {
    const t = e.touches[0];
    if (!t) return;
    const r = u.over.getBoundingClientRect();
    u.setCursor({ left: t.clientX - r.left, top: t.clientY - r.top });
  };
  u.over.addEventListener("touchstart", move, { passive: true });
  u.over.addEventListener("touchmove", move, { passive: true });
}
function destroyAll(list) { list.forEach((c) => c.destroy()); list.length = 0; }
const size = (el, h) => ({ width: el.clientWidth || 300, height: el.clientHeight || h });

// ----------------------------------------------------------- the night ----
async function selectNight(i, { scroll = false } = {}) {
  if (!nights.length) return;
  sel = Math.max(0, Math.min(nights.length - 1, i));
  const n = nights[sel];
  history.replaceState(null, "", `#${n.night}`);
  $("prevNight").disabled = sel >= nights.length - 1;
  $("nextNight").disabled = sel <= 0;
  $("nightPick").value = n.night;
  renderNightHead(n);
  if (scroll) document.querySelector(".night").scrollIntoView({ behavior: "smooth", block: "start" });
  let d = details.get(n.night);
  if (!d) {
    try { d = await api(`/api/sleep/night/${n.night}`); details.set(n.night, d); }
    catch (e) { showBanner(`<p><b>Couldn't load that night.</b> ${esc(e.message)}</p>`); return; }
  }
  if (nights[sel]?.night !== n.night) return; // moved on while loading
  renderNightCharts(d);
  redrawTrends();
}

function usual(key) { return median(nights.slice(0, 30).map((x) => x.metrics[key])); }

function renderNightHead(n) {
  const m = n.metrics;
  $("nightTitle").textContent = fmtDate(nightTs(n.night));
  const naps = n.naps ? ` · plus ${n.naps === 1 ? "a nap" : `${n.naps} naps`} (${hm(n.nap_minutes)})` : "";
  $("nightSub").textContent = `${fmtTime(n.start_ts)} → ${fmtTime(n.end_ts)} · ${hm(m.in_bed_min)} in bed${naps}`;

  const vs = (key, v, unit, d = 0) => {
    const u = usual(key);
    if (u == null || v == null || nights.length < 5) return "";
    const diff = v - u;
    return Math.abs(diff) < (d ? 0.05 : 0.5) ? "same as usual" : `${signed(diff, d)}${unit} vs usual`;
  };
  const tile = (label, value, sub, swatch) => `<div class="tile"><div class="k">${swatch ? `<span class="sw" style="--c:${stageColor(swatch)}"></span>` : ""}${label}</div>
      <div class="v">${value}</div><div class="s">${sub || "&nbsp;"}</div></div>`;
  const pctOf = (x) => (x != null && m.asleep_min ? ` · ${Math.round((100 * x) / m.asleep_min)}%` : "");
  const tiles = [tile("Asleep", hm(m.asleep_min), `${num(m.efficiency, 0)}% efficient · ${vs("asleep_min", m.asleep_min, " min")}`)];
  if (n.sleep_type !== "CLASSIC") {
    tiles.push(tile("Deep", hm(m.deep_min), `${vs("deep_min", m.deep_min, " min") || "&nbsp;"}${pctOf(m.deep_min)}`, "DEEP"));
    tiles.push(tile("REM", hm(m.rem_min), `${vs("rem_min", m.rem_min, " min") || "&nbsp;"}${pctOf(m.rem_min)}`, "REM"));
  }
  tiles.push(tile("Heart rate", m.hr_avg != null ? `${num(m.hr_avg, 0)} <small>bpm avg</small>` : "–",
    m.hr_low != null ? `lowest <b>${num(m.hr_low, 0)}</b> · ${vs("hr_low", m.hr_low, " bpm", 1)}` : (n.hr_status === "pending" ? "loading…" : "no readings")));
  tiles.push(tile("SpO2", m.spo2_avg != null ? `${num(m.spo2_avg)}<small>% avg</small>` : "–",
    m.spo2_min != null ? `lowest <b>${num(m.spo2_min, 0)}%</b> · <b>${m.spo2_low_min}</b> min &lt; ${data.low_pct}%` : "no readings"));
  tiles.push(tile("HR ↔ SpO2", m.hr_spo2_r != null ? signed(m.hr_spo2_r, 2) : "–",
    m.hr_spo2_r != null ? `minute by minute · ${Math.abs(m.hr_spo2_r) < 0.1 ? "no real link" : m.hr_spo2_r < 0 ? "HR up, SpO2 down" : "move together"}` : "not enough overlap"));
  $("tiles").innerHTML = tiles.join("");

  const lanes = STACK[n.sleep_type] || STACK.STAGES;
  const parts = [...lanes].reverse().map((s) => [s, m.by_stage[s]?.minutes || 0]).filter(([, v]) => v > 0);
  const total = parts.reduce((a, [, v]) => a + v, 0) || 1;
  // Bar runs in the hypnogram's top-to-bottom order: Awake, REM, Light, Deep.
  const order = lanesFor(n.sleep_type);
  $("stageBar").innerHTML = order.filter((s) => m.by_stage[s]?.minutes)
    .map((s) => `<span style="--c:${stageColor(s)};flex:${m.by_stage[s].minutes / total}" title="${STAGE[s].label} ${hm(m.by_stage[s].minutes)}"></span>`).join("");
  void parts;

  $("stageLegend").innerHTML = order.map((s) => `<span class="item"><span class="sw" style="--c:${stageColor(s)}"></span>${STAGE[s].label}</span>`).join("");

  // By-stage table: time, share, HR and SpO2 with the difference from the night's average.
  const rows = order.filter((s) => m.by_stage[s]).map((s) => {
    const b = m.by_stage[s];
    const share = Math.round((100 * b.minutes) / (m.in_bed_min || 1));
    const dh = b.hr_avg != null && m.hr_avg != null && s !== "AWAKE" ? `<span class="delta">${signed(b.hr_avg - m.hr_avg)}</span>` : "";
    const ds = b.spo2_avg != null && m.spo2_avg != null ? `<span class="delta">${signed(b.spo2_avg - m.spo2_avg)}</span>` : "";
    return `<tr><td class="name"><span class="sw" style="--c:${stageColor(s)}"></span>${STAGE[s].label}</td>
      <td>${hm(b.minutes)}</td>
      <td class="bar"><div class="track"><span style="--c:${stageColor(s)};width:${share}%"></span></div></td>
      <td>${share}%</td>
      <td>${b.hr_avg != null ? `${num(b.hr_avg)} bpm ${dh}` : "–"}</td>
      <td>${b.spo2_avg != null ? `${num(b.spo2_avg)}% ${ds}` : "–"}</td></tr>`;
  });
  $("byStage").innerHTML = `<thead><tr><th>Stage</th><th>Time</th><th></th><th>Share</th><th>Avg HR</th><th>Avg SpO2</th></tr></thead><tbody>${rows.join("")}</tbody>`;
}

function stageTintPlugin(d, xOf, alphaVar = "--st-tint") {
  return { hooks: { drawClear: [(u) => clip(u, (ctx, bb) => {
    const a = parseFloat(cssVar(alphaVar)) || 0.1;
    for (const [s, e, t] of d.stages) {
      if (t === "LIGHT" || t === "ASLEEP") continue; // the most common stage stays plain so the others stand out
      const x0 = u.valToPos(xOf(s), "x", true), x1 = u.valToPos(xOf(e), "x", true);
      ctx.fillStyle = withAlpha(stageColor(t), a);
      ctx.fillRect(x0, bb.top, Math.max(1, x1 - x0), bb.height);
    }
  })] } };
}
function hLinePlugin(value, colorVar, dashed = true) {
  return { hooks: { draw: [(u) => {
    if (value == null) return;
    clip(u, (ctx, bb) => {
      const y = Math.round(u.valToPos(value, "y", true)) + 0.5;
      ctx.strokeStyle = cssVar(colorVar);
      ctx.lineWidth = devicePixelRatio;
      if (dashed) ctx.setLineDash([4 * devicePixelRatio, 4 * devicePixelRatio]);
      ctx.beginPath(); ctx.moveTo(bb.left, y); ctx.lineTo(bb.left + bb.width, y); ctx.stroke();
    });
  }] } };
}
function lowBandPlugin(low) {
  return { hooks: { drawClear: [(u) => clip(u, (ctx, bb) => {
    const y0 = u.valToPos(low, "y", true);
    ctx.fillStyle = withAlpha(cssVar("--spo2-low"), 0.12);
    ctx.fillRect(bb.left, y0, bb.width, bb.top + bb.height - y0);
  })] } };
}

function withGaps(ts, vals, gap, xOf) {
  const xs = [], ys = [];
  let prev = null;
  for (let i = 0; i < ts.length; i++) {
    if (prev !== null && ts[i] - prev > gap) { xs.push(xOf(prev + 30)); ys.push(null); }
    xs.push(xOf(ts[i])); ys.push(vals[i]);
    prev = ts[i];
  }
  return [xs, ys];
}

function nearest(ts, t, maxGap) {
  let lo = 0, hi = ts.length - 1;
  if (hi < 0) return -1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ts[mid] < t) lo = mid + 1; else hi = mid; }
  let best = lo;
  if (lo > 0 && Math.abs(ts[lo - 1] - t) < Math.abs(ts[lo] - t)) best = lo - 1;
  return Math.abs(ts[best] - t) <= maxGap ? best : -1;
}
function stageAt(d, t) {
  for (const [s, e, k] of d.stages) if (t >= s && t < e) return k;
  return null;
}

function renderNightCharts(d) {
  destroyAll(charts.night);
  const n = nights[sel];
  const A = d.anchor_ts;
  const xOf = (ts) => (ts - A) / 3600;
  const pad = 10 * 60;
  const xMin = xOf(d.start_ts - pad), xMax = xOf(d.end_ts + pad);
  const fg = cssVar("--muted"), grid = cssVar("--grid");
  const xAxis = (show = true) => ({
    show, stroke: fg, grid: { stroke: grid }, ticks: { show: false }, font: AXIS_FONT, size: show ? 22 : 0, gap: 2,
    splits: (u) => hourSplits(xMin, xMax, u.bbox.width / devicePixelRatio),
    values: (u, vals) => vals.map((v) => shortTime(A + v * 3600)),
  });
  const Y_SIZE = 46;
  const cursor = { y: false, points: { size: 7 }, drag: { x: false, y: false, setScale: false },
    sync: { key: "night", setSeries: false } };
  const common = { legend: { show: false }, select: { show: false }, cursor, padding: [6, 14, 0, 0] };
  const readout = (u) => {
    const left = u.cursor.left;
    if (left == null || left < 0) return;
    const t = A + u.posToVal(left, "x") * 3600;
    if (t < d.start_ts || t > d.end_ts) { $("readout").innerHTML = `<b>${fmtTime(t)}</b><span class="muted">outside sleep</span>`; return; }
    const st = stageAt(d, t);
    const hi = nearest(d.hr.ts, t - 30, 90), si = nearest(d.spo2.ts, t, 90);
    $("readout").innerHTML = `<b>${fmtTime(t)}</b>`
      + (st ? `<span class="stage"><span class="sw" style="--c:${stageColor(st)}"></span>${STAGE[st].label}</span>` : "")
      + `<span>HR <b>${hi >= 0 ? num(d.hr.bpm[hi], 0) : "–"}</b> bpm</span>`
      + `<span>SpO2 <b>${si >= 0 ? num(d.spo2.pct[si]) : "–"}</b>%</span>`;
  };
  const readoutPlugin = { hooks: { setCursor: [readout] } };

  // 1. Hypnogram: one lane per stage, blocks with a hairline step between them.
  const lanes = lanesFor(d.sleep_type);
  const hy = $("hypno");
  const hypno = new uPlot({
    ...common, ...size(hy, 118),
    scales: { x: { time: false, range: () => [xMin, xMax] }, y: { range: () => [lanes.length, 0] } },
    axes: [xAxis(true), { stroke: fg, grid: { show: false }, ticks: { show: false }, font: AXIS_FONT, size: Y_SIZE, gap: 4,
      splits: () => lanes.map((_, i) => i + 0.5), values: () => lanes.map((s) => STAGE[s].label) }],
    series: [{}, { stroke: "transparent", points: { show: false } }],
    plugins: [readoutPlugin, { hooks: { draw: [(u) => clip(u, (ctx) => {
      const laneH = Math.abs(u.valToPos(1, "y", true) - u.valToPos(0, "y", true));
      const gap = 2 * devicePixelRatio;
      // faint lane guides
      ctx.fillStyle = cssVar("--grid");
      lanes.forEach((_, i) => { const y = u.valToPos(i, "y", true); ctx.fillRect(u.bbox.left, y + gap / 2, u.bbox.width, laneH - gap); });
      // step line between consecutive stages
      ctx.strokeStyle = withAlpha(cssVar("--muted").startsWith("#") ? cssVar("--muted") : "#888888", 0.5);
      ctx.lineWidth = devicePixelRatio;
      ctx.beginPath();
      d.stages.forEach(([s, , t], i) => {
        const li = lanes.indexOf(t); if (li < 0 || i === 0) return;
        const prev = lanes.indexOf(d.stages[i - 1][2]);
        const x = Math.round(u.valToPos(xOf(s), "x", true)) + 0.5;
        ctx.moveTo(x, u.valToPos(Math.min(prev, li) + 0.5, "y", true));
        ctx.lineTo(x, u.valToPos(Math.max(prev, li) + 0.5, "y", true));
      });
      ctx.stroke();
      for (const [s, e, t] of d.stages) {
        const li = lanes.indexOf(t); if (li < 0) continue;
        const x0 = u.valToPos(xOf(s), "x", true), x1 = u.valToPos(xOf(e), "x", true);
        const y = u.valToPos(li, "y", true) + gap;
        ctx.fillStyle = stageColor(t);
        roundRect(ctx, x0, y, Math.max(devicePixelRatio, x1 - x0), laneH - 2 * gap, 3 * devicePixelRatio);
        ctx.fill();
      }
    })] } }],
  }, [[xMin, xMax], [null, null]], hy);

  // 2. Heart rate over faint stage bands.
  const hrBox = $("hrChart");
  const hrPh = hrBox.querySelector(".placeholder");
  const [hx, hy2] = withGaps(d.hr.ts.map((t) => t + 30), d.hr.bpm, 180, xOf);
  const bpms = d.hr.bpm.filter((v) => v != null);
  const hLo = bpms.length ? Math.floor((Math.min(...bpms) - 3) / 5) * 5 : 40;
  const hHi = bpms.length ? Math.ceil((Math.max(...bpms) + 3) / 5) * 5 : 90;
  hrPh.hidden = bpms.length > 0;
  hrPh.textContent = n.hr_status === "pending" ? "Heart rate for this night is still loading…" : "No heart-rate readings for this night";
  const hr = new uPlot({
    ...common, ...size(hrBox, 170),
    scales: { x: { time: false, range: () => [xMin, xMax] }, y: { range: () => [hLo, hHi] } },
    axes: [xAxis(true), { stroke: fg, grid: { stroke: grid }, ticks: { show: false }, font: AXIS_FONT, size: Y_SIZE, gap: 4,
      splits: (u) => niceSplits(hLo, hHi, u.bbox.height / devicePixelRatio) }],
    series: [{}, { stroke: cssVar("--line"), width: 1.5, spanGaps: false, points: { show: false } }],
    plugins: [stageTintPlugin(d, xOf), hLinePlugin(d.metrics.hr_avg, "--avg"), readoutPlugin],
  }, [hx.length ? hx : [xMin], hy2.length ? hy2 : [null]], hrBox);

  // 3. SpO2 with the low band.
  const spBox = $("spo2Chart");
  const spPh = spBox.querySelector(".placeholder");
  const [sx, sy] = withGaps(d.spo2.ts, d.spo2.pct, d.spo2_gap_seconds || 600, xOf);
  const pcts = d.spo2.pct.filter((v) => v != null);
  const sLo = Math.max(50, Math.min(88, pcts.length ? Math.floor((Math.min(...pcts) - 1) / 2) * 2 : 88));
  spPh.hidden = pcts.length > 0;
  spPh.textContent = "No SpO2 readings for this night";
  const sp = new uPlot({
    ...common, ...size(spBox, 140),
    scales: { x: { time: false, range: () => [xMin, xMax] }, y: { range: () => [sLo, 100] } },
    axes: [xAxis(true), { stroke: fg, grid: { stroke: grid }, ticks: { show: false }, font: AXIS_FONT, size: Y_SIZE, gap: 4,
      splits: (u) => niceSplits(sLo, 100, u.bbox.height / devicePixelRatio), values: (u, v) => v.map((x) => `${x}%`) }],
    series: [{}, { stroke: cssVar("--line"), width: 1.5, spanGaps: false, points: { show: false } }],
    plugins: [stageTintPlugin(d, xOf), lowBandPlugin(d.low_pct), hLinePlugin(d.metrics.spo2_avg, "--avg"), readoutPlugin],
  }, [sx.length ? sx : [xMin], sy.length ? sy : [null]], spBox);

  charts.night.push(hypno, hr, sp);
  charts.night.forEach(attachTouch);
  const reset = () => { $("readout").innerHTML = `<span class="muted">Move across the charts to read a moment</span>`; };
  charts.night.forEach((c) => c.over.addEventListener("mouseleave", reset));
  reset();
}

// --------------------------------------------------------- across nights ----
function trendNights() {
  const list = prefs.range ? nights.slice(0, prefs.range) : nights.slice();
  return list.reverse(); // oldest → newest
}

function selectedMarker(pts) {
  return { hooks: { drawClear: [(u) => {
    const n = nights[sel];
    if (!n || !pts.some((p) => p.night === n.night)) return;
    clip(u, (ctx, bb) => {
      const x = u.valToPos(nightTs(n.night), "x", true);
      const w = Math.max(6 * devicePixelRatio, dayPx(u) * 0.9);
      ctx.fillStyle = withAlpha(cssVar("--accent"), 0.12);
      ctx.fillRect(x - w / 2, bb.top, w, bb.height);
    });
  }] } };
}
const dayPx = (u) => Math.abs(u.valToPos(86400, "x", true) - u.valToPos(0, "x", true));

function renderTrends() {
  destroyAll(charts.trend);
  const pts = trendNights();
  if (!pts.length) return;
  const xs = pts.map((n) => nightTs(n.night));
  const xMin = xs[0] - 43200, xMax = xs[xs.length - 1] + 43200;
  const fg = cssVar("--muted"), grid = cssVar("--grid");
  const Y_SIZE = 46;
  const xAxis = { stroke: fg, grid: { show: false }, ticks: { show: false }, font: AXIS_FONT, size: 22, gap: 2,
    values: (u, vals) => vals.map((v) => dayFmt.format(new Date(v * 1000))) };
  const cursor = { y: false, points: { size: 6 }, drag: { x: false, y: false, setScale: false }, sync: { key: "trend", setSeries: false } };
  const common = { legend: { show: false }, select: { show: false }, cursor, padding: [6, 14, 0, 0] };
  const readout = { hooks: { setCursor: [(u) => {
    const i = u.cursor.idx;
    if (i == null) return;
    const n = pts[i], m = n.metrics;
    $("trendReadout").innerHTML = `<b>${dowFmt.format(new Date(nightTs(n.night) * 1000))}</b>`
      + `<span>asleep <b>${hm(m.asleep_min)}</b></span>`
      + (m.deep_min != null ? `<span class="stage"><span class="sw" style="--c:${stageColor("DEEP")}"></span>deep <b>${hm(m.deep_min)}</b></span>` : "")
      + (m.rem_min != null ? `<span class="stage"><span class="sw" style="--c:${stageColor("REM")}"></span>REM <b>${hm(m.rem_min)}</b></span>` : "")
      + `<span>HR <b>${num(m.hr_avg, 0)}</b> (low ${num(m.hr_low, 0)})</span>`
      + `<span>SpO2 <b>${num(m.spo2_avg)}%</b></span>`;
  }] } };
  const clickToOpen = (u) => u.over.addEventListener("click", () => {
    const i = u.cursor.idx;
    if (i == null) return;
    selectNight(nights.findIndex((n) => n.night === pts[i].night), { scroll: true });
  });

  // Stacked stage bars, hours.
  const tot = pts.map((n) => (n.metrics.in_bed_min || 0) / 60);
  const yMax = Math.max(8, Math.ceil(Math.max(...tot)));
  const sBox = $("tStages");
  const stages = new uPlot({
    ...common, ...size(sBox, 180),
    scales: { x: { time: true, range: () => [xMin, xMax] }, y: { range: () => [0, yMax] } },
    axes: [xAxis, { stroke: fg, grid: { stroke: grid }, ticks: { show: false }, font: AXIS_FONT, size: Y_SIZE, gap: 4,
      splits: (u) => niceSplits(0, yMax, u.bbox.height / devicePixelRatio, [1, 2, 4]), values: (u, v) => v.map((x) => `${x} h`) }],
    series: [{}, { stroke: "transparent", points: { show: false } }],
    plugins: [selectedMarker(pts), readout, { hooks: { draw: [(u) => clip(u, (ctx) => {
      const w = Math.max(2 * devicePixelRatio, Math.min(22 * devicePixelRatio, dayPx(u) - 2 * devicePixelRatio));
      const gap = devicePixelRatio * (w > 6 * devicePixelRatio ? 2 : 1);
      pts.forEach((n, i) => {
        const x = u.valToPos(xs[i], "x", true) - w / 2;
        let acc = 0;
        const order = STACK[n.sleep_type] || STACK.STAGES;
        const segs = order.map((s) => [s, (n.metrics.by_stage[s]?.minutes || 0) / 60]).filter(([, v]) => v > 0);
        segs.forEach(([s, v], k) => {
          const y0 = u.valToPos(acc, "y", true), y1 = u.valToPos(acc + v, "y", true);
          acc += v;
          ctx.fillStyle = stageColor(s);
          const top = y1 + (k < segs.length - 1 ? gap / 2 : 0), bottom = y0 - (k > 0 ? gap / 2 : 0);
          if (k === segs.length - 1) { roundRect(ctx, x, top, w, bottom - top, Math.min(4 * devicePixelRatio, w / 2)); ctx.fill(); }
          else ctx.fillRect(x, top, w, Math.max(0, bottom - top));
        });
      });
    })] } }],
  }, [xs, tot], sBox);

  // Heart rate: average and lowest, same bpm scale.
  const avg = pts.map((n) => n.metrics.hr_avg), low = pts.map((n) => n.metrics.hr_low);
  const hv = [...avg, ...low].filter((v) => v != null);
  const hLo = hv.length ? Math.floor((Math.min(...hv) - 2) / 5) * 5 : 40, hHi = hv.length ? Math.ceil((Math.max(...hv) + 2) / 5) * 5 : 80;
  const line = cssVar("--line"), dim = cssVar("--avg");
  const ptsShow = pts.length <= 45;
  const hBox = $("tHr");
  const hr = new uPlot({
    ...common, ...size(hBox, 150),
    scales: { x: { time: true, range: () => [xMin, xMax] }, y: { range: () => [hLo, hHi] } },
    axes: [xAxis, { stroke: fg, grid: { stroke: grid }, ticks: { show: false }, font: AXIS_FONT, size: Y_SIZE, gap: 4,
      splits: (u) => niceSplits(hLo, hHi, u.bbox.height / devicePixelRatio) }],
    series: [{},
      { stroke: line, width: 2, spanGaps: true, points: { show: ptsShow, size: 5, fill: line, stroke: line } },
      { stroke: dim, width: 1.5, dash: [5, 4], spanGaps: true, points: { show: false } }],
    plugins: [selectedMarker(pts), readout],
  }, [xs, avg, low], hBox);

  // SpO2: average and lowest.
  const sAvg = pts.map((n) => n.metrics.spo2_avg), sMin = pts.map((n) => n.metrics.spo2_min);
  const sv = [...sAvg, ...sMin].filter((v) => v != null);
  const sLo = Math.max(50, Math.min(88, sv.length ? Math.floor((Math.min(...sv) - 1) / 2) * 2 : 88));
  const pBox = $("tSpo2");
  const sp = new uPlot({
    ...common, ...size(pBox, 150),
    scales: { x: { time: true, range: () => [xMin, xMax] }, y: { range: () => [sLo, 100] } },
    axes: [xAxis, { stroke: fg, grid: { stroke: grid }, ticks: { show: false }, font: AXIS_FONT, size: Y_SIZE, gap: 4,
      splits: (u) => niceSplits(sLo, 100, u.bbox.height / devicePixelRatio), values: (u, v) => v.map((x) => `${x}%`) }],
    series: [{},
      { stroke: line, width: 2, spanGaps: true, points: { show: ptsShow, size: 5, fill: line, stroke: line } },
      { stroke: dim, width: 1.5, dash: [5, 4], spanGaps: true, points: { show: false } }],
    plugins: [lowBandPlugin(data.low_pct), selectedMarker(pts), readout],
  }, [xs, sAvg, sMin], pBox);

  charts.trend.push(stages, hr, sp);
  charts.trend.forEach((c) => { attachTouch(c); clickToOpen(c); });
  const reset = () => { $("trendReadout").innerHTML = `<span class="muted">Tap a night to open it above</span>`; };
  charts.trend.forEach((c) => c.over.addEventListener("mouseleave", reset));
  reset();
}
function redrawTrends() { charts.trend.forEach((c) => c.redraw(false)); if (charts.scatter) charts.scatter.redraw(false); }

// ------------------------------------------------------------ connections ----
function renderInsights() {
  const list = data.insights;
  $("insights").innerHTML = list.length ? list.map((x, i) => `<li class="${x.kind}" data-i="${i}">
      <div class="t">${esc(x.text)}</div><div class="d">${esc(x.detail)}</div></li>`).join("")
    : `<li class="none"><div class="t">Not enough nights yet to spot patterns.</div><div class="d">Findings appear after about ${data.correlations.min_nights} nights with heart rate and SpO2.</div></li>`;
  $("insights").querySelectorAll("li.corr").forEach((li) => li.onclick = () => {
    const x = list[+li.dataset.i];
    setScatter(x.a, x.b, true);
  });
}

function renderProfile() {
  const prof = data.stage_profile;
  const order = [...new Set([...LANES.STAGES, ...LANES.CLASSIC])].filter((s) => prof.some((p) => p.stage === s));
  const draw = (box, key, deltaKey, unit, d) => {
    const rows = order.map((s) => prof.find((p) => p.stage === s)).filter((p) => p && p[key] != null);
    if (!rows.length) { box.innerHTML = `<div class="muted small">No readings yet.</div>`; return; }
    const vals = rows.map((p) => p[key]);
    const lo = Math.min(...vals), hi = Math.max(...vals), span = Math.max(hi - lo, unit === "%" ? 1 : 4);
    const mid = (lo + hi) / 2, a = mid - span * 0.62, b = mid + span * 0.62;
    const pos = (v) => `${(100 * (v - a)) / (b - a)}%`;
    const avgAll = median(nights.map((n) => n.metrics[key === "hr_avg" ? "hr_avg" : "spo2_avg"]));
    box.innerHTML = rows.map((p) => `<div class="prow">
        <span class="name"><span class="sw" style="--c:${stageColor(p.stage)}"></span>${STAGE[p.stage].label}</span>
        <span class="track">${avgAll != null ? `<span class="avgmark" style="left:${pos(avgAll)}" title="Typical night average"></span>` : ""}
          <span class="stem" style="--c:${stageColor(p.stage)};left:${pos(Math.min(avgAll ?? p[key], p[key]))};width:calc(${pos(Math.max(avgAll ?? p[key], p[key]))} - ${pos(Math.min(avgAll ?? p[key], p[key]))})"></span>
          <span class="dot" style="--c:${stageColor(p.stage)};left:${pos(p[key])}"></span></span>
        <span class="val"><b>${num(p[key], d)}</b>${unit} <small>(${signed(p[deltaKey], d)})</small></span></div>`).join("");
  };
  draw($("profHr"), "hr_avg", "hr_delta", " bpm", 1);
  draw($("profSpo2"), "spo2_avg", "spo2_delta", "%", 1);
}

function divergingColor(r) {
  const t = Math.min(1, Math.abs(r));
  const mix = (c1, c2, k) => {
    const p = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
    const [a, b] = [p(c1), p(c2)];
    return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * k)).join(",")})`;
  };
  return mix(cssVar("--mid"), cssVar(r < 0 ? "--neg" : "--pos"), t);
}

function renderMatrix() {
  const ms = data.correlations.metrics, cells = data.correlations.cells, minN = data.correlations.min_nights;
  const get = (a, b) => cells.find((c) => (c.a === a && c.b === b) || (c.a === b && c.b === a));
  const box = $("matrix");
  box.style.gridTemplateColumns = `auto repeat(${ms.length - 1}, minmax(26px, 40px))`;
  let html = "";
  for (let i = 1; i < ms.length; i++) {
    html += `<div class="lab">${esc(ms[i].label)}</div>`;
    for (let j = 0; j < ms.length - 1; j++) {
      if (j >= i) { html += `<div class="blank"></div>`; continue; }
      const c = get(ms[i].key, ms[j].key);
      const r = c?.r;
      const weak = !c || c.n < minN;
      const on = (prefs.sx === ms[j].key && prefs.sy === ms[i].key) || (prefs.sx === ms[i].key && prefs.sy === ms[j].key);
      const txt = r == null ? "" : `${r < 0 ? "−" : ""}${Math.abs(r).toFixed(2).replace(/^0/, "")}`;
      html += `<button class="cell${weak ? " weak" : ""}${r != null && Math.abs(r) > 0.55 ? " dark" : ""}${on ? " on" : ""}"
        style="background:${r == null ? "var(--grid)" : divergingColor(r)}" data-x="${ms[j].key}" data-y="${ms[i].key}"
        title="${esc(ms[i].label)} vs ${esc(ms[j].label)}: r = ${r ?? "n/a"} over ${c?.n ?? 0} nights">${txt}</button>`;
    }
  }
  html += `<div></div>` + ms.slice(0, -1).map((m) => `<div class="collab">${esc(m.label)}</div>`).join("");
  box.innerHTML = html;
  box.querySelectorAll(".cell").forEach((b) => b.onclick = () => setScatter(b.dataset.x, b.dataset.y, false));
}

function setScatter(x, y, scroll) {
  prefs.sx = x; prefs.sy = y; savePrefs();
  $("sx").value = x; $("sy").value = y;
  renderMatrix();
  renderScatter();
  if (scroll) $("scatter").scrollIntoView({ behavior: "smooth", block: "center" });
}

function renderScatter() {
  if (charts.scatter) { charts.scatter.destroy(); charts.scatter = null; }
  const ms = data.correlations.metrics;
  const mx = ms.find((m) => m.key === prefs.sx) || ms[1], my = ms.find((m) => m.key === prefs.sy) || ms[7];
  const pts = nights.map((n) => ({ n, x: n.metrics[mx.key], y: n.metrics[my.key] }))
    .filter((p) => p.x != null && p.y != null).sort((a, b) => a.x - b.x || a.y - b.y);
  const box = $("scatter");
  if (pts.length < 3) {
    $("scatterCap").textContent = "Not enough nights with both values yet.";
    return;
  }
  // Least-squares line and Pearson r.
  const n = pts.length, sx = pts.reduce((a, p) => a + p.x, 0) / n, sy = pts.reduce((a, p) => a + p.y, 0) / n;
  let sxx = 0, syy = 0, sxy = 0;
  pts.forEach((p) => { sxx += (p.x - sx) ** 2; syy += (p.y - sy) ** 2; sxy += (p.x - sx) * (p.y - sy); });
  const slope = sxx ? sxy / sxx : 0, r = sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
  const strength = r == null ? "" : Math.abs(r) >= 0.6 ? "strong" : Math.abs(r) >= 0.4 ? "moderate" : Math.abs(r) >= 0.2 ? "weak" : "no real";
  $("scatterCap").innerHTML = r == null ? "" :
    `r = <b>${signed(r, 2)}</b> over ${n} nights · ${strength} ${r >= 0 ? "positive" : "negative"} link${n < data.correlations.min_nights ? " · too few nights to trust" : ""}`;

  const xsV = pts.map((p) => p.x), ysV = pts.map((p) => p.y);
  const padR = (lo, hi) => { const s = (hi - lo) || 1; return [lo - s * 0.08, hi + s * 0.08]; };
  const [xa, xb] = padR(Math.min(...xsV), Math.max(...xsV));
  const [ya, yb] = padR(Math.min(...ysV), Math.max(...ysV));
  const fg = cssVar("--muted"), grid = cssVar("--grid"), acc = cssVar("--accent");
  const splitsFor = (m, lo, hi) => (u) => {
    const px = (m === mx ? u.bbox.width : u.bbox.height) / devicePixelRatio;
    if (m.unit === "min") return niceSplits(lo, hi, px * 0.45, [15, 30, 60, 120]);
    if (m.unit === "clock") return niceSplits(lo, hi, px * 0.35, [0.25, 0.5, 1, 2]);
    return niceSplits(lo, hi, px * 0.6, [0.5, 1, 2, 5, 10, 20]);
  };
  const fmt = (m) => (u, vals) => vals.map((v) => (m.unit === "clock" ? clockFromAnchor(v) : m.unit === "min" ? (v >= 60 ? `${Math.floor(v / 60)}h${v % 60 ? String(Math.round(v % 60)).padStart(2, "0") : ""}` : `${Math.round(v)}m`) : `${num(v, 1)}${m.unit === "%" ? "%" : ""}`));
  const tip = box.querySelector(".tip");
  let ring = box.querySelector(".ring");
  if (!ring) { ring = document.createElement("div"); ring.className = "ring"; box.appendChild(ring); }
  ring.hidden = true;
  let hover = null;
  charts.scatter = new uPlot({
    ...size(box, 300), legend: { show: false }, select: { show: false }, padding: [8, 14, 0, 0],
    cursor: { x: false, y: false, points: { show: false }, drag: { x: false, y: false, setScale: false } },
    scales: { x: { time: false, range: () => [xa, xb] }, y: { range: () => [ya, yb] } },
    axes: [
      { stroke: fg, grid: { stroke: grid }, ticks: { show: false }, font: AXIS_FONT, size: 34, gap: 2, splits: splitsFor(mx, xa, xb), values: fmt(mx), label: mx.label, labelSize: 14, labelFont: "11px system-ui" },
      { stroke: fg, grid: { stroke: grid }, ticks: { show: false }, font: AXIS_FONT, size: 50, gap: 4, splits: splitsFor(my, ya, yb), values: fmt(my), label: my.label, labelSize: 14, labelFont: "11px system-ui" },
    ],
    series: [{}, { stroke: acc, fill: withAlpha(acc, 0.75), paths: () => null, points: { show: true, size: 8, width: 1, stroke: cssVar("--surface"), fill: withAlpha(acc, 0.8) } }],
    plugins: [{ hooks: {
      draw: [(u) => clip(u, (ctx) => {
        if (r == null) return;
        ctx.strokeStyle = cssVar("--fg");
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 1.5 * devicePixelRatio;
        ctx.setLineDash([6 * devicePixelRatio, 4 * devicePixelRatio]);
        ctx.beginPath();
        ctx.moveTo(u.valToPos(xa, "x", true), u.valToPos(sy + slope * (xa - sx), "y", true));
        ctx.lineTo(u.valToPos(xb, "x", true), u.valToPos(sy + slope * (xb - sx), "y", true));
        ctx.stroke();
        ctx.globalAlpha = 1; ctx.setLineDash([]);
        const cur = nights[sel];
        const p = pts.find((q) => q.n === cur);
        if (p) {
          const x = u.valToPos(p.x, "x", true), y = u.valToPos(p.y, "y", true);
          ctx.strokeStyle = cssVar("--fg"); ctx.lineWidth = 2 * devicePixelRatio;
          ctx.beginPath(); ctx.arc(x, y, 7 * devicePixelRatio, 0, 2 * Math.PI); ctx.stroke();
        }
      })],
      setCursor: [(u) => {
        // uPlot's own cursor index only looks at x, so nights sharing an x value would be
        // unreachable: pick the dot nearest the pointer in both directions instead.
        const { left, top } = u.cursor;
        let best = null, bestD = 24 ** 2;
        if (left != null && left >= 0) pts.forEach((q, k) => {
          const dx = u.valToPos(q.x, "x") - left, dy = u.valToPos(q.y, "y") - top;
          if (dx * dx + dy * dy < bestD) { bestD = dx * dx + dy * dy; best = k; }
        });
        hover = best;
        if (best == null) { tip.hidden = true; ring.hidden = true; u.over.style.cursor = ""; return; }
        const p = pts[best];
        ring.hidden = false;
        ring.style.left = `${u.valToPos(p.x, "x") + u.over.offsetLeft}px`;
        ring.style.top = `${u.valToPos(p.y, "y") + u.over.offsetTop}px`;
        u.over.style.cursor = "pointer";
        tip.hidden = false;
        tip.textContent = `${dayFmt.format(new Date(nightTs(p.n.night) * 1000))} · ${fmtMetric(mx.key, p.x)} · ${fmtMetric(my.key, p.y)}`;
        const x = u.valToPos(p.x, "x") + u.over.offsetLeft;
        tip.style.left = `${Math.min(Math.max(x, 90), u.root.clientWidth - 90)}px`;
      }],
    } }],
  }, [xsV, ysV], box);
  attachTouch(charts.scatter);
  charts.scatter.over.addEventListener("click", () => {
    if (hover != null) selectNight(nights.indexOf(pts[hover].n), { scroll: true });
  });
}

// ------------------------------------------------------------- page state ----
function renderAll() {
  const has = nights.length > 0;
  $("page").hidden = !has;
  renderEmpty();
  if (!has) return;
  $("nightPick").innerHTML = nights.map((n) => `<option value="${n.night}">${dowFmt.format(new Date(nightTs(n.night) * 1000))}</option>`).join("");
  const opts = data.correlations.metrics.map((m) => `<option value="${m.key}">${esc(m.label)}</option>`).join("");
  $("sx").innerHTML = opts; $("sy").innerHTML = opts;
  $("sx").value = prefs.sx; $("sy").value = prefs.sy;
  document.querySelectorAll(".lowPct").forEach((e) => { e.textContent = data.low_pct; });
  renderTrends();
  renderInsights();
  renderProfile();
  renderMatrix();
  renderScatter();
  selectNight(sel);
}

function renderEmpty() {
  const el = $("empty");
  if (nights.length) { el.hidden = true; return; }
  el.hidden = false;
  const s = lastStatus?.sync;
  if (lastStatus && lastStatus.auth !== "ok") el.innerHTML = `Connect your Google account on the <a href="./">Workouts</a> page first.`;
  else if (data && !data.scope_ok) el.textContent = "Sleep needs one more Google permission (see above).";
  else if (s?.running || (data && !data.backfill_complete)) el.textContent = "Loading your sleep history…";
  else el.textContent = "No sleep recorded yet. Wear the Fitbit Air to bed, let it sync to the Google Health app, then tap Sync now.";
}

async function loadData() {
  const keep = nights[sel]?.night || decodeURIComponent(location.hash.slice(1));
  data = await api("/api/sleep");
  nights = data.nights;
  details.clear();
  const i = nights.findIndex((n) => n.night === keep);
  sel = i >= 0 ? i : 0;
  renderAll();
  renderBanner();
}

// ------------------------------------------------------- status & sync ----
let pollTimer = null, lastKey = "";
async function refreshStatus() {
  let st;
  try { st = await api("/api/status"); } catch (e) { return showBanner(`Can't reach the app server: ${esc(e.message)}`); }
  if (st.tz !== lastStatus?.tz) setTimeZone(st.tz);
  lastStatus = st;
  const s = st.sync;
  $("syncNow").disabled = s.running || st.auth !== "ok";
  $("syncLabel").textContent = s.running ? "Syncing…" : `Synced ${relTime(s.last_synced_at)}`;
  $("progress").hidden = !s.running;
  if (s.running) $("progress").querySelector(".msg").textContent =
    (s.phase === "sleep" ? s.message || "Loading sleep…" : "Syncing workouts and SpO2 first, sleep next…") + " You can keep browsing.";
  const key = `${s.running}|${s.phase}`;
  if (key !== lastKey && (s.phase === "sleep" || !s.running)) { lastKey = key; await loadData().catch(() => {}); }
  clearTimeout(pollTimer);
  if (s.running) pollTimer = setTimeout(refreshStatus, 2500);
  renderBanner();
  renderEmpty();
}

function renderBanner() {
  const st = lastStatus;
  if (st && st.auth !== "ok") return showBanner(`<p><b>Google Health isn't connected.</b> Connect it on the <a href="./">Workouts</a> page, then come back.</p>`);
  if (data && !data.scope_ok) return showScopeBanner();
  if (st?.sync.error_kind === "rate") return showBanner(`<p><b>Google is rate-limiting requests.</b> Showing what's already synced.</p>`);
  if (data?.error) return showBanner(`<p><b>Couldn't load sleep.</b> ${esc(data.error)}</p>`);
  $("banner").hidden = true;
}
let bannerHtml = "";
function showBanner(html) {
  const b = $("banner");
  if (html !== bannerHtml) { b.innerHTML = html; bannerHtml = html; }
  b.hidden = false;
}

function showScopeBanner() {
  if (bannerHtml.includes("scopeOpen")) { $("banner").hidden = false; return; }
  showBanner(`<h2>Sleep needs one more permission</h2>
    <p>Your Google connection was set up before the Sleep page existed, so it can't read sleep yet. Workouts, heart rate and SpO2 keep working either way.</p>
    <ol class="scope-steps">
      <li><button class="btn small" id="scopeOpen">Open Google sign-in</button> Sign in and tick <b>every</b> box, including sleep.</li>
      <li>Copy the whole google.com address you land on and paste it here:</li>
    </ol>
    <input type="text" id="scopeCode" placeholder="https://www.google.com/?code=…" autocomplete="off" spellcheck="false">
    <div class="row-actions"><button class="btn small" id="scopeSubmit">Connect</button></div>
    <p id="scopeErr" class="error small" hidden></p>`);
  const err = (m) => { const e = $("scopeErr"); e.textContent = m; e.hidden = false; };
  $("scopeOpen").onclick = async () => {
    try { const { url } = await api("/api/auth/url"); window.open(url, "_blank", "noopener"); } catch (e) { err(e.message); }
  };
  $("scopeSubmit").onclick = async () => {
    const code = $("scopeCode").value.trim();
    if (!code) return err("Paste the google.com address first.");
    $("scopeSubmit").disabled = true;
    try {
      const r = await api("/api/auth/code", { method: "POST", body: JSON.stringify({ code }) });
      if (r.sleep_granted === false) return err("Google connected, but the sleep box wasn't ticked. Try again and tick every box.");
      bannerHtml = ""; $("banner").hidden = true;
      setTimeout(refreshStatus, 800);
    } catch (e) { err(e.message); } finally { const b = $("scopeSubmit"); if (b) b.disabled = false; }
  };
}

async function startSync() {
  try { await api("/api/sync", { method: "POST" }); } catch { /* status shows it */ }
  refreshStatus();
}

// -------------------------------------------------------------- controls ----
function initControls() {
  $("prevNight").onclick = () => selectNight(sel + 1);
  $("nextNight").onclick = () => selectNight(sel - 1);
  $("nightPick").onchange = (e) => selectNight(nights.findIndex((n) => n.night === e.target.value));
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input, select, textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowLeft") { selectNight(sel + 1); e.preventDefault(); }
    if (e.key === "ArrowRight") { selectNight(sel - 1); e.preventDefault(); }
  });
  const segs = document.querySelectorAll(".trends .seg-btn");
  const paint = () => segs.forEach((b) => b.classList.toggle("on", +b.dataset.range === prefs.range));
  segs.forEach((b) => b.onclick = () => { prefs.range = +b.dataset.range; paint(); savePrefs(); renderTrends(); });
  paint();
  $("sx").onchange = (e) => setScatter(e.target.value, prefs.sy, false);
  $("sy").onchange = (e) => setScatter(prefs.sx, e.target.value, false);
  $("syncNow").onclick = startSync;

  let rt, lastW = 0;
  new ResizeObserver(() => { clearTimeout(rt); rt = setTimeout(() => {
    const w = document.body.clientWidth;
    if (w === lastW || !data || !nights.length) return;
    lastW = w;
    renderTrends(); renderScatter();
    const d = details.get(nights[sel]?.night);
    if (d) renderNightCharts(d);
  }, 120); }).observe(document.body);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (data) renderAll(); });
  setInterval(() => { if (lastStatus && !lastStatus.sync.running) $("syncLabel").textContent = `Synced ${relTime(lastStatus.sync.last_synced_at)}`; }, 30000);
}

// ------------------------------------------------------------------ boot ----
(async function boot() {
  initControls();
  const st = await api("/api/status").catch(() => null);
  if (st) { setTimeZone(st.tz); lastStatus = st; }
  try { await loadData(); } catch (e) { showBanner(`<p>Can't load sleep: ${esc(e.message)}</p>`); }
  if (st?.auth === "ok" && !st.sync.running) await api("/api/sync", { method: "POST" }).catch(() => {});
  refreshStatus();
})();
