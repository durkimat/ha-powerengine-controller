/* custom:powerengine-today-card: today on one time line, or round a 24 hour clock (the viewer chooses; remembered per
 * browser). What has happened is solid, what is planned is faded. Reads sensor.pe_state_today (pe_core/todayview.py). Admins
 * can step back to earlier days: the card asks for a day with the event pe_today_day and reads it from
 * sensor.pe_state_today_day, which is all recorded (no plan, no "now"). The same way they can step forward to tomorrow,
 * which is all plan. */

// one colour per thing, everywhere in the new dashboard (checked for colour blindness, light and dark)
const PE_COLOURS = { solar: "#b88a00", home: "#1f8fce", car: "#a8329c", battery: "#2f9e44", bought: "#5b50d6", sold: "#d5542c" };
const PE_ACTS = {
  self_use: ["Self-use", "#2f9e44"], hold: ["Holding", "#8a8f98"], grid_charge: ["Charging from the grid", "#5b50d6"],
  export: ["Selling", "#d5542c"], force_discharge: ["Discharging", "#a8329c"], mixed: ["Changed", "#b0b4bb"],
};
// the price keeps its two colours, drawn see-through wherever it sits behind the battery
const PE_PRICE = { cheap: "#2f9e44", dear: "#e0962a" };
const PE_TODAY_KEY = "powerengine-today-view";

const PE_DAY_EVENT = "pe_today_day";
const PE_ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The fire_event call that asks for `day`, or null if it is not a date inside [earliest, latest]. Pure. */
function peDayPayload(day, earliest, latest) {
  if (typeof day !== "string" || !PE_ISO_DAY.test(day)) return null;
  if (PE_ISO_DAY.test(earliest || "") && day < earliest) return null;
  if (PE_ISO_DAY.test(latest || "") && day > latest) return null;
  return { type: "fire_event", event_type: PE_DAY_EVENT, event_data: { date: day } };
}

/** The day `delta` days from `day`, or null if that is outside [earliest, latest]. Pure. */
function peShiftDay(day, delta, earliest, latest) {
  if (typeof day !== "string" || !PE_ISO_DAY.test(day)) return null;
  const d = new Date(`${day}T12:00:00Z`);          // noon UTC: adding days never lands on a clock change
  d.setUTCDate(d.getUTCDate() + delta);
  const out = d.toISOString().slice(0, 10);
  return peDayPayload(out, earliest, latest) ? out : null;
}

/** "Today", "Tomorrow", "Yesterday" or "Mon 14 Dec" (`full`: always the date). Pure. */
function peDayLabel(day, today, full) {
  if (!full && day === today) return "Today";
  if (!full && peShiftDay(today, -1) === day) return "Yesterday";
  if (!full && peShiftDay(today, 1) === day) return "Tomorrow";
  const d = new Date(`${day}T12:00:00Z`);
  const part = (o) => new Intl.DateTimeFormat("en-GB", { ...o, timeZone: "UTC" }).format(d);
  return `${part({ weekday: "short" })} ${part({ day: "numeric" })} ${part({ month: "short" })}${day.slice(0, 4) !== today.slice(0, 4) ? ` ${day.slice(0, 4)}` : ""}`;
}

const peHalfHour = (i) => `${String(Math.floor(i / 2) % 24).padStart(2, "0")}:${i % 2 ? "30" : "00"}`;

/** The sensor's arrays as one row per half-hour, power in kW. Null when there is nothing to draw. Pure. */
function peTodayRows(attrs) {
  const a = attrs || {};
  if (!Array.isArray(a.soc) || !a.soc.length) return null;
  const at = (k, i) => (Array.isArray(a[k]) && a[k][i] !== undefined ? a[k][i] : null);
  const kw = (v) => (v === null ? null : v * 2);
  return a.soc.map((_, i) => ({ i, soc: at("soc", i), solar: kw(at("solar", i)), house: kw(at("house", i)), car: kw(at("car", i)),
    grid: kw(at("grid", i)), price: at("price", i), act: at("act", i) }));
}

