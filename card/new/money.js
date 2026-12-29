/* custom:powerengine-money-card: the new dashboard's Costs page. Choose days, months or a year and see what was paid and
 * saved, where the saving came from, and where the energy went. Ranges may cross months. It adds days up exactly as the
 * present Costs page does (costsDaily, waterfallSteps in the main card). */

const PE_FLOW_KEYS = ["s_h", "s_c", "s_b", "s_e", "b_h", "b_c", "b_e", "g_h", "g_c", "g_b"];   // pe_core/energy.FLOWS
const PE_SINKS = { h: "Home", c: "Car", b: "Battery", e: "Sold" }, PE_SOURCES = { s: "Solar", b: "Battery", g: "Grid" };

const peShift = (month, by) => { const [y, m] = month.split("-").map(Number); return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7); };
const peDayName = (date, opts) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", Object.assign({ timeZone: "UTC" }, opts || { weekday: "short", day: "numeric", month: "short" }));

const PE_FLOW_SENSORS = ["sensor.pe_cost_flows", "sensor.pe_cost_flows_2", "sensor.pe_cost_flows_3",
  "sensor.pe_cost_flows_weeks", "sensor.pe_cost_flows_weeks_2"];
// the figures older than about a month are in their own sensors (COSTS_HISTORY_SENSORS in the main card)
const PE_MONEY_SENSORS = ["sensor.pe_cost_waterfall", "sensor.pe_cost_history", "sensor.pe_cost_history_2", "sensor.pe_cost_history_3",
  "sensor.pe_cost_history_weeks", "sensor.pe_cost_history_weeks_2", ...PE_FLOW_SENSORS];

/** The older days' flows put back on their rows (the last month's rows bring their own). Pure (`unpack` is the main
 *  card's costsHistoryRows). */
function peWithFlows(daily, states, unpack) {
  const by = new Map();
  for (const id of PE_FLOW_SENSORS) {
    for (const r of unpack(states[id] && states[id].attributes)) by.set(`${r.date}${r.fn ? "w" : ""}`, r);
  }
  return daily.map((d) => {
    const r = !d.fl && by.get(`${d.date}${d.n ? "w" : ""}`);
    return r ? Object.assign({}, d, { fl: PE_FLOW_KEYS.map((k) => r[k] || 0) }, r.fn ? { fn: r.fn } : {}) : d;
  });
}

/** The last day a row covers: a row from long ago is a week (`n` days), dated its Monday. */
const peLastDay = (d) => (d.n ? new Date(Date.parse(`${d.date}T12:00:00Z`) + 6 * 864e5).toISOString().slice(0, 10) : d.date);
const peDayCount = (rows) => rows.reduce((a, d) => a + (d.n || 1), 0);

/** {rows, label} for a selection {key, month, from, to}. Complete days only, except today. Pure. */
function peChosen(daily, sel) {
  const done = daily.filter((d) => d.done), last = daily.length ? daily[daily.length - 1].date : "";
  const s = sel || {};
  if (s.from) {
    const to = s.to || s.from, a = s.from < to ? s.from : to, b = s.from < to ? to : s.from;
    return { rows: daily.filter((d) => peLastDay(d) >= a && d.date <= b), label: a === b ? peDayName(a) : `${peDayName(a, { day: "numeric", month: "short" })} to ${peDayName(b, { day: "numeric", month: "short" })}` };
  }
  if (s.key === "today") return { rows: daily.filter((d) => !d.done && d.date === last), label: "Today so far" };
  if (s.key === "yesterday") return { rows: done.slice(-1), label: "Yesterday" };
  if (s.key === "days30") return { rows: done.slice(-30), label: "Last 30 days" };
  if (s.key === "month") {
    const month = s.month || last.slice(0, 7);
    return { rows: done.filter((d) => d.date.startsWith(month)), label: peDayName(`${month}-01`, { month: "long", year: "numeric" }) };
  }
  if (s.key === "year") {
    const year = s.year || last.slice(0, 4);
    return { rows: done.filter((d) => d.date.startsWith(year)), label: `${year}` };
  }
  return { rows: done.slice(-7), label: "Last 7 days" };
}

