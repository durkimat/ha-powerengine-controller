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
  assert.deepEqual(h.peNowStatus(states), { word: "Active", reason: "", problem: false, tone: "good", doing: "newer" });
  for (const [word, problem] of [["Passive", false], ["Paused", false], ["Stopped", true], ["Blocked", true], ["Not set up yet", false]]) {
    assert.equal(h.peNowStatus({ [ids.status]: st(word, { reason: "why" }) }).problem, problem, word);
  }
  const doing = (word) => h.peNowStatus({ ...states, [ids.status]: st(word) }).doing;
  assert.deepEqual(["Passive", "Stopped"].map(doing), ["Would be: newer", ""]);
  assert.equal(h.peNowStatus({}).word, "Not running");
  assert.equal(h.peNowStatus({}).problem, true);
});

test("price line", () => {
  const states = { [ids.importRate]: st(0.3, { pence: 30.28, until: "23:00", next_rate_pence: 6.99 }), [ids.exportRate]: st(0.15, { pence: 15 }) };
  assert.equal(h.pePriceLine(states), "Import 30.28p until 23:00 (then 6.99p) · Export 15p");
  assert.equal(h.pePriceLine({}), "");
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
  const parts = ["menu.js", "picture.js", "picture-life.js", "now.js"].map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
  assert.doesNotThrow(() => new Function(`(() => {\n${parts.join("")}})();`));
});