/** Money bought less money sold up to and including half-hour `upto`, in pounds. Pure. */
function peSpent(rows, upto, exportPence) {
  let p = 0;
  for (const r of rows) {
    if (r.i > upto || r.grid === null) continue;
    const kwh = r.grid / 2;
    p += kwh > 0 ? kwh * (r.price || 0) : kwh * (exportPence || 0);
  }
  return p / 100;
}

const peFix = (v) => v.toFixed(1);
const peKw = (v) => (v === null ? "?" : Math.abs(v) < 0.08 ? "–" : `${peFix(Math.abs(v))} kW`);

/** A path through the known values only: a gap stays a gap. Pure. */
function peLine(rows, key, from, to, x, y) {
  let d = "", pen = false;
  for (const r of rows) {
    if (r.i < from || r.i > to) continue;
    if (r[key] === null) { pen = false; continue; }
    d += `${pen ? "L" : "M"}${peFix(x(r.i))} ${peFix(y(r[key]))}`;
    pen = true;
  }
  return d;
}

const peCheap = (rows) => {
  const prices = rows.map((r) => r.price).filter((p) => p !== null);
  if (!prices.length) return { min: null, max: null, cheap: () => false };
  const min = Math.min(...prices), max = Math.max(...prices);
  return { min, max, cheap: (p) => max > min * 1.25 && p <= min + (max - min) * 0.25 };
};

/** What is read off the chart at one half-hour: [{key, text, colour}], only what there is something to say about. Pure. */
function peReadings(r, at, now, cheap, money, exportPence) {
  const out = [], on = (v) => v !== null && Math.abs(v) >= 0.08;
  const add = (key, text, colour) => out.push({ key, text, colour });
  if (r.soc !== null) add("battery", `battery ${Math.round(r.soc)}%`, PE_COLOURS.battery);
  if (r.price !== null) add("price", `price ${Math.round(r.price * 100) / 100}p`, cheap(r.price) ? PE_PRICE.cheap : PE_PRICE.dear);
  if (on(r.solar)) add("solar", `sun ${peKw(r.solar)}`, PE_COLOURS.solar);
  if (on(r.house)) add("house", `home ${peKw(r.house)}`, PE_COLOURS.home);
  if (on(r.grid)) {
    const buying = r.grid > 0, p = Math.abs(r.grid / 2) * ((buying ? r.price : exportPence) || 0);
    add("grid", money ? `${buying ? "paid" : "earned"} ${peFix(p)}p` : `${buying ? "buying" : "selling"} ${peKw(r.grid)}`,
      buying ? PE_COLOURS.bought : PE_COLOURS.sold);
  }
  if (at <= now && on(r.car)) add("car", `car ${peKw(r.car)}`, PE_COLOURS.car);
  return out;
}

/** Where to put labels wanted at `ys` so that none overlap: at least `gap` apart and inside min..max, in the order asked for. Pure. */
function peSpread(ys, gap, min, max) {
  const order = ys.map((y, i) => i).sort((a, b) => ys[a] - ys[b]);
  const out = new Array(ys.length);
  let last = -Infinity;
  order.forEach((i) => { out[i] = Math.max(ys[i], min, last + gap); last = out[i]; });
  let limit = max;
  for (let n = order.length - 1; n >= 0; n--) { const i = order[n]; out[i] = Math.min(out[i], limit); limit = out[i] - gap; }
  return out;
}

/** A dot where the cursor meets each line, each with its label beside it. `items`: {x, y, text, colour}; `box`: {left, right, top, bottom, and
 *  `centre`: the x to keep labels turned away from, so the dial's middle stays readable}. */