/** Paid and saved for some days, and each step's saving, in pounds. Pure (uses the main card's waterfallSteps). */
function peTotals(rows, names, stepsOf) {
  const steps = stepsOf(rows, names).steps;
  const paid = steps[steps.length - 1].value, none = steps[0].value;
  return { paid, none, saved: none - paid, parts: steps.slice(1, -1).map((s) => ({ label: s.label, value: -s.value })) };
}

/** kWh by source and use over the days that have them. Pure. */
function peFlows(rows) {
  const withFlows = rows.filter((d) => Array.isArray(d.fl));
  const sums = PE_FLOW_KEYS.map((_, i) => withFlows.reduce((a, d) => a + (d.fl[i] || 0), 0));
  const links = PE_FLOW_KEYS.map((k, i) => ({ from: PE_SOURCES[k[0]], to: PE_SINKS[k[2]], kwh: sums[i] })).filter((l) => l.kwh > 0.05);
  return { days: withFlows.reduce((a, d) => a + (d.n ? d.fn || 0 : 1), 0), links };
}

const peGbp = (v) => `${v < -0.005 ? "−" : ""}£${Math.abs(v) >= 100 ? Math.round(Math.abs(v)) : Math.abs(v).toFixed(2)}`;
const PE_NODE_COLOURS = { Solar: "solar", Grid: "bought", Battery: "battery", Home: "home", Car: "car", Sold: "sold" };

/** Where the energy went, in three columns: solar and bought on the left, the battery in the middle, home, car and sold on
 * the right; ribbon width = kWh. What went straight from the left to the right (solar to the house, say) passes behind the
 * battery, fainter; what went through it goes in on the left and out on the right. Pure: returns the SVG. */
