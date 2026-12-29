const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const h = require("../new/now.js");

const st = (state, attributes = {}) => ({ state: String(state), attributes });
const ids = h.PE_NOW_IDS;

test("readings are kW with PowerEngine's signs, and unknown stays unknown", () => {
  const states = { [ids.solar]: st(2100), [ids.grid]: st(-400), [ids.batt]: st("unavailable"), [ids.soc]: st(62), [ids.car]: st(0) };
  const r = h.peNowReadings(states, {});
  assert.deepEqual(r, { solar: 2.1, home: null, grid: -0.4, batt: null, car: 0, soc: 62 });
  assert.equal(h.peNowReadings(states, { solar: false, car: false }).solar, null);
  assert.equal(h.peNowReadings(states, { car: false }).car, null);
});

test("status: a problem only when Stopped or Blocked, and the newest decision is what it is doing", () => {
  const states = {
    [ids.status]: st("Active", { reason: "Running" }),
    [ids.activity]: st("x", { entries: [{ time: "2026-12-13T11:00", text: "newer" }, { time: "2026-12-13T10:00", text: "older" }] }),
  };
  assert.deepEqual(h.peNowStatus(states), { word: "Active", free: "", reason: "", problem: false, tone: "good", doing: "newer" });
  for (const [word, problem] of [["Passive", false], ["Paused", false], ["Stopped", true], ["Blocked", true], ["Not set up yet", false]]) {
    assert.equal(h.peNowStatus({ [ids.status]: st(word, { reason: "why" }) }).problem, problem, word);
  }
  const doing = (word) => h.peNowStatus({ ...states, [ids.status]: st(word) }).doing;
  assert.deepEqual(["Passive", "Stopped"].map(doing), ["Would be: newer", ""]);
  assert.equal(h.peNowStatus({}).word, "Not running");
  assert.equal(h.peNowStatus({}).problem, true);
  const free = { ...states, [ids.importRate]: st("0", { free: true, until: "06:00" }) };
  assert.equal(h.peNowStatus(free).free, "Free power until 06:00");
});

test("price line", () => {
  const states = { [ids.importRate]: st(0.3, { pence: 30.28, until: "23:00", next_rate_pence: 6.99 }), [ids.exportRate]: st(0.15, { pence: 15 }) };
  assert.equal(h.pePriceLine(states), "Import 30.28p until 23:00 (then 6.99p) · Export 15p");
  assert.equal(h.pePriceLine({}), "");
});

test("the price line says so while power is free", () => {
  const states = { [ids.importRate]: st(0, { pence: 0, free: true, until: "16:00" }), [ids.exportRate]: st(0.15, { pence: 15 }) };
  assert.equal(h.pePriceLine(states), "Free power now until 16:00: importing costs nothing · Export 15p");
});

test("the sun is south and low at a December noon, east in a June morning, down at night", () => {
  const winter = h.peSunPosition(new Date(Date.UTC(2026, 11, 13, 12, 0)), 52.4, -1.9);
  assert.ok(winter.el > 13 && winter.el < 16, String(winter.el));
  assert.ok(Math.abs(winter.az - 180) < 4, String(winter.az));
  const morning = h.peSunPosition(new Date(Date.UTC(2026, 5, 21, 6, 0)), 52.4, -1.9);
  assert.ok(morning.az > 60 && morning.az < 100 && morning.el > 10, `${morning.az} ${morning.el}`);
  assert.ok(h.peSunPosition(new Date(Date.UTC(2026, 11, 13, 0, 0)), 52.4, -1.9).el < -50);
});

test("panel direction comes from the solar forecast (0 = north, -90 = east), south when it says nothing", () => {
  assert.equal(h.pePanelAzimuth({ "sensor.site": st(1, { azimuth: -94, tilt: 40 }) }), 94);
  assert.equal(h.pePanelAzimuth({ "sensor.site": st(1, { azimuth: 180, tilt: 40 }) }), 180);
  assert.equal(h.pePanelAzimuth({ "sensor.site": st(1, { azimuth: 90, tilt: 40 }) }), 270);
  assert.equal(h.pePanelAzimuth({ "sensor.other": st(1) }), 180);
});

test("weather", () => {
  assert.equal(h.peWeather({ "weather.home": st("pouring") }), "Rain");
  assert.equal(h.peWeather({ "weather.home": st("partlycloudy") }), "Cloudy");
  assert.equal(h.peWeather({ "weather.home": st("sunny") }), "Clear");
  assert.equal(h.peWeather({}), "Clear");
});

