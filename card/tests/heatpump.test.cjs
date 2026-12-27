const { test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../new/heatpump.js");

const data = { battery_kwh: 18, cheap_p: 7, peak_p: 28, export_p: 15, cheap_hours: 6, house_day_kwh: 15.2,
  solar_year_kwh_day: 8, charge_kw: 5 };
const months = h.peHeatMonths(null);
const cfg = { months, sun: Array(12).fill(1), hotWater: 5, battery: 18, usable: 0.9, efficiency: 0.95, night: 4, sell: false };

test("months fall back to typical temperatures and use your own when there are enough", () => {
  assert.equal(months.length, 12);
  assert.equal(months[0].length, 5);
  const own = h.peHeatMonths({ start: "2026-01-01", values: Array(31).fill(1.5) });
  assert.deepEqual(own[0], [1.5, 1.5, 1.5, 1.5, 1.5]);
  assert.deepEqual(own[1], months[1]);
});

test("a year of gas is worked out from the days there are, or not at all", () => {
  const temps = { start: "2026-10-01", values: Array(60).fill(5.5) };
  const gas = {};
  for (let i = 0; i < 60; i++) gas[new Date(Date.parse("2026-10-01T12:00:00Z") + i * 864e5).toISOString().slice(0, 10)] = 65;
  const days = h.peHeatDays(gas, temps);
  assert.equal(days.length, 60);
  const year = h.peHeatGasYear(days, months);
  assert.equal(year.hotWater, 5);                     // no warm days: assumed
  assert.ok(year.gas > 10000 && year.gas < 18000, String(year.gas));
  assert.equal(h.peHeatGasYear(days.slice(0, 10), months), null);
});

test("defaults are your figures, and labelled guesses where there are none", () => {
  const d = h.peHeatDefaults(data, { price: 6.59 }, { gas: 14980 });
  assert.deepEqual([d.gas, d.gasP, d.gasS, d.cheap, d.house], [15000, 6.59, 32, 7, 15]);
  assert.equal(h.peHeatDefaults(data, {}, null).gas, 12000);
});

test("a better COP costs less, and a battery too dear to repay is not the best", () => {
  const v = h.peHeatDefaults(data, { price: 6.59, standing: 34 }, { gas: 15000 });
  const run = h.peHeatRun(v, cfg);
  const at = (i) => run.runs[i][0].cost;
  assert.ok(at(0) > at(1) && at(1) > at(2));
  assert.ok(run.runs[1][0].hp > 3000 && run.runs[1][0].hp < 4500);
  assert.equal(run.bests[1].B, 18);
  assert.equal(h.peHeatUpfront(v, cfg, 18), 4500);
  assert.equal(h.peHeatUpfront(v, cfg, 30), 4500 + 30 * 400 + 1000);
  const cheap = h.peHeatRun({ ...v, price: 0, fit: 0 }, cfg);
  assert.ok(cheap.bests[1].B > 18);
});

test("the cheapest day fills at the cheap price and empties at the dear one", () => {
  const price = Array.from({ length: 48 }, (_, i) => (i < 12 ? 7 : 28)), load = Array(48).fill(0.5);
  const none = h.peHeatCheapestDay(load, price, 15, 0, 5, 1, false);
  assert.ok(Math.abs(none - (6 * 7 + 18 * 28) / 100) < 1e-9);
  const big = h.peHeatCheapestDay(load, price, 15, 30, 5, 1, false);
  assert.ok(Math.abs(big - (24 * 7) / 100) < 0.2, String(big));
  assert.ok(h.peHeatCheapestDay(load, price, 15, 30, 5, 1, true) < big);          // selling the spare
  const flat = h.peHeatCheapestDay(load, Array(48).fill(20), 15, 30, 5, 0.9, false);
  assert.ok(Math.abs(flat - 4.8) < 1e-9);
});

test("other tariffs are compared on the same house, cheapest first", () => {
  const prices = Array.from({ length: 48 }, (_, i) => (i < 12 ? 7 : 28));
  const v = h.peHeatDefaults(data, {}, { gas: 15000 });
  const rows = h.peHeatTariffs(v, cfg, { own: { prices, without_slots: prices, standing_p: 50 },
    tariffs: [{ name: "Flat", prices: Array(48).fill(25), standing_p: 50 }] }, 30);
  assert.equal(rows.length, 2);
  assert.equal(rows[rows.length - 1].name, "Flat");
  assert.ok(rows[0].big <= rows[0].keep);
});

test("keeping gas is priced the same way as the tariffs", () => {
  const prices = Array(48).fill(20);
  const v = h.peHeatDefaults(data, {}, { gas: 15000 });
  const gas = { months: Array(12).fill(80) };
  const dear = h.peHeatKeepingGas(v, cfg, { own: { prices, standing_p: 50 } }, gas);
  const cheap = h.peHeatKeepingGas(v, cfg, { own: { prices: Array(48).fill(10), standing_p: 50 } }, gas);
  assert.ok(dear > cheap && cheap > 960);
});

test("smart slots bring the day rate down only as far as you expect to keep them", () => {
  const without = Array.from({ length: 48 }, (_, i) => (i < 12 ? 7 : 28)), withSlots = without.map((p) => (p === 28 ? 18 : p));
  const d = { own: { prices: withSlots, without_slots: without, standing_p: 50 } };
  assert.ok(Math.abs(h.peHeatSlotDiscount(d) - 10) < 1e-9);
  const v = h.peHeatDefaults(data, {}, { gas: 15000 });
  assert.equal(v.smart, 0);
  assert.equal(h.peHeatWithSlots(v, d).peak, 28);
  const half = h.peHeatWithSlots(v, d, 50);
  assert.ok(Math.abs(half.peak - 23) < 1e-9);
  assert.ok(Math.abs(half.share - 5 / 21) < 1e-9);
});

test("the supply adds up, and a bigger battery buys less at the day rate", () => {
  const v = h.peHeatDefaults(data, {}, { gas: 15000 });
  const model = h.peHeatModel(v, cfg);
  const total = (B) => h.peHeatSupply(v, cfg, model, B, 3.5).reduce((a, m) => a + m.day, 0);
  assert.ok(total(18) > total(30) && total(30) >= 0);
  const jan = h.peHeatSupply(v, cfg, model, 18, null)[0];
  assert.ok(Math.abs(jan.cheap + jan.battery + jan.solar + jan.slot + jan.day - 31 * (cfg.night + v.house)) < 1);
});

test("the pump takes from what you sell now, as far as the smart slots last", () => {
  const c = { ...cfg, sell: true, sold: 20 };
  const v = h.peHeatDefaults(data, {}, { gas: 15000 });
  const full = { ...v, smart: 100 };
  assert.equal(h.peHeatSold(full, c, 18, 0, 12), 20);
  assert.equal(h.peHeatSold(full, c, 18, 15, 16.2), 5);
  assert.ok(h.peHeatSold(full, c, 30, 15, 20) > 5);                       // added capacity sells too
  assert.ok(Math.abs(h.peHeatSold(v, c, 18, 0, 12) - (18 * 0.9 - 12)) < 1e-9);   // no slots: the leftover only
  assert.equal(h.peHeatSold(full, { ...c, sell: false }, 18, 0, 12), 0);
  const model = h.peHeatModel(full, c);
  const lost = h.peHeatSellingLost(full, c, model, 3.5);
  assert.ok(lost > 60 && lost < 200, String(lost));
  assert.ok(h.peHeatSellingLost(v, c, model, 3.5) < lost);
});

test("air-con you'd buy anyway comes off the up-front cost, and cooling extras go on", () => {
  const v = h.peHeatDefaults(data, {}, { gas: 15000 });
  assert.deepEqual([v.aircon, v.cooling], [0, 0]);
  assert.equal(h.peHeatUpfront({ ...v, aircon: 7500 }, cfg, 18), -3000);
  assert.equal(h.peHeatUpfront({ ...v, aircon: 7500, cooling: 3000 }, cfg, 18), 0);
});