function peSankey(links, colours) {
  const SHOW = { Grid: ["Grid import", " bought"], Sold: ["Grid export", " sold"] }, shown = (n) => (SHOW[n] || [n, ""]);
  const H = 260, GAP = 12, X = { l: 82, bl: 176, br: 184, r: 278 };
  const sum = (ls) => ls.reduce((a, l) => a + l.kwh, 0);
  const rank = (order, n) => order.indexOf(n);
  const srcOrder = ["Solar", "Grid"], sinkOrder = ["Home", "Car", "Sold"];
  const from = (n) => links.filter((l) => l.from === n), to = (n) => links.filter((l) => l.to === n);
  const left = srcOrder.filter((n) => from(n).length), right = sinkOrder.filter((n) => to(n).length);
  const bIn = sum(to("Battery")), bOut = sum(from("Battery")), hasBattery = bIn > 0 || bOut > 0;
  const colSum = (names, get) => names.reduce((a, n) => a + sum(get(n)), 0);
  const fit = (names, total) => (total > 0 ? (H - 24 - Math.max(0, names.length - 1) * GAP) / total : Infinity);
  const scale = Math.min(fit(left, colSum(left, from)), fit(right, colSum(right, to)), hasBattery ? (H - 70) / Math.max(bIn, bOut) : Infinity);
  const stack = (names, kwhOf) => {
    const tall = names.reduce((a, n) => a + kwhOf(n) * scale, 0), gap = names.length > 1 ? Math.min(40, (H - 20 - tall) / (names.length - 1)) : 0;
    const o = {};
    let y = Math.max(10, (H - tall - gap * Math.max(0, names.length - 1)) / 2);
    for (const n of names) { o[n] = { y, h: kwhOf(n) * scale, v: kwhOf(n), at: y }; y += o[n].h + gap; }
    return o;
  };
  const L = stack(left, (n) => sum(from(n))), R = stack(right, (n) => sum(to(n)));
  const bh = Math.max(bIn, bOut) * scale, by = Math.max(34, Math.min(H - bh - 4, (H - bh) / 2));
  const B = { y: by, h: bh, inAt: by + (bh - bIn * scale) / 2, outAt: by + (bh - bOut * scale) / 2 };
  const targetRank = (n) => (n === "Battery" ? 0.5 : rank(sinkOrder, n)), sourceRank = (n) => (n === "Battery" ? 0.5 : rank(srcOrder, n));
  const ordered = links.slice().sort((p, q) => targetRank(p.to) - targetRank(q.to) || sourceRank(p.from) - sourceRank(q.from));
  const ribbons = { through: "", direct: "" };
  for (const l of ordered) {
    const h = l.kwh * scale;
    let x1, y1, x2, y2;
    if (l.from === "Battery") { x1 = X.br; y1 = B.outAt; B.outAt += h; } else { x1 = X.l; y1 = L[l.from].at; L[l.from].at += h; }
    if (l.to === "Battery") { x2 = X.bl; y2 = B.inAt; B.inAt += h; } else { x2 = X.r; y2 = R[l.to].at; R[l.to].at += h; }
    const m = (x1 + x2) / 2, kind = l.from !== "Battery" && l.to !== "Battery" ? "direct" : "through";
    ribbons[kind] += `<path d="M${x1} ${y1}C${m} ${y1} ${m} ${y2} ${x2} ${y2}V${y2 + h}C${m} ${y2 + h} ${m} ${y1 + h} ${x1} ${y1 + h}Z" fill="${colours[PE_NODE_COLOURS[l.from]]}" opacity="${kind === "direct" ? ".28" : ".5"}"><title>${shown(l.from)[0]} to ${shown(l.to)[0]}: ${l.kwh.toFixed(1)} kWh</title></path>`;
  }
  const kwh = (v) => v.toFixed(v >= 100 ? 0 : 1);
  const nodes = (o, x, tx, anchor) => {
    let lastY = -99;
    return Object.entries(o).map(([n, v]) => {
      const ty = Math.max(lastY + 28, v.y + v.h / 2 - 2);
      lastY = ty;
      return `<rect x="${x}" y="${v.y}" width="8" height="${Math.max(2, v.h)}" rx="2" fill="${colours[PE_NODE_COLOURS[n]]}"/>
        <text x="${tx}" y="${ty}" text-anchor="${anchor}" class="val">${shown(n)[0]}</text><text x="${tx}" y="${ty + 13}" text-anchor="${anchor}" class="lab">${kwh(v.v)} kWh${shown(n)[1]}</text>`;
    }).join("");
  };
  const battery = hasBattery ? `<rect x="${X.bl}" y="${B.y}" width="8" height="${Math.max(2, B.h)}" rx="2" fill="${colours.battery}"/>
    <text x="180" y="${B.y - 20}" text-anchor="middle" class="val halo">Battery</text><text x="180" y="${B.y - 7}" text-anchor="middle" class="lab halo">${kwh(bIn)} in · ${kwh(bOut)} out</text>` : "";
  return `<svg viewBox="-26 0 412 ${H + 10}">${ribbons.direct}${ribbons.through}${nodes(L, 74, 68, "end")}${nodes(R, 278, 292, "start")}${battery}</svg>`;
}

const PE_PART_COLOURS = { solar: "#b88a00", tariff: "#1f8fce", engine: "#d5542c", other: "#a8329c" };   // not the green and purple of the bar above
const peHatch = (c) => `repeating-linear-gradient(135deg, ${c} 0 3px, transparent 3px 6px)`;

/** The Costs page's top card: what was saved large; a bar of what the same home would have paid with no solar or battery,
 * split into saved and paid; those two figures named; then where the saving came from as one bar split by Solar, the
 * tariff and PowerEngine, with a key. A part that cost money is hatched and has a minus. Pure: returns HTML. */