test("the joined card parses as one script", () => {
  const dir = path.join(__dirname, "..", "new");
  const parts = ["menu.js", "picture.js", "picture-acts.js", "picture-life.js", "now.js", "today.js", "money.js"].map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
  assert.doesNotThrow(() => new Function(`(() => {\n${parts.join("")}})();`));
});

const today = require("../new/today.js");
const money = require("../new/money.js");

test("today: half-hour energy is shown as power, and gaps stay gaps", () => {
  const rows = today.peTodayRows({ soc: [50, null, 60], solar: [0.5, null, 1], house: [0.25, 0.2, 0.1], car: [0, null, null],
    grid: [1, null, -0.5], price: [7, 30, 30], act: ["grid_charge", null, "export"] });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].solar, 1);
  assert.equal(rows[1].solar, null);
  assert.equal(today.peTodayRows({}), null);
  assert.equal(today.peLine(rows, "soc", 0, 2, (i) => i, (v) => v), "M0.0 50.0M2.0 60.0");
  // bought 1 kWh at 7p, then sold 0.5 kWh at 15p
  assert.ok(Math.abs(today.peSpent(rows, 2, 15) - (1 * 7 - 0.5 * 15) / 100) < 1e-9);
  assert.equal(today.peHalfHour(35), "17:30");
});

test("costs: a chosen range can cross months, either way round", () => {
  const daily = ["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"].map((date, i) => ({ date, done: i < 3 }));
  const picked = money.peChosen(daily, { from: "2026-11-01", to: "2026-10-31" });
  assert.deepEqual(picked.rows.map((r) => r.date), ["2026-10-31", "2026-11-01"]);
  assert.deepEqual(money.peChosen(daily, { key: "today" }).rows.map((r) => r.date), ["2026-11-02"]);
  assert.deepEqual(money.peChosen(daily, { key: "month", month: "2026-10" }).rows.map((r) => r.date), ["2026-10-30", "2026-10-31"]);
  assert.equal(money.peShift("2026-01", -1), "2025-12");
});

test("costs: energy flows add up over the days that have them", () => {
  const flows = money.peFlows([{ fl: [1, 0, 2, 0, 3, 0, 0, 4, 0, 0] }, { fl: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, {}]);
  assert.equal(flows.days, 2);
  assert.deepEqual(flows.links.find((l) => l.from === "Solar" && l.to === "Home"), { from: "Solar", to: "Home", kwh: 2 });
  assert.ok(!flows.links.some((l) => l.to === "Sold"));
});

test("costs: the totals are the present Costs page's own sums", () => {
  const { waterfallSteps } = require("../ha-powerengine-card.js");
  const day = { date: "2026-10-01", done: true, none: 6, solar: 4, tariff: 3, actual_adj: 1.5, carry: 0, events_metered: 0, axle_income: 0 };
  const t = money.peTotals([day, day], { tariff: "My tariff" }, waterfallSteps);
  assert.deepEqual([t.none, t.paid, t.saved], [12, 3, 9]);
  assert.deepEqual(t.parts, [{ label: "Solar", value: 4 }, { label: "My tariff", value: 2 }, { label: "PowerEngine", value: 3 }]);
});

test("costs: older days and weeks get their energy flows back", () => {
  const { costsHistoryRows } = require("../ha-powerengine-card.js");
  const f = ["s_h", "s_c", "s_b", "s_e", "b_h", "b_c", "b_e", "g_h", "g_c", "g_b"];
  const packed = (from, extra = {}) => ({ attributes: { from, d: [0], f: [...f, ...Object.keys(extra)], x: [...f.map((_, i) => [i + 1]), ...Object.values(extra).map((v) => [v])] } });
  const daily = [{ date: "2025-06-02", n: 7 }, { date: "2026-10-01" }, { date: "2026-10-02" }, { date: "2026-12-12", fl: [9, 0, 0, 0, 0, 0, 0, 0, 0, 0] }];
  const rows = money.peWithFlows(daily, { "sensor.pe_cost_flows": packed("2026-10-01"), "sensor.pe_cost_flows_weeks": packed("2025-06-02", { fn: 6 }) }, costsHistoryRows);
  assert.deepEqual(rows[1].fl, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(rows[2].fl, undefined);
  assert.equal(rows[3].fl[0], 9);
  assert.equal(money.peDayCount(rows), 10);
  assert.equal(money.peFlows(rows).days, 8);
  assert.deepEqual(money.peChosen(rows, { from: "2025-06-05" }).rows.map((r) => r.date), ["2025-06-02"]);
});

test("today: labels are spread so none overlap, and stay on the chart", () => {
  const out = today.peSpread([100, 101, 102, 250], 15, 20, 250);
  const sorted = [...out].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i] - sorted[i - 1] >= 15 - 1e-9);
  assert.ok(sorted[0] >= 20 && sorted[sorted.length - 1] <= 250);
});