function peCallouts(items, box) {
  if (!items.length) return "";
  // on the dial a near-level cursor puts every dot at one height: the labels then go under the line, so none covers a dot
  const level = box.centre !== undefined && Math.max(...items.map((t) => t.y)) - Math.min(...items.map((t) => t.y)) < 30;
  const ys = peSpread(items.map((t) => t.y + (level ? 16 : 0)), 15, box.top, box.bottom);
  let lines = "", tags = "";
  items.forEach((t, k) => {
    const w = t.text.length * 6.1 + 10, ty = ys[k];
    const fitsLeft = t.x - 10 - w >= box.left, fitsRight = t.x + 10 + w <= box.right;
    const left = box.centre !== undefined && t.x < box.centre - 2 ? fitsLeft : !fitsRight && fitsLeft, bx = left ? t.x - 10 - w : t.x + 10;
    lines += `<line x1="${peFix(t.x)}" y1="${peFix(t.y)}" x2="${peFix(left ? bx + w : bx)}" y2="${peFix(ty)}" stroke="${t.colour}"/><circle cx="${peFix(t.x)}" cy="${peFix(t.y)}" r="3" fill="${t.colour}" class="dot"/>`;
    tags += `<rect x="${peFix(bx)}" y="${peFix(ty - 7)}" width="${peFix(w)}" height="14" rx="4" class="tag" stroke="${t.colour}"/><text x="${peFix(bx + 5)}" y="${peFix(ty + 3.5)}" class="val">${t.text}</text>`;
  });
  return `<g style="pointer-events:none">${lines}${tags}</g>`;
}

/** The import price as see-through bars behind the battery line, on the same scale: 1p is 1%. */
const pePrice = (v) => Math.max(0, Math.min(100, v));

function peTimeline(rows, now, probe, over) {
  const n = rows.length, X = (i) => 8 + ((i + 0.5) / n) * 316, w = 316 / n;
  const ySoc = (v) => 140 - v;
  const top = Math.max(2, ...rows.map((r) => Math.max(r.solar || 0, r.house || 0, Math.abs(r.grid || 0))));
  const yP = (v) => 222 - (Math.max(-top * 0.5, Math.min(top, v)) / top) * 58;
  const price = peCheap(rows), at = probe === null ? Math.max(0, now) : probe;      // now is -1 on a day still to come
  let out = "";
  const lab = (x, y, t, anchor = "start") => `<text x="${x}" y="${y}" text-anchor="${anchor}" class="lab">${t}</text>`;
  out += lab(8, 33, "Battery · price (1p = 1%)");
  for (const r of rows) {
    if (r.price === null) continue;
    const h = pePrice(r.price);
    out += `<rect x="${peFix(8 + r.i * w)}" y="${peFix(ySoc(h))}" width="${peFix(w - 0.6)}" height="${peFix(h)}" rx="1" fill="${price.cheap(r.price) ? PE_PRICE.cheap : PE_PRICE.dear}" opacity="${r.i > now ? 0.2 : 0.36}"/>`;
  }
  for (const v of [0, 50, 100]) out += `<line x1="8" x2="324" y1="${ySoc(v)}" y2="${ySoc(v)}" class="grid"/>` + lab(360, ySoc(v) + 4, `${v}%`, "end");
  const past = peLine(rows, "soc", 0, now, X, ySoc), ahead = peLine(rows, "soc", Math.max(0, now), n - 1, X, ySoc);
  out += `<path d="${past}${ahead}" class="halo"/>`;
  out += `<path d="${past}" fill="none" stroke="${PE_COLOURS.battery}" stroke-width="3" stroke-linejoin="round"/>`;
  out += `<path d="${ahead}" fill="none" stroke="${PE_COLOURS.battery}" stroke-width="2" stroke-dasharray="4 4"/>`;
  out += lab(8, 156, "Power") + `<line x1="8" x2="324" y1="${yP(0)}" y2="${yP(0)}" class="grid"/>` + lab(360, yP(top) + 8, `${Math.ceil(top)} kW`, "end") + lab(360, yP(0) + 4, "0", "end");
  for (const r of rows) {
    const bar = (v, colour) => { if (v === null || Math.abs(v) < 0.1) return ""; const a = yP(0), b = yP(v);
      return `<rect x="${peFix(8 + r.i * w + 0.6)}" y="${peFix(Math.min(a, b))}" width="${peFix(w - 1.2)}" height="${peFix(Math.abs(a - b))}" rx="1" fill="${colour}" opacity="${r.i > now ? 0.3 : 0.7}"/>`; };
    out += bar(r.grid, r.grid > 0 ? PE_COLOURS.bought : PE_COLOURS.sold);
  }
  out += `<path d="${peLine(rows, "solar", 0, n - 1, X, yP)}" fill="none" stroke="${PE_COLOURS.solar}" stroke-width="2.5" stroke-linejoin="round"/>`;
  out += `<path d="${peLine(rows, "house", 0, n - 1, X, yP)}" fill="none" stroke="${PE_COLOURS.home}" stroke-width="2" stroke-linejoin="round"/>`;
  for (const r of rows) {
    const act = PE_ACTS[r.act];
    if (act) out += `<rect x="${peFix(8 + r.i * w)}" y="258" width="${peFix(w + 0.3)}" height="8" fill="${act[1]}" opacity="${r.i > now ? 0.45 : 1}"/>`;
  }
  out += lab(8, 279, "00", "middle");
  for (const h of [6, 12, 18, 24]) out += lab(8 + (h / 24) * 316, 279, String(h).padStart(2, "0"), "middle");
  if (!over) out += `<line x1="${X(now)}" x2="${X(now)}" y1="18" y2="268" class="now"/>`;
  if (at !== now) out += `<line x1="${X(at)}" x2="${X(at)}" y1="18" y2="268" class="probe"/>`;
  const r = rows[at];
  const ys = { battery: ySoc(r.soc), price: ySoc(pePrice(r.price)), solar: yP(r.solar), house: yP(r.house), grid: yP(r.grid), car: yP(r.car) };
  out += peCallouts(peReadings(r, at, now, price.cheap, false, 0).map((t) => ({ ...t, x: X(at), y: ys[t.key] })), { left: 2, right: 358, top: 25, bottom: 250 });
  const act = PE_ACTS[r.act];
  const when = `${peHalfHour(at)}${at > now ? " · planned" : ""}${act ? ` · ${act[0]}` : ""}`, tw = when.length * 6.3 + 14;
  const tx = Math.max(2, Math.min(358 - tw, X(at) - tw / 2));
  out += `<rect x="${peFix(tx)}" y="2" width="${peFix(tw)}" height="16" rx="5" class="when"/><text x="${peFix(tx + tw / 2)}" y="13.5" text-anchor="middle" class="whent">${when}</text>`;
  return `<svg class="tl" viewBox="0 0 360 283" style="touch-action:pan-y">${out}</svg>`;
}