function peSummary(t, names) {
  const paidOut = t.paid < -0.005, share = t.none > 0.005 ? Math.max(0, Math.min(1, t.saved / t.none)) : 0;
  const bar = t.none > 0.005 ? `<div class="split" aria-hidden="true"><i class="saved" style="width:${(share * 100).toFixed(1)}%"></i><i class="paid"></i></div>` : "";
  const tariff = (names && names.tariff) || "tariff";
  const colourOf = (label) => (label === "Solar" ? PE_PART_COLOURS.solar : label === "PowerEngine" ? PE_PART_COLOURS.engine : label === tariff ? PE_PART_COLOURS.tariff : PE_PART_COLOURS.other);
  const parts = (t.parts || []).filter((p) => Math.abs(p.value) >= 0.005), total = parts.reduce((a, p) => a + Math.abs(p.value), 0);
  const split = total > 0 ? `<div class="from"><div class="cap-top">Where the saving came from</div>
      <div class="split parts" role="img" aria-label="${parts.map((p) => `${p.label} ${peGbp(p.value)}`).join(", ")}">${parts.map((p) => {
        const c = colourOf(p.label);
        return `<i style="width:${((Math.abs(p.value) / total) * 100).toFixed(1)}%;${p.value < 0 ? `background:${peHatch(c)};box-shadow:inset 0 0 0 1.5px ${c}` : `background:${c}`}"></i>`; }).join("")}</div>
      <div class="legend">${parts.map((p) => { const c = colourOf(p.label);
        return `<div><span class="key" style="${p.value < 0 ? `background:${peHatch(c)};border:1.5px solid ${c}` : `background:${c}`}"></span><span class="what">${p.label}</span><b>${peGbp(p.value)}</b></div>`; }).join("")}</div></div>` : "";
  return `<div class="cap-top">You saved</div><div class="big">${peGbp(t.saved)}</div>${bar}
    <div class="two"><div><span class="key paid"></span><span class="what">${paidOut ? "You were paid" : "You paid"}</span><b>${peGbp(paidOut ? -t.paid : t.paid)}</b></div>
    <div><span class="key none"></span><span class="what">No solar or battery</span><b>${peGbp(t.none)}</b></div></div>${split}`;
}