test("today: the labels say only what there is to say", () => {
  const row = { i: 0, soc: 64.4, solar: 0, house: 0.4, car: 7, grid: -3, price: 6.99, act: "export" };
  const keys = today.peReadings(row, 0, 0, () => true, false, 15).map((t) => t.key);
  assert.deepEqual(keys, ["battery", "price", "house", "grid", "car"]);
  assert.equal(today.peReadings(row, 0, 0, () => true, true, 15).find((t) => t.key === "grid").text, "earned 22.5p");
  assert.ok(!today.peReadings(row, 1, 0, () => true, false, 15).some((t) => t.key === "car"), "no car figure for a half-hour still to come");
});

test("today: price is drawn behind the battery at 1p to 1%, on both views", () => {
  const rows = today.peTodayRows({ soc: [50, 60], price: [25, 250], solar: [0, 0], house: [0.2, 0.2], car: [0, 0], grid: [0, 0], act: ["hold", "hold"] });
  const tl = today.peTimeline(rows, 0, null);
  assert.match(tl, /height="25\.0"/);
  assert.match(tl, /height="100\.0"/, "a price over 100p stops at the top");
  assert.match(tl, />price 25p</);
  assert.match(today.peClock(rows, 0, null, "Power", 15), />price 25p</);
});

test("picture: there are twenty more visitors, each with a time to come and a way to be made", () => {
  const src = fs.readFileSync(path.join(__dirname, "../new/picture-acts.js"), "utf8");
  const acts = new Function("BS", "BX", "BZ", `${src}\nreturn MORE_ACTS;`)(0.72, -0.77, -0.64);
  assert.equal(Object.keys(acts).length, 20);
  for (const [name, a] of Object.entries(acts)) {
    assert.equal(typeof a.when, "function", name);
    assert.equal(typeof a.make, "function", name);
  }
});

test("a flat tile on a page is never narrower than half, as in a section", () => {
  const { peSpan } = require("../new/page.js");
  assert.equal(peSpan({ type: "tile", grid_options: { columns: 3 } }), 6);
  assert.equal(peSpan({ type: "tile", grid_options: { columns: "full" } }), 12);
  assert.equal(peSpan({ type: "tile", vertical: true, grid_options: { columns: 3 } }), 3);
  assert.equal(peSpan({ type: "custom:powerengine-toggle-card", grid_options: { columns: 3 } }), 3);
});

test("the Today chart's day stepper asks only for days the app has", () => {
  const t = require("../new/today.js");
  assert.deepEqual(t.peDayPayload("2026-12-14", "2026-11-01", "2026-12-15"),
    { type: "fire_event", event_type: "pe_today_day", event_data: { date: "2026-12-14" } });
  assert.equal(t.peDayPayload("2026-10-31", "2026-11-01", "2026-12-15"), null);       // before the first record
  assert.equal(t.peDayPayload("2026-12-16", "2026-11-01", "2026-12-15"), null);       // after today
  assert.equal(t.peDayPayload("14 Dec", "2026-11-01", "2026-12-15"), null);
  assert.equal(t.peShiftDay("2026-12-15", -1, "2026-11-01", "2026-12-15"), "2026-12-14");
  assert.equal(t.peShiftDay("2026-12-15", 1, "2026-11-01", "2026-12-15"), null);
  assert.equal(t.peShiftDay("2026-11-01", -1, "2026-11-01", "2026-12-15"), null);
  assert.equal(t.peShiftDay("2026-10-25", 1, "2026-10-01", "2026-12-15"), "2026-10-26");   // across a clock change
});

test("days are named as people say them", () => {
  const { peDayLabel } = require("../new/today.js");
  assert.equal(peDayLabel("2026-12-15", "2026-12-15"), "Today");
  assert.equal(peDayLabel("2026-12-14", "2026-12-15"), "Yesterday");
  assert.equal(peDayLabel("2026-12-12", "2026-12-15"), "Sat 12 Dec");
  assert.equal(peDayLabel("2026-12-15", "2026-12-15", true), "Tue 15 Dec");
  assert.equal(peDayLabel("2025-12-12", "2026-12-15"), "Fri 12 Dec 2025");
});

test("a day that is over has no now line and nothing planned", () => {
  const t = require("../new/today.js");
  const rows = Array.from({ length: 48 }, (_, i) => ({ i, soc: 50, solar: 0, house: 1, car: 0, grid: 1, price: 7, act: "self_use" }));
  assert.match(t.peTimeline(rows, 47, null, false), /class="now"/);
  assert.doesNotMatch(t.peTimeline(rows, 47, null, true), /class="now"/);
  assert.doesNotMatch(t.peClock(rows, 47, null, "Power", 15, true), /class="now"/);
});