/** The dial: each ring is a base line with bars standing out from it or hanging in. */
function peClock(rows, now, probe, dial, exportPence, over) {
  const C = 180, n = rows.length, ang = (i) => (i / n) * 2 * Math.PI - Math.PI / 2;
  const xy = (i, r) => [C + Math.cos(ang(i)) * r, C + Math.sin(ang(i)) * r];
  const pt = (i, r) => xy(i, r).map((v) => v.toFixed(2)).join(" ");
  const seg = (a, b, r1, r2) => `M${pt(a, r2)}A${r2} ${r2} 0 0 1 ${pt(b, r2)}L${pt(b, r1)}A${r1} ${r1} 0 0 0 ${pt(a, r1)}Z`;
  const at = probe === null ? Math.max(0, now) : probe, money = dial === "Money", BR = 130, HR = 99, GR = 50;
  const rSoc = (v) => BR + v * 0.38;
  const price = peCheap(rows);
  const sunLen = (v) => Math.min(5, v || 0) * 5.2;
  const gridLen = (r) => {
    const paid = r.grid > 0 ? (r.grid / 2) * (r.price || 0) : (r.grid / 2) * (exportPence || 0);
    return money ? Math.max(-14, Math.min(20, paid * 0.32)) : Math.max(-14, Math.min(20, r.grid * 2.6));
  };
  const gridEnd = (r) => { const len = gridLen(r); return len > 0 ? GR + 2.5 + len : GR - 2.5 + len; };
  let out = `<path d="${seg(at, at + 1, 36, 168)}" class="pick"/>`;
  for (const r of [BR, rSoc(50), HR + 13, HR + 26, HR, GR + 10, GR + 20]) out += `<circle cx="${C}" cy="${C}" r="${r}" class="ring"/>`;
  const bar = (i, base, len, colour) => (Math.abs(len) < 0.6 ? "" :
    `<path d="${seg(i + 0.08, i + 0.92, Math.min(base, base + len), Math.max(base, base + len))}" fill="${colour}" opacity="${i > now ? 0.3 : i === at ? 1 : 0.85}"/>`);
  for (const r of rows) {
    out += bar(r.i, HR + 2, sunLen(r.solar), PE_COLOURS.solar) + bar(r.i, HR - 2, -sunLen(r.house), PE_COLOURS.home);
    if (r.grid !== null) { const len = gridLen(r); out += bar(r.i, len > 0 ? GR + 2.5 : GR - 2.5, len, len > 0 ? PE_COLOURS.bought : PE_COLOURS.sold); }
    if (r.price !== null && pePrice(r.price) > 0) {
      out += `<path d="${seg(r.i + 0.04, r.i + 0.96, BR, rSoc(pePrice(r.price)))}" fill="${price.cheap(r.price) ? PE_PRICE.cheap : PE_PRICE.dear}" opacity="${r.i > now ? 0.2 : 0.36}"/>`;
    }
    const act = PE_ACTS[r.act];
    out += `<path d="${seg(r.i, r.i + 1.02, GR - 2, GR + 2)}" fill="${act ? act[1] : "#8886"}" opacity="${r.i > now ? 0.45 : 1}"/>`;
    if ((r.car || 0) > 0.1) out += `<path d="${seg(r.i, r.i + 1.02, BR - 4, BR - 1)}" fill="${PE_COLOURS.car}"/>`;
  }
  const line = (from, to) => {
    let d = "", pen = false;
    for (const r of rows) {
      if (r.i < from || r.i > to) continue;
      if (r.soc === null) { pen = false; continue; }
      d += `${pen ? "L" : "M"}${pt(r.i + 0.5, rSoc(r.soc))}`;
      pen = true;
    }
    return d;
  };
  const from = Math.max(0, now);
  out += `<path d="${line(0, now)}${line(from, n - 1)}" class="halo"/>`;
  out += `<path d="${line(0, now)}" fill="none" stroke="${PE_COLOURS.battery}" stroke-width="3" stroke-linejoin="round"/>`;
  out += `<path d="${line(from, n - 1)}" fill="none" stroke="${PE_COLOURS.battery}" stroke-width="2" stroke-dasharray="4 4"/>`;
  out += `<circle cx="${C}" cy="${C}" r="168" class="ring solid"/>`;
  for (const h of [0, 3, 6, 9, 12, 15, 18, 21]) {
    const [x, y] = xy((h / 24) * n, 177);
    out += `<text x="${x.toFixed(2)}" y="${(y + 4).toFixed(2)}" text-anchor="middle" class="lab">${String(h).padStart(2, "0")}</text>`;
  }
  const [x1, y1] = xy(now + 0.5, 36), [x2, y2] = xy(now + 0.5, 168);
  if (!over) out += `<line x1="${peFix(x1)}" y1="${peFix(y1)}" x2="${peFix(x2)}" y2="${peFix(y2)}" class="now"/>`;
  const spent = peSpent(rows, at, exportPence), row = rows[at];
  const big = money ? `${spent < -0.005 ? "+" : ""}£${Math.abs(spent).toFixed(2)}` : row.soc === null ? "?" : `${Math.round(row.soc)}%`;
  const under = money ? (now < 0 ? (spent < 0 ? "to earn" : "to pay") : spent < 0 ? "earned" : "spent") : at > now ? "planned" : "battery";
  out += `<text x="${C}" y="${C - 11}" text-anchor="middle" class="lab">${peHalfHour(at)}</text><text x="${C}" y="${C + 7}" text-anchor="middle" class="big">${big}</text>
    <text x="${C}" y="${C + 19}" text-anchor="middle" class="lab">${under}</text>`;
  const radii = { battery: rSoc(row.soc), price: rSoc(pePrice(row.price)), solar: HR + 2 + sunLen(row.solar), house: HR - 2 - sunLen(row.house), grid: gridEnd(row), car: BR - 2.5 };
  const items = peReadings(row, at, now, price.cheap, money, exportPence).map((t) => ({ ...t, r: radii[t.key] }));
  const act = PE_ACTS[row.act];
  if (act) items.push({ key: "act", text: row.act === "grid_charge" ? "Charging" : act[0], colour: act[1], r: GR });
  out += peCallouts(items.map((t) => { const [x, y] = xy(at + 0.5, t.r); return { ...t, x, y }; }), { left: -4, right: 364, top: 2, bottom: 358, centre: C });
  return `<svg class="ck" viewBox="-6 -8 372 376" style="touch-action:none">${out}</svg>`;
}