const PE_MONEY_CSS = `
  :host { display: block; --pe-saved: #2f9e44; --pe-paid: #5b50d6; }   /* the Today chart's battery green and bought purple */
  :host { container-type: inline-size; }
  .col { display: flex; flex-direction: column; gap: 10px; }
  @container (min-width: 1000px) {
    .col { display: block; columns: 2; column-gap: 12px; }
    .col > * { break-inside: avoid; margin-bottom: 10px; }
  }
  ha-card { padding: 12px; display: block; }
  .chips { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
  .chips button { border: 1px solid var(--divider-color); border-radius: 999px; background: var(--ha-card-background, var(--card-background-color)); color: var(--primary-text-color); font: inherit; font-size: 13px; min-height: 44px; padding: 8px 12px; cursor: pointer; }
  .chips button[aria-pressed="true"] { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); }
  h4 { margin: 0 0 8px; font-size: 14px; font-weight: 600; display: flex; justify-content: space-between; gap: 8px; }
  .big { font-size: 34px; font-weight: 700; line-height: 1.1; }
  .cap-top { font-size: 13px; color: var(--secondary-text-color); }
  .big { color: var(--pe-saved); }
  .split { display: flex; height: 12px; border-radius: 6px; overflow: hidden; margin: 10px 1.5px 12px; background: var(--pe-paid); box-shadow: 0 0 0 1.5px var(--secondary-text-color); }
  .split i { display: block; height: 100%; }
  .split i.saved { background: var(--pe-saved); }
  .split i.paid { flex: 1; background: var(--pe-paid); }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .two > div { display: grid; grid-template-columns: auto 1fr; column-gap: 6px; align-items: center; }
  .two .what { font-size: 12.5px; color: var(--secondary-text-color); }
  .two b { grid-column: 2; font-size: 20px; font-weight: 700; line-height: 1.2; }
  .from { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--divider-color); }
  .split.parts { background: none; box-shadow: none; margin: 8px 0 10px; }
  .split.parts i { min-width: 3px; }
  .legend { display: grid; gap: 4px; }
  .legend > div { display: grid; grid-template-columns: auto 1fr auto; column-gap: 8px; align-items: center; }
  .legend .what { font-size: 13px; }
  .legend b { font-size: 14px; font-weight: 600; }
  .key { width: 10px; height: 10px; border-radius: 3px; box-sizing: border-box; }
  .key.paid { background: var(--pe-paid); }
  .key.none { background: var(--divider-color); border: 1px solid var(--secondary-text-color); box-sizing: border-box; }
  .sub, .cap { font-size: 13px; color: var(--secondary-text-color); }
  .cap { font-size: 11.5px; margin-top: 6px; }
  .month { display: flex; align-items: center; justify-content: space-between; }
  .month button { border: 0; background: none; color: inherit; font-size: 22px; width: 44px; height: 36px; cursor: pointer; }
  .month button:disabled { opacity: .25; }
  .cal { display: grid; grid-template-columns: repeat(7, 1fr); gap: 3px; text-align: center; }
  .cal span { font-size: 11px; color: var(--secondary-text-color); }
  .cal button { border: 2px solid transparent; border-radius: 8px; background: none; color: var(--primary-text-color); font: inherit; font-size: 12px; padding: 4px 0; min-height: 40px; cursor: pointer; }
  .cal button small { display: block; font-size: 11px; opacity: .8; }
  .cal button:disabled { opacity: .3; cursor: default; }
  .cal button.sel { border-color: var(--primary-color); }
  svg { width: 100%; height: auto; display: block; max-width: 560px; margin: 0 auto; }
  .lab { font-size: 13px; fill: var(--secondary-text-color); }
  .val { font-size: 13.5px; font-weight: 600; fill: var(--primary-text-color); }
  .halo { paint-order: stroke; stroke: var(--ha-card-background, var(--card-background-color, #fff)); stroke-width: 3px; }
  .axis { stroke: var(--divider-color); }
  .link { border: 0; background: none; color: var(--primary-color); font: inherit; font-size: 12.5px; cursor: pointer; padding: 4px 0; min-height: 44px; }
`;

class PowerEngineMoneyCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `<style>${PE_MONEY_CSS}</style><div class="col"></div>`;
    this._sel = { key: "week" };
    this._how = false;
    this.shadowRoot.addEventListener("click", (ev) => {
      const t = ev.composedPath().find((e) => e.dataset && e.dataset.do);
      if (t) this._do(t.dataset.do, t.dataset.arg);
    });
  }

  getCardSize() { return 14; }

  set hass(hass) {
    const changed = !this._hass || PE_MONEY_SENSORS.some((id) => this._hass.states[id] !== hass.states[id]);
    this._hass = hass;
    if (changed) this._draw();
  }

  _do(what, arg) {
    const sel = this._sel;
    if (what === "period") this._sel = { key: arg };
    else if (what === "month") this._sel = Object.assign({}, sel, { key: "month", month: arg });
    else if (what === "day") {
      // first tap picks a day, a second (in this month or another) takes the days between
      this._sel = sel.from && !sel.to ? Object.assign({}, sel, { to: arg }) : Object.assign({}, sel, { from: arg, to: null });
    } else if (what === "clear") this._sel = { key: "month", month: sel.month };
    else if (what === "gomonth") this._sel = { key: "month", month: arg };
    else if (what === "how") this._how = !this._how;
    this._draw();
  }

  _draw() {
    const box = this.shadowRoot && this.shadowRoot.querySelector(".col");
    if (!box || !this._hass) return;
    const states = this._hass.states, daily = peWithFlows(costsDaily(states), states, costsHistoryRows), wf = states["sensor.pe_cost_waterfall"];
    const names = (wf && wf.attributes && wf.attributes.names) || {};
    if (!daily.length) { box.innerHTML = `<ha-card><span class="sub">No complete days yet. The figures appear after the first full day.</span></ha-card>`; return; }
    const sel = this._sel, { rows, label } = peChosen(daily, sel);
    const chip = (key, text) => `<button data-do="period" data-arg="${key}" aria-pressed="${!sel.from && sel.key === key}">${text}</button>`;
    let html = `<div class="chips">${chip("today", "Today")}${chip("yesterday", "Yesterday")}${chip("week", "7 days")}${chip("days30", "30 days")}${chip("month", "Month")}${chip("year", "Year")}</div>`;
    const month = sel.month || daily[daily.length - 1].date.slice(0, 7);
    if (sel.key === "month") html += this._calendar(daily, month, names);
    if (sel.key === "year" && !sel.from) html += this._year(daily, names);
    if (!rows.length) { box.innerHTML = `${html}<ha-card><span class="sub">Nothing recorded for ${label.toLowerCase()} yet.</span></ha-card>`; return; }
    const t = peTotals(rows, names, waterfallSteps);
    html += `<ha-card><h4><span>${label}</span><button class="link" data-do="how">How is this worked out?</button></h4>
      ${peSummary(t, names)}
      ${this._how ? `<div class="cap">Each half-hour is priced as it happened and compared with the same home with no solar or battery, then with solar, then with your tariff, then as PowerEngine ran it. The standing charge is included.</div>` : ""}${rows.some((d) => d.n) ? `<div class="cap">Figures this old are kept by the week, so the ends of the period can be a few days out.</div>` : ""}</ha-card>`;
    const flows = peFlows(rows);
    if (flows.links.length) {
      html += `<ha-card><h4>Where the energy went</h4>${peSankey(flows.links, PE_COLOURS)}<div class="cap">Split between sources and uses is worked out from meter readings, so it is close, not exact.${flows.days < peDayCount(rows) ? ` Recorded for ${flows.days} of these ${peDayCount(rows)} days.` : ""}</div></ha-card>`;
    }
    if (rows.length > 1) html += this._running(rows, names);
    box.innerHTML = html;
  }

  _calendar(daily, month, names) {
    const by = new Map(daily.filter((d) => !d.n).map((d) => [d.date, d])), first = daily[0].date.slice(0, 7), last = daily[daily.length - 1].date.slice(0, 7);
    const [y, m] = month.split("-").map(Number), days = new Date(Date.UTC(y, m, 0)).getUTCDate(), lead = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
    const paid = new Map();
    for (let n = 1; n <= days; n += 1) { const d = by.get(`${month}-${String(n).padStart(2, "0")}`); if (d) paid.set(d.date, peTotals([d], names, waterfallSteps).paid); }
    const max = Math.max(0.01, ...[...paid.values()]);
    const sel = this._sel, a = sel.from, b = sel.to || sel.from;
    let cells = ["M", "T", "W", "T", "F", "S", "S"].map((d) => `<span>${d}</span>`).join("") + "<i></i>".repeat(lead);
    for (let n = 1; n <= days; n += 1) {
      const date = `${month}-${String(n).padStart(2, "0")}`, v = paid.get(date);
      const on = a && date >= (a < b ? a : b) && date <= (a < b ? b : a);
      const bg = v === undefined ? "" : v < 0 ? "rgba(47,158,68,.3)" : `rgba(91,80,214,${(0.08 + (v / max) * 0.42).toFixed(2)})`;
      cells += `<button data-do="day" data-arg="${date}" class="${on ? "sel" : ""}" ${v === undefined ? "disabled" : `style="background:${bg}"`}>${n}<small>${v === undefined ? "" : peGbp(v)}</small></button>`;
    }
    return `<ha-card><div class="month"><button data-do="month" data-arg="${peShift(month, -1)}" ${month <= first ? "disabled" : ""} aria-label="Previous month">‹</button>
      <b>${peDayName(`${month}-01`, { month: "long", year: "numeric" })}</b><button data-do="month" data-arg="${peShift(month, 1)}" ${month >= last ? "disabled" : ""} aria-label="Next month">›</button></div>
      <div class="cal">${cells}</div><div class="cap">What you paid; green means you were paid. Tap a day, then another (in any month) for the days between.
      ${sel.from ? `<button class="link" data-do="clear">Show whole month</button>` : ""}</div></ha-card>`;
  }

  _year(daily, names) {
    const months = [...new Set(daily.filter((d) => d.done).map((d) => d.date.slice(0, 7)))].slice(-12);
    const values = months.map((m) => peTotals(daily.filter((d) => d.done && d.date.startsWith(m)), names, waterfallSteps).saved);
    const max = Math.max(0.01, ...values), w = 336 / Math.max(6, months.length);
    const bars = months.map((m, i) => {
      const h = Math.max(2, (Math.max(0, values[i]) / max) * 104), x = 12 + i * w;
      return `<g data-do="gomonth" data-arg="${m}" style="cursor:pointer"><rect x="${x}" y="0" width="${w}" height="146" fill="transparent"/><rect x="${x + 3}" y="${124 - h}" width="${w - 6}" height="${h}" rx="4" fill="${PE_COLOURS.battery}"/>
        <text x="${x + w / 2}" y="${118 - h}" text-anchor="middle" class="lab">${Math.round(values[i])}</text><text x="${x + w / 2}" y="139" text-anchor="middle" class="lab">${peDayName(`${m}-01`, { month: "short" })}</text></g>`;
    }).join("");
    return `<ha-card><h4>Saved each month</h4><svg viewBox="0 0 360 146">${bars}<line x1="12" x2="348" y1="124" y2="124" class="axis"/></svg><div class="cap">Pounds. Tap a month to open it.</div></ha-card>`;
  }

  _running(rows, names) {
    let a = 0, b = 0;
    const pts = rows.map((d) => { const t = peTotals([d], names, waterfallSteps); a += t.none; b += t.paid; return [a, b]; });
    const max = Math.max(1, ...pts.map((p) => p[0])), min = Math.min(0, ...pts.map((p) => p[1]));
    const x = (i) => 8 + (i / (pts.length - 1)) * 310, y = (v) => 118 - ((v - min) / (max - min)) * 108;
    const line = (k) => pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p[k]).toFixed(1)}`).join("");
    const back = pts.map((p, i) => `L${x(i).toFixed(1)} ${y(p[1]).toFixed(1)}`).reverse().join("");
    return `<ha-card><h4>Running cost</h4><svg viewBox="0 0 360 132"><line x1="8" x2="318" y1="${y(0)}" y2="${y(0)}" class="axis"/>
      <path d="${line(0)}${back}Z" fill="${PE_COLOURS.battery}" opacity=".18"/><path d="${line(0)}" fill="none" stroke="${PE_COLOURS.sold}" stroke-width="2" stroke-dasharray="4 3"/>
      <path d="${line(1)}" fill="none" stroke="${PE_COLOURS.battery}" stroke-width="3"/><text x="360" y="${y(a) + 4}" text-anchor="end" class="val">${peGbp(a)}</text><text x="360" y="${y(b) + 4}" text-anchor="end" class="val">${peGbp(b)}</text>
      </svg><div class="cap">Dashed: with no solar or battery. Solid: what you paid. The shaded gap is the saving.</div></ha-card>`;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-money-card")) {
  customElements.define("powerengine-money-card", PowerEngineMoneyCard);
}
if (typeof module !== "undefined") {
  module.exports = { ...module.exports, peChosen, peTotals, peSummary, peFlows, peSankey, peShift, peWithFlows, peDayCount };
}