test("the picture shows a small reading in watts, not as nothing", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "../new/picture.js"), "utf8");
  const line = src.split("\n").find((l) => l.startsWith("const kw = "));
  const kw = new Function(`${line}; return kw;`)();
  assert.equal(kw(0.029), "29 W");
  assert.equal(kw(-0.05), "50 W");
  assert.equal(kw(0.002), "–");
  assert.equal(kw(1.26), "1.3 kW");
  assert.equal(kw(null), "?");
});

test("where the energy went has the battery once, in the middle", () => {
  const money = require("../new/money.js");
  const colours = { solar: "#1", home: "#2", car: "#3", battery: "#4", bought: "#5", sold: "#6" };
  const { links } = money.peFlows([{ fl: [2, 0, 3, 1, 4, 0, 5, 6, 0, 7] }]);
  const svg = money.peSankey(links, colours);
  assert.equal((svg.match(/>Battery</g) || []).length, 1);                 // one label, not one on each side
  assert.match(svg, />10\.0 in · 9\.0 out</);                              // 3 + 7 in, 4 + 5 out
  assert.match(svg, /Solar to Home: 2\.0 kWh/);                            // straight across, behind the battery
  assert.match(svg, /Solar to Battery: 3\.0 kWh/);
  assert.match(svg, /Battery to Grid export: 5\.0 kWh/);
  assert.match(svg, />Grid import<.*?>13\.0 kWh bought</s);
  assert.match(svg, />Grid export<.*?>6\.0 kWh sold</s);
  assert.doesNotMatch(svg, /to Solar|to Grid import/);
  assert.ok(money.peSankey(money.peFlows([{ fl: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] }]).links, colours).includes("Solar to Home"));   // no battery at all
});

test("the top of the Costs page names what was saved, paid and the no-solar figure", () => {
  const { peSummary } = require("../new/money.js");
  const a = peSummary({ saved: 6.22, paid: 0.49, none: 6.71 });
  assert.match(a, />You saved<.*£6\.22.*You paid<\/span><b>£0\.49<.*No solar or battery<\/span><b>£6\.71</s);
  assert.match(a, /class="saved" style="width:92\.7%"/);                     // 6.22 of 6.71
  const b = peSummary({ saved: 8.4, paid: -1.2, none: 7.2 });
  assert.match(b, /You were paid<\/span><b>£1\.20</);
  assert.match(b, /style="width:100\.0%"/);                                  // never past the whole bar
  assert.doesNotMatch(peSummary({ saved: 0, paid: 0, none: 0 }), /class="split"/);   // nothing to compare
});

test("the saving's parts are one bar and a key in the same card, a cost part hatched with a minus", () => {
  const { peSummary } = require("../new/money.js");
  const t = { saved: 6.93, paid: -0.47, none: 6.46, parts: [{ label: "Solar", value: 0.85 }, { label: "My tariff", value: 8.6 }, { label: "PowerEngine", value: -2.52 }] };
  const html = peSummary(t, { tariff: "My tariff" });
  assert.match(html, /Where the saving came from/);
  assert.equal((html.match(/<i style="width:/g) || []).length, 3);              // one segment for each part
  assert.match(html, /<span class="what">PowerEngine<\/span><b>−£2\.52<\/b>/);
  assert.match(html, /repeating-linear-gradient/);                             // the cost part is hatched
  assert.match(html, /style="width:7\.1%/);                                    // 0.85 of 11.97 (sizes ignore the sign)
  assert.doesNotMatch(peSummary({ saved: 1, paid: 1, none: 2, parts: [] }, {}), /Where the saving came from/);
});

test("tomorrow is all plan: a label, no now line, every half-hour faded", () => {
  assert.equal(today.peDayLabel("2026-12-30", "2026-12-29"), "Tomorrow");
  const rows = today.peTodayRows({ soc: [50, 60], price: [25, 7], solar: [0, 0], house: [0.2, 0.2], car: [0, 0], grid: [0.5, 0.5], act: ["hold", "grid_charge"] });
  const tl = today.peTimeline(rows, -1, null, true), clock = today.peClock(rows, -1, null, "Money", 15, true);
  assert.match(tl, /00:00 · planned/);
  assert.doesNotMatch(tl, /class="now"/);
  assert.doesNotMatch(tl, /opacity="0\.7"/);
  assert.match(clock, /to pay/);
  assert.doesNotMatch(tl + clock, /NaN|undefined/);
});