const PE_TODAY_CSS = `
  :host { display: block; }
  ha-card { padding: 12px 12px 10px; }
  .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  .top b { font-size: 16px; font-weight: 600; }
  .seg { display: inline-flex; border: 1px solid var(--divider-color); border-radius: 999px; overflow: hidden; }
  .seg button { border: 0; background: none; color: var(--secondary-text-color); font: inherit; font-size: 13px; min-height: 40px; padding: 7px 14px; cursor: pointer; }
  .seg button[aria-pressed="true"] { background: var(--primary-color); color: var(--text-primary-color, #fff); }
  .keys i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 5px; }
  .val { font-size: 11.5px; font-weight: 600; fill: var(--primary-text-color); }
  .tag { fill: var(--card-background-color, #fff); fill-opacity: .94; }
  .dot { stroke: var(--card-background-color, #fff); }
  .when { fill: var(--primary-text-color); }
  .whent { font-size: 11.5px; font-weight: 600; fill: var(--card-background-color, #fff); }
  .halo { fill: none; stroke: var(--card-background-color, #fff); stroke-width: 5; stroke-opacity: .7; stroke-linejoin: round; }
  svg { width: 100%; height: auto; display: block; margin: 0 auto; }
  svg.ck { max-width: max(360px, calc(100vh - 200px)); }
  .lab { font-size: 11.5px; fill: var(--secondary-text-color); }
  .big { font-size: 19px; font-weight: 700; fill: var(--primary-text-color); }
  .grid { stroke: var(--divider-color); }
  .ring { fill: none; stroke: var(--divider-color); stroke-dasharray: 2 4; }
  .ring.solid { stroke-dasharray: none; }
  .now { stroke: var(--primary-text-color); stroke-width: 1.5; }
  .probe { stroke: var(--secondary-text-color); stroke-dasharray: 2 3; }
  .pick { fill: var(--primary-text-color); opacity: .1; }
  .keys .strip { flex-basis: 100%; text-align: center; margin-top: 2px; }
  .keys { display: flex; flex-wrap: wrap; gap: 4px 12px; justify-content: center; font-size: 11px; color: var(--secondary-text-color); margin-top: 6px; }
  .chart.loading { opacity: .35; pointer-events: none; }
  .note { text-align: center; font-size: 11px; color: var(--secondary-text-color); margin-top: 4px; }
  .mini { display: flex; justify-content: center; margin-bottom: 4px; }
  .days { display: flex; align-items: center; justify-content: center; gap: 6px; margin: 2px 0 6px; }
  .days button { background: none; border: 1px solid var(--divider-color); color: var(--primary-text-color); border-radius: 22px;
    min-width: 44px; height: 44px; font: inherit; cursor: pointer; }
  .days button:disabled { opacity: .35; cursor: default; }
  .days .date { position: relative; width: 130px; text-align: center; font-weight: 600; border: 1px solid var(--divider-color);
    border-radius: 22px; height: 44px; line-height: 42px; cursor: pointer; padding: 0 10px; }
  .days .date input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
  .days .today { padding: 0 12px; }
`;

class PowerEngineTodayCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._probe = null;
    this._day = null;                                  // another day being looked at (null: today)
    this._dial = "Power";
    let view = null;
    try { view = window.localStorage.getItem(PE_TODAY_KEY); } catch (e) { /* private mode */ }
    this._view = view === "Clock" ? "Clock" : "Timeline";
    this.shadowRoot.innerHTML = `<style>${PE_TODAY_CSS}</style><ha-card><div class="top"><b class="title">Today</b><span class="seg views"></span></div><div class="days" hidden></div><div class="chart"></div><div class="keys"></div></ha-card>`;
    const seg = this.shadowRoot.querySelector(".views");
    for (const v of ["Timeline", "Clock"]) {
      const b = document.createElement("button");
      b.textContent = v;
      b.addEventListener("click", () => { this._view = v; try { window.localStorage.setItem(PE_TODAY_KEY, v); } catch (e) { /* private */ } this._draw(); });
      seg.appendChild(b);
    }
    const chart = this.shadowRoot.querySelector(".chart");
    const pick = (ev) => {
      if (ev.type === "pointermove" && ev.pointerType === "mouse" && !ev.buttons && this._view === "Clock") return;
      const svg = chart.querySelector("svg"), rows = this._rows;
      if (!svg || !rows) return;
      const r = svg.getBoundingClientRect(), n = rows.length;
      let i;
      if (this._view === "Clock") {
        const a = Math.atan2(ev.clientY - r.top - r.height / 2, ev.clientX - r.left - r.width / 2) + Math.PI / 2;
        i = Math.floor((((a + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI)) * n);
      } else i = Math.floor((((ev.clientX - r.left) / r.width) * 360 - 8) / 316 * n);
      i = Math.max(0, Math.min(n - 1, i));
      if (i !== this._probe) { this._probe = i; this._draw(); }
    };
    chart.addEventListener("pointerdown", pick);
    chart.addEventListener("pointermove", pick);
  }

  getCardSize() { return 8; }

  set hass(hass) {
    this._hass = hass;
    const live = hass.states["sensor.pe_state_today"], e = hass.states["sensor.pe_state_export_rate"];
    const other = hass.states["sensor.pe_state_today_day"];
    if (this._day !== null && live && this._day === live.state) this._day = null;    // tomorrow has become today
    const s = this._day === null ? live : other && other.state === this._day ? other : null;     // null: still on its way
    if (s === this._seen && live === this._seenLive && e === this._seenExport) return;
    this._seen = s;
    this._seenLive = live;
    this._seenExport = e;
    this._rows = peTodayRows(s && s.attributes);
    this._now = s && s.attributes ? s.attributes.now || 0 : 0;
    this._past = !!(s && s.attributes && s.attributes.past);
    this._future = !!(s && s.attributes && s.attributes.future);
    this._export = e && e.attributes ? e.attributes.pence : 0;
    this._draw();
  }

  /** Ask the app for another day (admins only: HA's fire_event needs admin); today means the live chart again. */
  async _goto(day) {
    const live = this._hass && this._hass.states["sensor.pe_state_today"];
    const a = (live && live.attributes) || {}, today = live && live.state;
    const payload = peDayPayload(day, a.earliest, a.latest || today);
    if (!payload) return;
    this._day = day === today ? null : day;
    this._probe = null;
    this._seen = undefined;
    this._failed = false;
    this.hass = this._hass;
    try {
      await this._hass.callWS(payload);
      if (this._day !== null) setTimeout(() => { if (this._day === day && !this._rows) { this._failed = true; this._draw(); } }, 8000);
    } catch (err) {
      this._day = null;
      this._seen = undefined;
      this.hass = this._hass;
    }
  }

  _days() {
    const box = this.shadowRoot.querySelector(".days"), hass = this._hass;
    const live = hass && hass.states["sensor.pe_state_today"];
    const a = (live && live.attributes) || {}, today = live && live.state;
    const admin = !!(hass && hass.user && hass.user.is_admin);
    box.hidden = !(admin && a.earliest && today);
    this.shadowRoot.querySelector(".title").textContent = this._day === null || !today ? "Today" : peDayLabel(this._day, today);
    if (box.hidden) return;
    const day = this._day === null ? today : this._day, latest = a.latest || today;
    const key = `${day}|${a.earliest}|${today}|${latest}`;
    if (box.dataset.key === key) return;
    box.dataset.key = key;
    box.innerHTML = `<button class="prev" aria-label="The day before"${peShiftDay(day, -1, a.earliest, today) ? "" : " disabled"}>‹</button>`
      + `<label class="date"><span>${peDayLabel(day, today, true)}</span><input type="date" min="${a.earliest}" max="${latest}" value="${day}"></label>`
      + `<button class="next" aria-label="The day after"${peShiftDay(day, 1, a.earliest, latest) ? "" : " disabled"}>›</button>`
      + `<button class="today"${this._day === null ? " disabled" : ""}>Today</button>`;      // always there, so the arrows stay put
    const step = (d) => { const next = peShiftDay(this._day === null ? today : this._day, d, a.earliest, latest); if (next) this._goto(next); };
    box.querySelector(".prev").addEventListener("click", () => step(-1));
    box.querySelector(".next").addEventListener("click", () => step(1));
    box.querySelector("input").addEventListener("change", (ev) => { if (ev.target.value) this._goto(ev.target.value); });
    box.querySelector(".today").addEventListener("click", () => this._goto(today));
  }

  _draw() {
    const root = this.shadowRoot, rows = this._rows;
    if (!root) return;
    root.querySelectorAll(".views button").forEach((b) => b.setAttribute("aria-pressed", String(b.textContent === this._view)));
    this._days();
    const chart = root.querySelector(".chart"), keys = root.querySelector(".keys");
    // while another day is on its way, the last chart stays, faded: emptying the space would make the page jump
    const waiting = !rows && this._day !== null && !this._failed && !!chart.querySelector("svg");
    chart.classList.toggle("loading", waiting);
    if (waiting) return;
    if (!rows) {
      keys.textContent = "";
      chart.innerHTML = `<div class="note">${this._day === null ? "Nothing to show yet." : this._failed ? "That day didn't load. Try the arrows again." : "Loading that day…"}</div>`;
      return;
    }
    const past = this._day !== null && this._past, future = this._day !== null && this._future;
    const now = future ? -1 : Math.min(this._now, rows.length - 1);
    const at = this._probe === null ? Math.max(0, now) : Math.min(this._probe, rows.length - 1);
    if (this._view === "Clock") {
      chart.innerHTML = `<div class="mini"><span class="seg">${["Power", "Money"].map((d) => `<button data-dial="${d}" aria-pressed="${d === this._dial}">${d}</button>`).join("")}</span></div>`
        + peClock(rows, now, this._probe === null ? null : at, this._dial, this._export, past || future)
        + `<div class="note">Outer ring: battery, price behind (1p = 1%) · middle: sun out, home in · inner: ${this._dial === "Money" ? "paid out, earned in" : "bought out, sold in"}</div>`;
      chart.querySelectorAll("[data-dial]").forEach((b) => b.addEventListener("click", () => { this._dial = b.dataset.dial; this._draw(); }));
    } else chart.innerHTML = peTimeline(rows, now, this._probe === null ? null : at, past || future);
    const key = (c, l) => `<span><i style="background:${c}"></i>${l}</span>`;
    const acts = [...new Set(rows.map((x) => x.act).filter((a) => PE_ACTS[a]))];
    keys.innerHTML = key(PE_COLOURS.battery, "Battery") + key(`${PE_PRICE.cheap}66`, "Cheap price") + key(`${PE_PRICE.dear}66`, "Dear price") + key(PE_COLOURS.solar, "Sun") + key(PE_COLOURS.home, "Home") + key(PE_COLOURS.bought, "Bought") + key(PE_COLOURS.sold, "Sold")
      + (rows.some((x) => (x.car || 0) > 0.1) ? key(PE_COLOURS.car, "Car") : "")
      + `<span class="strip">${this._view === "Clock" ? "Inner line" : "Bottom strip"}:</span>` + acts.map((a) => key(PE_ACTS[a][1], PE_ACTS[a][0])).join("");
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-today-card")) {
  customElements.define("powerengine-today-card", PowerEngineTodayCard);
}
if (typeof module !== "undefined") {
  module.exports = { ...module.exports, peDayPayload, peShiftDay, peDayLabel, peTodayRows, peSpent, peLine, peHalfHour, peReadings, peSpread, peTimeline, peClock };
}
