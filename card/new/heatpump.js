/* custom:powerengine-heatpump-card: what replacing gas heating with a heat pump might cost or save, and whether a bigger
 * battery would pay for itself. Gas use and gas prices are read from Home Assistant, your prices, house use, battery and
 * outside temperatures, and other tariffs' prices, from sensor.pe_cost_heat_model. Everything assumed is a slider; the sums run in the browser.
 *
 * card options (all optional): gas_statistic, gas_price_entity, gas_standing_entity */

const PE_HEAT_SENSOR = "sensor.pe_cost_heat_model";
const PE_HEAT_STORE = "powerengine-heatpump";
const PE_HEAT_MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const PE_HEAT_LEN = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
// UK typical monthly means and spread, used only where a year of your own temperatures isn't there yet
const PE_HEAT_TYPICAL = [4.7, 5, 7.2, 9.5, 12.8, 15.9, 18.1, 17.8, 15, 11.5, 7.6, 5.3];
const PE_HEAT_SPREAD = [-4.2, -1.7, 0, 1.7, 4.2];
const PE_HEAT_BASE = 15.5, PE_HEAT_COLD = -3, PE_M3_KWH = 11.2;

/** Five representative outside temperatures for each month: your own where there are enough days. */
function peHeatMonths(temps) {
  const by = PE_HEAT_MONTHS.map(() => []);
  if (temps && temps.start) {
    const t0 = Date.parse(`${temps.start}T12:00:00Z`);
    temps.values.forEach((v, i) => { if (v !== null) by[new Date(t0 + i * 864e5).getUTCMonth()].push(v); });
  }
  return by.map((days, m) => {
    if (days.length < 20) return PE_HEAT_SPREAD.map((q) => PE_HEAT_TYPICAL[m] + q);
    days.sort((a, b) => a - b);
    return [0, 1, 2, 3, 4].map((i) => {
      const part = days.slice(Math.floor((i * days.length) / 5), Math.floor(((i + 1) * days.length) / 5));
      return part.reduce((a, b) => a + b, 0) / part.length;
    });
  });
}

/** Days of gas with their outside temperature: {date: kWh} and the temps block -> [[temp, kwh, date]]. */
function peHeatDays(gas, temps) {
  if (!temps || !temps.start) return [];
  const t0 = Date.parse(`${temps.start}T12:00:00Z`);
  return Object.keys(gas || {}).sort().map((d) => {
    const t = temps.values[Math.round((Date.parse(`${d}T12:00:00Z`) - t0) / 864e5)];
    return t === null || t === undefined || !(gas[d] > 0) ? null : [t, gas[d], d];
  }).filter(Boolean);
}

/** A year of gas from the days there are: hot water from the warm days, heating per degree from the rest. */
function peHeatGasYear(days, months) {
  const warm = days.filter((d) => d[0] >= PE_HEAT_BASE).map((d) => d[1]).sort((a, b) => a - b);
  const hotWater = warm.length >= 5 ? warm[Math.floor(warm.length / 4)] : 5;   // low quartile: some warm days still heat
  const cold = days.filter((d) => d[0] < PE_HEAT_BASE - 1);
  if (cold.length < 30) return null;
  const sum = cold.reduce((a, d) => a + (PE_HEAT_BASE - d[0]), 0);
  const perDegree = cold.reduce((a, d) => a + Math.max(0, d[1] - hotWater), 0) / sum;
  return { gas: hotWater * 365 + perDegree * peHeatDegreeDays(months), hotWater };
}

function peHeatDegreeDays(months) {
  return months.reduce((a, q, m) => a + q.reduce((b, t) => b + Math.max(0, PE_HEAT_BASE - t), 0) * (PE_HEAT_LEN[m] / 5), 0);
}

/** The house as the sliders describe it: heat wanted and heat pump electricity at an outside temperature. The electricity
 *  is scaled so the year's average is the chosen COP. */
function peHeatModel(v, cfg) {
  const perDegree = Math.max(0, v.gas - 365 * cfg.hotWater) / peHeatDegreeDays(cfg.months), eff = v.eff / 100;
  const space = (t) => Math.max(0, PE_HEAT_BASE - t) * perDegree * eff, hw = cfg.hotWater * eff;
  const shape = (t) => Math.min(1.45, Math.max(0.6, 1 + 0.03 * (t - 7)));
  let heat = 0, raw = 0;
  cfg.months.forEach((q, m) => q.forEach((t) => {
    heat += (space(t) + hw) * PE_HEAT_LEN[m];
    raw += (space(t) / shape(t) + hw / (0.8 * shape(t))) * PE_HEAT_LEN[m];
  }));
  const k = heat ? raw / heat : 1;
  return { perDegree, space, hw, elec: (t, cop) => ({ s: space(t) / (shape(t) * cop * k), w: hw / (0.8 * shape(t) * cop * k) }) };
}

/** kWh sold from the battery in a day. With the smart slots you keep, what you sell now (they refill it in the day),
 *  less what the pump takes from it, plus one extra fill of any capacity added; without them, only what one overnight
 *  charge has left over. */
function peHeatSold(v, cfg, B, pump, from) {
  if (!cfg.sell) return 0;
  const night = v.hours * v.kw * cfg.efficiency, usable = Math.min(B * cfg.usable, night);
  const spare = Math.max(0, usable - from), slots = cfg.sold ? (v.smart || 0) / 100 : 0;
  const extra = Math.max(0, usable - Math.max(from, Math.min(cfg.battery * cfg.usable, night)));
  return slots * (Math.max(0, (cfg.sold || 0) - pump) + extra) + (1 - slots) * spare;
}

/** One day's electricity in pounds: `sp`/`wa` heat pump kWh, `sun` solar kWh, `B` battery kWh. */
function peHeatDay(v, cfg, B, sp, wa, sun) {
  const inCheap = wa + (sp * v.shift) / 100, out = sp * (1 - v.shift / 100);
  const need = v.house + out, net = Math.max(0, need - sun), spare = Math.max(0, sun - need);
  const usable = Math.min(B * cfg.usable, v.hours * v.kw * cfg.efficiency), from = Math.min(net, usable), peak = net - from;
  const round = cfg.efficiency * cfg.efficiency;
  let p = (cfg.night + inCheap) * v.cheap + (from / round) * v.cheap + peak * v.peak - spare * v.exp;
  p -= peHeatSold(v, cfg, B, out, from) * Math.max(0, v.exp - v.cheap / round);
  return p / 100;
}

/** A whole year with battery `B`; `cop` null keeps gas (and today's battery). */
function peHeatYear(v, cfg, model, B, cop) {
  const months = [];
  let cost = 0, hp = 0;
  cfg.months.forEach((q, m) => {
    let month = 0, heating = 0;
    q.forEach((t) => {
      const n = PE_HEAT_LEN[m] / 5, sun = v.solar * cfg.sun[m];
      if (cop === null) {
        const gas = (((model.space(t) + model.hw) / (v.eff / 100)) * v.gasP + v.gasS) / 100;
        month += (peHeatDay(v, cfg, cfg.battery, 0, 0, sun) + gas) * n;
        heating += gas * n;
      } else {
        const e = model.elec(t, cop), day = peHeatDay(v, cfg, B, e.s, e.w, sun);
        month += day * n;
        heating += (day - peHeatDay(v, cfg, B, 0, 0, sun)) * n;
        hp += (e.s + e.w) * n;
      }
    });
    cost += month;
    months.push(heating);
  });
  return { cost, months, hp };
}

function peHeatSizes(now) {
  const out = [now], top = Math.max(60, Math.ceil(now * 2.5));
  for (let b = Math.ceil(now / 2) * 2 + 2; b <= top; b += 2) out.push(b);
  return out;
}

// --- other tariffs: the same house, half-hour by half-hour -------------------------------------

/** The cheapest way through one day: the battery level is chosen for every half-hour (dynamic programming).
 *  `load` kWh a half-hour (net of solar; negative is spare solar), prices in p, `cap` usable kWh. Returns pounds. */
function peHeatCheapestDay(load, price, exp, cap, kw, eff, sell) {
  const n = 48;
  let lowest = 0;                                   // start where a cheap run begins, with the battery empty
  for (let i = 1; i < n; i++) if (price[i] < price[lowest]) lowest = i;
  while (price[(lowest + n - 1) % n] <= price[lowest] + 0.01 && (lowest + n - 1) % n !== lowest) {
    const back = (lowest + n - 1) % n;
    if (price.every((p) => p <= price[back] + 0.01)) break;          // one price all day
    lowest = back;
  }
  const levels = cap > 0 ? Math.max(1, Math.min(40, Math.round(cap / 0.6))) : 0;
  const step = levels ? cap / levels : 0;
  const up = step ? Math.max(1, Math.floor(((kw / 2) * eff) / step + 1e-9)) : 0;
  const down = step ? Math.max(1, Math.floor(kw / 2 / eff / step + 1e-9)) : 0;
  let best = new Float64Array(levels + 1).fill(0);                   // cost from here to the end of the day
  for (let t = n - 1; t >= 0; t--) {
    const i = (lowest + t) % n, l = load[i], p = price[i], next = best;
    const now = new Float64Array(levels + 1);
    for (let a = 0; a <= levels; a++) {
      const at = (x) => {                                             // cost from level x, between the steps too
        if (!levels) return next[0];
        const j = Math.min(levels - 1, Math.floor(x / step)), f = x / step - j;
        return next[j] + (next[j + 1] - next[j]) * f;
      };
      const from = a * step, spare = Math.max(0, -l);
      const cost = (to) => {
        const d = to - from;
        let net = l + (d > 0 ? d / eff : d * eff);
        if (net < 0 && !sell) net = Math.max(net, -spare);             // the battery doesn't sell
        return (net > 0 ? net * p : net * exp) + at(to);
      };
      let low = Infinity;
      for (let b = Math.max(0, a - down); b <= Math.min(levels, a + up); b++) low = Math.min(low, cost(b * step));
      // exactly the house's use from the battery, or exactly the spare solar into it
      const exact = l > 0 ? Math.max(0, from - Math.min(l, kw / 2) / eff) : Math.min(cap, from + Math.min(spare, kw / 2) * eff);
      low = Math.min(low, cost(levels ? exact : 0));
      now[a] = low;
    }
    best = now;
  }
  return best[0] / 100;
}

/** A day's load by half-hour: house (your shape), heat pump (hot water and the shiftable heating in the cheapest
 *  half-hours, the rest spread evenly) less the solar around the middle of the day. */
function peHeatLoad(v, cfg, price, sp, wa, sun) {
  const order = price.map((p, i) => [p, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[1]);
  const cheap = new Set(order.slice(0, Math.max(1, Math.round(v.hours * 2))));
  const house = v.house + cfg.night;
  const shape = cfg.shape || new Array(48).fill(1 / 48);
  const sunny = [];
  for (let i = 16; i < 36; i++) sunny.push(Math.sin((Math.PI * (i - 15.5)) / 20));
  const total = sunny.reduce((a, b) => a + b, 0);
  return shape.map((s, i) => {
    let kwh = s * house + (sp * (1 - v.shift / 100)) / 48;
    if (cheap.has(i)) kwh += (wa + (sp * v.shift) / 100) / cheap.size;
    if (i >= 16 && i < 36) kwh -= (sun * sunny[i - 16]) / total;
    return kwh;
  });
}

/** A year's electricity on one tariff, with a heat pump (`cop`) or without, in pounds, standing charge included. */
function peHeatTariffYear(v, cfg, model, tariff, B, cop) {
  let cost = 0;
  const exp = tariff.export_p ?? v.exp, cap = B * cfg.usable;
  cfg.months.forEach((q, m) => {
    [q[0], q[2], q[4]].forEach((t) => {                              // a cold, a middling and a mild day
      const e = cop === null ? { s: 0, w: 0 } : model.elec(t, cop);
      const load = peHeatLoad(v, cfg, tariff.prices, e.s, e.w, v.solar * cfg.sun[m]);
      cost += (peHeatCheapestDay(load, tariff.prices, exp, cap, v.kw, cfg.efficiency, cfg.sell) + (tariff.standing_p ?? cfg.standing ?? 0) / 100)
        * (PE_HEAT_LEN[m] / 3);
    });
  });
  return cost;
}

/** Your tariff's half-hour prices with the smart slots the slider says you keep. */
function peHeatOwnTariff(v, data) {
  const own = data.own, k = (v.smart || 0) / 100;
  return { ...own, mine: true, name: `Your tariff, ${v.smart ? `keeping ${v.smart}% of recent smart slots` : "without smart slots"}`,
    prices: (own.without_slots || own.prices).map((p, i) => p - k * (p - own.prices[i])) };
}

/** Every tariff with the heat pump, on today's battery and on `other` kWh, cheapest first. */
function peHeatTariffs(v, cfg, data, other) {
  const model = peHeatModel(v, cfg), list = [];
  if (data.own) list.push(peHeatOwnTariff(v, data));
  list.push(...(data.tariffs || []));
  const c = { ...cfg, shape: data.house_shape, standing: data.own ? data.own.standing_p : 0 };
  return list.map((t) => ({ name: t.name, mine: !!t.mine,
    notes: [t.notes, t.standing_p === null ? "standing charge not published: yours used" : ""].filter(Boolean).join("; "),
    keep: peHeatTariffYear(v, c, model, t, cfg.battery, v.cop),
    big: peHeatTariffYear(v, c, model, t, other, v.cop) }))
    .sort((a, b) => a.keep - b.keep);
}

/** Keeping gas, priced the same way as the tariffs: the house's electricity on your tariff, plus the gas. */
function peHeatKeepingGas(v, cfg, data, gas) {
  const own = data.own ? peHeatOwnTariff(v, data) : (data.tariffs || [])[0];
  if (!own) return null;
  const c = { ...cfg, shape: data.house_shape, standing: data.own ? data.own.standing_p : 0 };
  return peHeatTariffYear(v, c, peHeatModel(v, cfg), own, cfg.battery, null) + gas.months.reduce((a, b) => a + b, 0);
}

// --- smart slots, and where the electricity comes from ------------------------------------------

/** p/kWh that your recent smart slots took off the day rate, averaged over when the house uses power. */
function peHeatSlotDiscount(data) {
  const own = data && data.own;
  if (!own) return 0;
  const lowest = Math.min(...own.without_slots);
  const shape = data.house_shape || new Array(48).fill(1 / 48);
  let weight = 0, sum = 0;
  own.without_slots.forEach((p, i) => {
    if (p <= lowest + 0.5) return;                                   // the cheap hours themselves
    weight += shape[i];
    sum += shape[i] * Math.max(0, p - own.prices[i]);
  });
  return weight ? sum / weight : 0;
}

/** The sliders with the day rate brought down by the smart slots you expect to keep, and the share of day-time buying
 *  that then happens at the cheap rate. */
function peHeatWithSlots(v, data, percent = v.smart) {
  const saved = (peHeatSlotDiscount(data) * percent) / 100;
  const share = v.peak > v.cheap ? Math.min(1, saved / (v.peak - v.cheap)) : 0;
  return { ...v, peak: v.peak - saved, share };
}

/** kWh a month by where it came from, with a heat pump (`cop`) or without (null) and a battery of `B` kWh. */
function peHeatSupply(v, cfg, model, B, cop) {
  return cfg.months.map((q, m) => {
    const out = { cheap: 0, battery: 0, solar: 0, slot: 0, day: 0 };
    q.forEach((t) => {
      const n = PE_HEAT_LEN[m] / 5, sun = v.solar * cfg.sun[m];
      const e = cop === null ? { s: 0, w: 0 } : model.elec(t, cop);
      const need = v.house + e.s * (1 - v.shift / 100), net = Math.max(0, need - sun);
      const from = Math.min(net, B * cfg.usable, v.hours * v.kw * cfg.efficiency);
      out.cheap += (cfg.night + e.w + (e.s * v.shift) / 100) * n;
      out.battery += from * n;
      out.solar += Math.min(need, sun) * n;
      out.slot += (net - from) * (v.share || 0) * n;
      out.day += (net - from) * (1 - (v.share || 0)) * n;
    });
    return out;
  });
}

function peHeatUpfront(v, cfg, B) {
  return Math.max(0, v.hpCost - v.grant) - v.boiler - (v.aircon || 0) + (v.cooling || 0)     // air-con not bought, cooling added
    + (B > cfg.battery ? B * v.price + v.fit - v.old : 0);
}

/** Pounds a year of selling profit the heat pump takes, on today's battery. */
function peHeatSellingLost(v, cfg, model, cop) {
  const margin = Math.max(0, v.exp - v.cheap / (cfg.efficiency * cfg.efficiency)) / 100;
  let lost = 0;
  cfg.months.forEach((q, m) => q.forEach((t) => {
    const sun = v.solar * cfg.sun[m], most = Math.min(cfg.battery * cfg.usable, v.hours * v.kw * cfg.efficiency);
    const sold = (pump) => peHeatSold(v, cfg, cfg.battery, pump, Math.min(Math.max(0, v.house + pump - sun), most));
    lost += (sold(0) - sold(model.elec(t, cop).s * (1 - v.shift / 100))) * margin * (PE_HEAT_LEN[m] / 5);
  }));
  return lost;
}

/** Every battery size at three COPs: the chosen one and 0.7 either side. */
function peHeatRun(v, cfg) {
  const model = peHeatModel(v, cfg), gas = peHeatYear(v, cfg, model, cfg.battery, null), sizes = peHeatSizes(cfg.battery);
  const cops = [+(v.cop - 0.7).toFixed(1), v.cop, +(v.cop + 0.7).toFixed(1)];
  const runs = cops.map((c) => sizes.map((B) => {
    const y = peHeatYear(v, cfg, model, B, c), save = gas.cost - y.cost;
    return { B, cost: y.cost, months: y.months, hp: y.hp, save, gain: save * v.years - peHeatUpfront(v, cfg, B) };
  }));
  const bests = runs.map((r) => r.reduce((a, b) => (b.gain > a.gain ? b : a)));
  return { model, gas, sizes, cops, runs, bests };
}

// --- the card ---------------------------------------------------------------------------------

const PE_HEAT_SLIDERS = [["Heat pump"],
  ["cop", "Average COP over a year", 2.5, 4.8, 0.1], ["hpCost", "Installed price", 6000, 18000, 250, "£"],
  ["grant", "Government grant", 0, 9000, 250, "£"], ["boiler", "New boiler you'd avoid buying", 0, 4000, 250, "£"],
  ["shift", "Heating run in cheap hours", 20, 70, 5, "", "%"],
  ["Summer cooling"],
  ["aircon", "Separate air-con you'd otherwise buy", 0, 12000, 250, "£"],
  ["cooling", "Extra to make the heat pump cool", 0, 10000, 250, "£"],
  ["Your gas"],
  ["gas", "Gas used a year", 4000, 40000, 250, "", " kWh"], ["eff", "Boiler efficiency", 70, 95, 1, "", "%"],
  ["gasP", "Gas price", 3, 15, 0.01, "", "p"], ["gasS", "Gas standing charge", 0, 60, 1, "", "p/day"],
  ["Electricity"],
  ["cheap", "Cheap rate", 0, 20, 0.01, "", "p"], ["peak", "Day rate", 10, 50, 0.01, "", "p"],
  ["exp", "Export rate", 0, 30, 0.5, "", "p"], ["hours", "Cheap hours a night", 3, 10, 0.5, "", " h"],
  ["smart", "Smart slots you keep getting", 0, 100, 10, "", "%"],
  ["house", "House use outside cheap hours", 2, 40, 0.5, "", " kWh/day"],
  ["solar", "Solar, average over a year", 0, 40, 0.5, "", " kWh/day"],
  ["Battery"],
  ["view", "Battery shown in the supply graph", null, 60, 0.1, "", " kWh"],
  ["kw", "Charging power", 2, 12, 0.1, "", " kW"], ["price", "New battery, installed", 100, 700, 10, "£", "/kWh"],
  ["fit", "Fixed fitting cost", 0, 3000, 100, "£"], ["old", "Resale of your old battery", 0, 3000, 100, "£"],
  ["years", "Judge over", 5, 20, 1, "", " years"]];

const peHeatGbp = (x) => (x < 0 ? "−£" : "£") + Math.abs(Math.round(x)).toLocaleString("en-GB");

/** Where each slider starts: your figures where Home Assistant has them, stated assumptions otherwise. */
function peHeatDefaults(data, gas, year) {
  const d = data || {}, g = gas || {};
  const round = (x, step) => +(Math.round(x / step) * step).toFixed(2);
  return { cop: 3.5, hpCost: 12000, grant: 7500, boiler: 0, shift: 35, aircon: 0, cooling: 0,
    gas: year ? round(year.gas, 250) : 12000, eff: 85, gasP: g.price ?? 6.5, gasS: g.standing ?? 32,
    cheap: d.cheap_p ?? 7, peak: d.peak_p ?? 28, exp: d.export_p ?? 15, hours: d.cheap_hours ?? 6,
    house: round(d.house_day_kwh ?? 10, 0.5), solar: round(d.solar_year_kwh_day ?? 0, 0.5),
    kw: d.charge_kw ?? 3.6, smart: 0, view: d.battery_kwh ?? 10, price: 400, fit: 1000, old: 0, years: 10 };
}

class PowerEngineHeatpumpCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }

  getCardSize() { return 20; }

  set hass(hass) {
    this._hass = hass;
    const st = hass.states[PE_HEAT_SENSOR];
    const stamp = st ? `${st.state} ${st.last_updated}` : "";
    if (stamp === this._stamp) return;
    this._stamp = stamp;
    this._start(st);
  }

  async _start(st) {
    if (!st || !st.attributes || !st.attributes.battery_kwh) {
      this.shadowRoot.innerHTML = `<ha-card style="padding:16px">The heat pump simulator is waiting for PowerEngine's figures. They appear a minute or two after it starts (the Tariff simulator feature must be on).</ha-card>`;
      return;
    }
    this._data = st.attributes;
    this._gas = this._gas || (await this._readGas());
    this._months = peHeatMonths(this._data.temps);
    this._days = peHeatDays(this._gas.days, this._data.temps);
    this._year = peHeatGasYear(this._days, this._months);
    this._defaults = peHeatDefaults(this._data, this._gas, this._year);
    this._build();
  }

  /** Daily gas in kWh from Home Assistant's long-term statistics, and today's gas price and standing charge. */
  async _readGas() {
    const hass = this._hass, out = { days: {}, note: "" };
    const price = (given, match) => {
      const id = given || Object.keys(hass.states).find((e) => e.startsWith("sensor.") && e.includes("gas") && match.test(e));
      const s = id && hass.states[id], x = s ? Number(s.state) : NaN;
      if (!Number.isFinite(x)) return undefined;
      return +((/^(£|GBP)/.test((s.attributes || {}).unit_of_measurement || "") ? x * 100 : x).toFixed(2));
    };
    out.price = price(this._config.gas_price_entity, /(current_rate|gas_price|unit_rate)$/);
    out.standing = price(this._config.gas_standing_entity, /standing_charge$/);
    try {
      const listed = await hass.callWS({ type: "recorder/list_statistic_ids", statistic_type: "sum" });
      const unit = (s) => s.statistics_unit_of_measurement || s.display_unit_of_measurement || "";
      let found = listed.filter((s) => ["kWh", "m³", "Wh", "MWh"].includes(unit(s)));
      found = this._config.gas_statistic ? found.filter((s) => s.statistic_id === this._config.gas_statistic)
        : found.filter((s) => /(^|[^a-z])gas([^a-z]|$)/i.test(s.statistic_id.replace(/_/g, " ")));
      if (!found.length) return out;
      const start = new Date(Date.now() - 366 * 864e5).toISOString();
      const stats = await hass.callWS({ type: "recorder/statistics_during_period", start_time: start, period: "day",
        statistic_ids: found.map((s) => s.statistic_id), types: ["change"] });
      const series = found.map((s) => {
        const k = { "m³": PE_M3_KWH, Wh: 0.001, MWh: 1000 }[unit(s)] || 1, days = {};
        (stats[s.statistic_id] || []).forEach((r) => {
          const kwh = (r.change || 0) * k;                // a day is dated by its middle, whatever the clocks do
          if (kwh > 0 && kwh < 500) days[new Date(new Date(r.start).getTime() + 432e5).toISOString().slice(0, 10)] = kwh;
        });
        return { days, n: Object.keys(days).length, kwh: unit(s) !== "m³" };
      });
      series.sort((a, b) => b.n - a.n || b.kwh - a.kwh);
      out.days = series[0].days;
    } catch (err) {
      out.note = `Couldn't read gas use: ${(err && err.message) || err}`;
    }
    return out;
  }

  _saved() {
    try { return JSON.parse(localStorage.getItem(PE_HEAT_STORE)) || {}; } catch (e) { return {}; }
  }

  _build() {
    const saved = this._saved(), start = (k) => saved[k] ?? this._defaults[k];
    this.shadowRoot.innerHTML = `<style>
      :host{display:block;container-type:inline-size;--a:#86b6ef;--b:#2a78d6;--c:#0d366b;--gas:#eb6834}
      .wrap{display:grid;grid-template-columns:280px minmax(0,1fr);gap:12px;align-items:start}
      ha-card{padding:14px;min-width:0}section{display:grid;gap:12px;min-width:0}
      h3{font-size:1.05em;font-weight:600;margin:0 0 2px}h4{margin:14px 0 0;font-size:1em}h4:first-child{margin:0}
      p,.k{margin:2px 0;color:var(--secondary-text-color);font-size:.86em}
      label{display:block;margin:9px 0 0;font-size:.87em}label b{float:right;font-variant-numeric:tabular-nums}
      input[type=range]{width:100%;accent-color:var(--b)}
      button{font:inherit;margin-top:12px;padding:5px 12px;border-radius:8px;border:1px solid var(--divider-color);background:none;color:var(--primary-text-color);cursor:pointer}
      .tiles{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.v{font-size:1.6em;font-weight:600}
      .ok{color:var(--success-color,#2e7d32)}.bad{color:var(--error-color,#c8302f)}
      .two{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr));gap:12px}
      svg{width:100%;height:auto;display:block;touch-action:pan-y}svg text{fill:var(--secondary-text-color);font-size:11px}
      .key{display:flex;gap:12px;flex-wrap:wrap;font-size:.82em;color:var(--secondary-text-color);margin:4px 0}
      .key i{display:inline-block;width:14px;height:4px;border-radius:2px;margin-right:5px;vertical-align:middle}
      .tip{position:absolute;pointer-events:none;background:var(--card-background-color,#fff);border:1px solid var(--divider-color);border-radius:8px;padding:6px 9px;font-size:.82em;display:none;box-shadow:0 4px 14px #0003;white-space:pre;z-index:9}
      @container (max-width:820px){.wrap{grid-template-columns:minmax(0,1fr)}.controls{order:2}}
      .tiles{grid-template-columns:repeat(2,minmax(0,1fr))}.col{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;align-content:start}
      .col h3,.col>p{grid-column:1/-1;margin:0}.col.win h3{color:var(--b)}
      .row{display:grid;grid-template-columns:minmax(120px,240px) minmax(0,1fr);gap:8px;padding:7px 0;border-top:1px solid var(--divider-color);font-size:.86em}
      .row.mine{font-weight:600}.name small{display:block;color:var(--secondary-text-color);font-weight:400}
      .bar{display:flex;align-items:center;gap:6px;margin:2px 0}.bar i{display:block;height:9px;border-radius:2px;flex:none;max-width:calc(100% - 56px)}
      @container (max-width:820px){.tiles{grid-template-columns:minmax(0,1fr)}}
      @container (max-width:560px){.row{grid-template-columns:minmax(0,1fr);gap:2px}}
      </style><div style="position:relative"><div class="wrap">
      <ha-card class="controls">${PE_HEAT_SLIDERS.map((s) => (s.length === 1 ? `<h4>${s[0]}</h4>`
        : `<label>${s[1]}<b data-o="${s[0]}"></b><input type="range" data-k="${s[0]}" min="${s[2] === null ? this._defaults[s[0]] : Math.min(s[2], this._defaults[s[0]])}" max="${Math.max(s[3], this._defaults[s[0]])}" step="${s[4]}" value="${start(s[0])}"></label>`)).join("")}
        <label><input type="checkbox" class="sell"${saved.sell ?? true ? " checked" : ""}> Count selling battery energy</label>
        <button class="reset">Reset to your figures</button></ha-card>
      <section><div class="tiles"></div><p class="extra"></p><div class="two">
        <ha-card><h3>Bought at the day rate, by battery size</h3><p class="p7"></p><p>Up the side: kWh a year. Along the bottom: battery size.</p><div class="key k7"></div><div class="c7"></div></ha-card>
        <ha-card><h3 class="t8"></h3><p>Every kWh the house uses each month, by where it came from. Try other sizes with the battery slider.</p><div class="key k8"></div><div class="c8"></div></ha-card>
        <ha-card><h3>Yearly running cost by battery size</h3><p>Heat and house electricity, or gas and house electricity</p><div class="key k1"></div><div class="c1"></div></ha-card>
        <ha-card><h3 class="t2"></h3><p>Savings less what you'd pay up front. The dot is each line's best size.</p><div class="key k2"></div><div class="c2"></div></ha-card>
        <ha-card><h3>Heating cost month by month</h3><p>Gas against heat pump at the best battery size</p><div class="key k3"></div><div class="c3"></div></ha-card>
        <ha-card><h3>A very cold day (${PE_HEAT_COLD} °C)</h3><p class="p4"></p><div class="key k4"></div><div class="c4"></div></ha-card>
        <ha-card><h3>Your gas use against outside temperature</h3><p class="p5"></p><div class="c5"></div></ha-card>
        <ha-card><h3>What this assumes</h3><p class="notes"></p></ha-card>
      </div>
      <ha-card><h3>Other tariffs with a heat pump</h3><p>A year's electricity, standing charge included, at each tariff's prices over the last month. Cheapest with your battery first.</p><div class="key k6"></div><div class="tariffs"><p>Working…</p></div></ha-card></section></div><div class="tip"></div></div>`;
    const root = this.shadowRoot;
    root.querySelector(".controls").addEventListener("input", (ev) => {
      const keep = this._saved();                       // only what you move is remembered; the rest follows your data
      if (ev.target.dataset.k) keep[ev.target.dataset.k] = Number(ev.target.value); else keep.sell = ev.target.checked;
      try { localStorage.setItem(PE_HEAT_STORE, JSON.stringify(keep)); } catch (e) { /* private browsing */ }
      this._draw();
    });
    root.querySelector(".reset").addEventListener("click", () => {
      try { localStorage.removeItem(PE_HEAT_STORE); } catch (e) { /* private browsing */ }
      this._build();
    });
    this._draw();
  }

  _draw() {
    const root = this.shadowRoot, q = (s) => root.querySelector(s), data = this._data, v = {};
    PE_HEAT_SLIDERS.filter((s) => s.length > 1).forEach((s) => {
      v[s[0]] = Number(q(`[data-k="${s[0]}"]`).value);
      q(`[data-o="${s[0]}"]`).textContent = (s[5] || "") + v[s[0]].toLocaleString("en-GB") + (s[6] || "");
    });
    const cfg = { months: this._months, sun: data.solar_shape.map((x) => x / (data.solar_shape.reduce((a, b) => a + b, 0) / 12)),
      hotWater: this._year ? this._year.hotWater : 5, battery: data.battery_kwh, usable: data.usable,
      efficiency: data.efficiency, night: data.house_night_kwh || 0, sold: data.sold_kwh_day || 0, sell: q(".sell").checked };
    const priced = peHeatWithSlots(v, data);                          // the day rate the slots leave you paying
    const run = peHeatRun(priced, cfg), { model, gas, sizes, cops, runs, bests } = run, NOW = cfg.battery;
    const best = bests[1];
    const now = runs[1][0], big = runs[1].slice(1).reduce((a, b) => (b.gain > a.gain ? b : a));
    const other = big.B;
    const tile = (k, val, sub, cls) => `<ha-card><div class="k">${k}</div><div class="v ${cls || ""}">${val}</div><div class="k">${sub}</div></ha-card>`;
    const column = (title, x, note, wins) => {
      const cost = peHeatUpfront(v, cfg, x.B);
      return `<div class="col${wins ? " win" : ""}"><h3>${title}: ${x.B} kWh</h3><p>${note}${wins ? " · <b>further ahead</b>" : ""}</p>`
        + tile("Saving a year", peHeatGbp(x.save), "against gas, running costs", x.save > 0 ? "ok" : "bad")
        + tile(cost < 0 ? "Up-front saving" : "Up-front cost", peHeatGbp(Math.abs(cost)),
          `heat pump${x.B > NOW ? " and new battery" : ""}, after grant${v.aircon || v.cooling ? ", compared with buying air-con" : ""}`)
        + tile("Pays back in", cost <= 0 && x.save >= 0 ? "at once" : x.save > 0 ? `${(cost / x.save).toFixed(1)} years` : "never",
          v.aircon || v.cooling ? "extra cost over air-con against the yearly saving" : "up-front cost against the yearly saving")
        + tile(`After ${v.years} years`, `${peHeatGbp(Math.abs(x.gain))} ${x.gain >= 0 ? "ahead" : "behind"}`, "savings less up-front cost", x.gain >= 0 ? "ok" : "bad")
        + "</div>";
    };
    const extra = peHeatUpfront(v, cfg, other) - peHeatUpfront(v, cfg, NOW), more = big.save - now.save;
    q(".tiles").innerHTML = column("Keep your battery", now, "nothing new to buy for the battery", best.B === NOW)
      + column("Best new battery", big, `replacing your ${NOW} kWh set`, best.B !== NOW);
    q(".extra").textContent = `The bigger battery costs ${peHeatGbp(extra)} more and saves ${peHeatGbp(more)} a year more`
      + `${more > 0 && extra > 0 ? `, so on its own it pays back in ${extra / more > 50 ? "more than 50" : (extra / more).toFixed(1)} years` : more > 0 ? "" : ", so it never pays for itself"}. `
      + `Heat pump: about ${Math.ceil(((model.space(PE_HEAT_COLD) + model.hw) / 24) * 1.25)} kW, using ${Math.round(best.hp).toLocaleString("en-GB")} kWh of electricity a year.`
      + (v.sell ? ` Selling: you sell about ${cfg.sold} kWh a day from the battery now; on this setting the heat pump costs you about ${peHeatGbp(peHeatSellingLost(priced, cfg, model, v.cop))} a year of that profit, already taken off the savings.` : " Selling from the battery isn't counted.");
    clearTimeout(this._later);                                       // the tariffs take a moment: after the sliders rest
    this._later = setTimeout(() => this._tariffs(v, cfg, gas, other), 250);
    this._supply(v, cfg, run);
    this._charts(priced, cfg, run, best, other);
    const from = this._year ? `from ${this._days.length} days of your gas use` : "an assumed figure: set it from a bill";
    q(".notes").textContent = `Gas a year starts ${from}. Hot water ${cfg.hotWater.toFixed(1)} kWh of gas a day, kept in a cylinder. `
      + `Heat loss about ${((model.perDegree * v.eff) / 2400).toFixed(2)} kW per degree. Outside temperatures: the last year where you live. `
      + `House use, solar and prices from PowerEngine's records. Battery as configured, no ageing. Installed price, grant and battery price are `
      + `UK guide figures, not quotes. ${v.aircon || v.cooling ? "Cooling's own running cost is left out, taking it as much the same either way. An air-to-water heat pump on radiators gives little cooling: it needs fan coils. " : ""}${v.smart ? `Counting on ${v.smart}% of the smart slots you've had lately.` : "Not counting on any smart slots."} This is a simplified sum, not a half-hour replay. ${this._gas.note}`;
  }

  _supply(v, cfg, run) {
    const root = this.shadowRoot, q = (s) => root.querySelector(s), data = this._data;
    const { model, sizes } = run, NOW = cfg.battery, top = sizes[sizes.length - 1];
    const W = 440, H = 240, L = 60, R = 12, T = 10, B = 26, tip = q(".tip");
    const lines = [["No smart slots", "var(--gas)", peHeatWithSlots(v, data, 0), v.cop, ""],
      ["Smart slots as lately", "var(--b)", peHeatWithSlots(v, data, 100), v.cop, ""],
      ["No heat pump, no slots", "var(--secondary-text-color)", peHeatWithSlots(v, data, 0), null, 'stroke-dasharray="5 4"']]
      .filter((l, i) => data.own || i !== 1);
    const kwh = lines.map(([, , pv, cop]) => sizes.map((size) => peHeatSupply(pv, cfg, model, size, cop).reduce((a, m) => a + m.day, 0)));
    const nice = (hi) => {
      const rough = hi / 4 || 1, pow = 10 ** Math.floor(Math.log10(rough));
      const step = [1, 2, 2.5, 5, 10].find((m) => m * pow >= rough) * pow;
      const ticks = [0];
      while (ticks[ticks.length - 1] < hi) ticks.push(ticks[ticks.length - 1] + step);
      return ticks;
    };
    const axes = (ticks) => {
      const max = ticks[ticks.length - 1] || 1, Y = (y) => T + (H - T - B) * (1 - y / max);
      return { Y, grid: ticks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}" stroke="var(--divider-color)"/><text x="${L - 6}" y="${Y(t) + 4}" text-anchor="end">${t.toLocaleString("en-GB")}</text>`).join("") };
    };
    const hover = (el, fn) => {
      const s = el.querySelector("svg");
      s.onpointermove = (ev) => {
        const r = s.getBoundingClientRect(), host = tip.parentElement.getBoundingClientRect();
        const text = fn(((ev.clientX - r.left) * W) / r.width);
        if (!text) { tip.style.display = "none"; return; }
        tip.textContent = text;
        tip.style.display = "block";
        tip.style.left = `${Math.min(ev.clientX - host.left + 12, host.width - tip.offsetWidth - 4)}px`;
        tip.style.top = `${ev.clientY - host.top + 12}px`;
      };
      s.onpointerleave = () => { tip.style.display = "none"; };
    };
    const key = (sel, list) => { q(sel).innerHTML = list.map(([c, t]) => `<span><i style="background:${c}"></i>${t}</span>`).join(""); };
    const X = (b) => L + ((W - L - R) * (b - NOW)) / (top - NOW);

    const f = axes(nice(Math.max(1, ...kwh.flat())));
    const axis = [0, 1, 2, 3, 4].map((i) => Math.round((NOW + ((top - NOW) * i) / 4) * 10) / 10)
      .map((b, i) => `<text x="${X(b)}" y="${H - 8}" text-anchor="${i === 4 ? "end" : "middle"}">${Math.round(b)}${i === 4 ? " kWh" : ""}</text>`).join("");
    q(".c7").innerHTML = `<svg viewBox="0 0 ${W} ${H}">${f.grid}${axis}${lines.map(([, col, , , dash], n) =>
      `<path d="M${sizes.map((b, i) => `${X(b)},${f.Y(kwh[n][i])}`).join("L")}" fill="none" stroke="${col}" stroke-width="2" ${dash}/>`).join("")}
      <line x1="${X(Math.min(top, v.view))}" x2="${X(Math.min(top, v.view))}" y1="${T}" y2="${H - B}" stroke="var(--secondary-text-color)" stroke-dasharray="2 3"/></svg>`;
    key(".k7", lines.map(([name, col]) => [col, name]));
    const enough = sizes.find((b, i) => kwh[0][i] <= kwh[0][0] * 0.15);
    q(".p7").textContent = `A year, with a heat pump. Where a line flattens, a bigger battery stops helping.`
      + (kwh[0][0] > 50 && enough ? ` Without smart slots, about ${Math.round(enough)} kWh avoids most of it.` : "");
    hover(q(".c7"), (x) => {
      if (x < L - 8 || x > W) return null;
      const i = sizes.reduce((a, s, j) => (Math.abs(X(s) - x) < Math.abs(X(sizes[a]) - x) ? j : a), 0);
      return `${sizes[i]} kWh battery\n${lines.map((l, n) => `${l[0]}: ${Math.round(kwh[n][i]).toLocaleString("en-GB")} kWh`).join("\n")}`;
    });

    const months = peHeatSupply(peHeatWithSlots(v, data), cfg, model, v.view, v.cop);
    const kinds = [["cheap", "Used in cheap hours", "var(--a)"], ["battery", "From the battery", "var(--b)"], ["solar", "Solar", "#eda100"],
      ["slot", "In smart slots", "#1baf7a"], ["day", "Bought at day rate", "var(--gas)"]].filter(([k]) => k !== "slot" || v.smart);
    const g = axes(nice(Math.max(1, ...months.map((m) => kinds.reduce((a, [k]) => a + m[k], 0))))), w = (W - L - R) / 12;
    let bars = g.grid;
    months.forEach((m, i) => {
      let base = 0;
      kinds.forEach(([k, , col]) => {
        const h = g.Y(base) - g.Y(base + m[k]);
        if (h > 0.5) bars += `<rect x="${L + i * w + 3}" y="${g.Y(base + m[k])}" width="${w - 6}" height="${Math.max(0.5, h - 1)}" fill="${col}"/>`;
        base += m[k];
      });
      bars += `<text x="${L + i * w + w / 2}" y="${H - 8}" text-anchor="middle">${PE_HEAT_MONTHS[i][0]}</text>`;
    });
    q(".c8").innerHTML = `<svg viewBox="0 0 ${W} ${H}">${bars}</svg>`;
    const sum = (k) => months.reduce((a, m) => a + m[k], 0), all = kinds.reduce((a, [k]) => a + sum(k), 0);
    q(".t8").textContent = `Where your electricity comes from: ${v.view} kWh battery`;
    key(".k8", kinds.map(([k, name, col]) => [col, `${name} ${all ? Math.round((100 * sum(k)) / all) : 0}%`]));
    hover(q(".c8"), (x) => {
      const i = Math.floor((x - L) / w);
      return i >= 0 && i < 12 ? `${PE_HEAT_MONTHS[i]}\n${kinds.map(([k, name]) => `${name}: ${Math.round(months[i][k])} kWh`).join("\n")}` : null;
    });
  }

  _tariffs(v, cfg, gas, other) {
    const root = this.shadowRoot, box = root.querySelector(".tariffs");
    if (!box) return;
    const rows = peHeatTariffs(v, cfg, this._data, other);
    if (!rows.length) {
      box.innerHTML = "<p>No tariff prices yet. They arrive after the Tariff simulator's next overnight run.</p>";
      return;
    }
    const keeping = peHeatKeepingGas(v, cfg, this._data, gas);
    const top = Math.max(keeping, ...rows.map((r) => Math.max(r.keep, r.big)), 1);
    const bar = (x, col, label) => `<div class="bar"><i style="width:${Math.max(0, (100 * x) / top)}%;background:${col}"></i><span>${peHeatGbp(x)}${label}</span></div>`;
    const safe = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
    box.innerHTML = rows.map((r) => `<div class="row${r.mine ? " mine" : ""}"><div class="name">${safe(r.name)}${r.notes ? `<small>${safe(r.notes)}</small>` : ""}</div>
      <div>${bar(r.keep, "var(--b)", "")}${bar(r.big, "var(--c)", "")}</div></div>`).join("")
      + `<div class="row"><div class="name">Keeping gas, on your tariff</div><div>${bar(keeping, "var(--gas)", "")}</div></div>`;
    root.querySelector(".k6").innerHTML = [["var(--b)", `Heat pump, ${cfg.battery} kWh battery`], ["var(--c)", `Heat pump, ${other} kWh battery`], ["var(--gas)", "Gas boiler"]]
      .map(([c, t]) => `<span><i style="background:${c}"></i>${t}</span>`).join("");
  }

  _charts(v, cfg, run, best, other) {
    const { model, gas, sizes, cops, runs, bests } = run, root = this.shadowRoot, q = (s) => root.querySelector(s);
    const W = 440, H = 240, L = 60, R = 12, T = 10, B = 26, NOW = cfg.battery, top = sizes[sizes.length - 1];
    const cols = ["var(--a)", "var(--b)", "var(--c)"], names = ["Cautious", "Your choice", "Good"];
    const tip = q(".tip");
    const hover = (el, fn) => {
      const s = el.querySelector("svg");
      s.onpointermove = (ev) => {
        const r = s.getBoundingClientRect(), host = tip.parentElement.getBoundingClientRect();
        const text = fn(((ev.clientX - r.left) * W) / r.width, ((ev.clientY - r.top) * H) / r.height);
        if (!text) { tip.style.display = "none"; return; }
        tip.textContent = text;
        tip.style.display = "block";
        tip.style.left = `${Math.min(ev.clientX - host.left + 12, host.width - tip.offsetWidth - 4)}px`;
        tip.style.top = `${ev.clientY - host.top + 12}px`;
      };
      s.onpointerleave = () => { tip.style.display = "none"; };
    };
    const frame = (lo, hi, fmt) => {
      const rough = (hi - lo) / 4 || 1, pow = 10 ** Math.floor(Math.log10(rough));
      const step = [1, 2, 2.5, 5, 10].find((m) => m * pow >= rough) * pow;
      const ticks = [];
      for (let y = Math.floor(lo / step) * step; ; y += step) { ticks.push(y); if (y >= hi) break; }
      const a = ticks[0], b = ticks[ticks.length - 1] || 1;
      const Y = (y) => T + (H - T - B) * (1 - (y - a) / (b - a || 1));
      return { Y, grid: ticks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}" stroke="var(--divider-color)"/><text x="${L - 6}" y="${Y(t) + 4}" text-anchor="end">${fmt(t)}</text>`).join("") };
    };
    const svg = (el, body) => { el.innerHTML = `<svg viewBox="0 0 ${W} ${H}">${body}</svg>`; };
    const path = (pts, col, extra = "") => `<path d="M${pts.map((p) => p.join(",")).join("L")}" fill="none" stroke="${col}" stroke-width="2" ${extra}/>`;
    const key = (sel, list) => { q(sel).innerHTML = list.map(([c, t]) => `<span><i style="background:${c}"></i>${t}</span>`).join(""); };
    const legend = cops.map((c, i) => [cols[i], `${names[i]}: COP ${c}`]);
    const X = (b) => L + ((W - L - R) * (b - NOW)) / (top - NOW);
    const axis = [NOW, ...[1, 2, 3].map((i) => Math.round(NOW + ((top - NOW) * i) / 4)), top]
      .map((b, i) => `<text x="${X(b)}" y="${H - 8}" text-anchor="${i === 4 ? "end" : "middle"}">${b}${i === 4 ? " kWh" : ""}</text>`).join("");

    const lines = (sel, field, dots) => {
      const all = runs.flat().map((r) => r[field]).concat(dots ? [] : [gas.cost]);
      const f = frame(Math.min(0, ...all), Math.max(0, ...all), peHeatGbp);
      let body = f.grid + axis + runs.map((r, i) => path(r.map((p) => [X(p.B), f.Y(p[field])]), cols[i])).join("");
      body += dots ? bests.map((p, i) => `<circle cx="${X(p.B)}" cy="${f.Y(p.gain)}" r="5" fill="${cols[i]}" stroke="var(--card-background-color)" stroke-width="2"/>`).join("")
        : path([[L, f.Y(gas.cost)], [W - R, f.Y(gas.cost)]], "var(--gas)", 'stroke-dasharray="6 4"');
      body += `<line x1="${X(best.B)}" x2="${X(best.B)}" y1="${T}" y2="${H - B}" stroke="var(--secondary-text-color)" stroke-dasharray="2 3"/>`;
      svg(q(sel), body);
      hover(q(sel), (x) => {
        if (x < L - 8 || x > W) return null;
        const i = sizes.reduce((a, s, j) => (Math.abs(X(s) - x) < Math.abs(X(sizes[a]) - x) ? j : a), 0);
        return `${sizes[i]} kWh\n${cops.map((c, n) => `COP ${c}: ${peHeatGbp(runs[n][i][field])}`).join("\n")}${dots ? "" : `\nGas: ${peHeatGbp(gas.cost)}`}`;
      });
    };
    lines(".c1", "cost", false);
    key(".k1", legend.concat([["var(--gas)", "Keeping gas"]]));
    q(".t2").textContent = `Gain or loss after ${v.years} years`;
    lines(".c2", "gain", true);
    key(".k2", legend);

    {
      const gm = gas.months, hm = best.months, f = frame(Math.min(0, ...hm), Math.max(1, ...gm, ...hm), peHeatGbp), w = (W - L - R) / 12;
      let body = f.grid;
      PE_HEAT_MONTHS.forEach((m, i) => {
        const x = L + i * w;
        [[gm[i], "var(--gas)", 2], [hm[i], "var(--b)", w / 2 + 1]].forEach(([y, c, o]) => {
          body += `<rect x="${x + o}" y="${Math.min(f.Y(y), f.Y(0))}" width="${w / 2 - 3}" height="${Math.abs(f.Y(y) - f.Y(0))}" rx="2" fill="${c}"/>`;
        });
        body += `<text x="${x + w / 2}" y="${H - 8}" text-anchor="middle">${m[0]}</text>`;
      });
      svg(q(".c3"), body);
      hover(q(".c3"), (x) => {
        const i = Math.floor((x - L) / w);
        return i >= 0 && i < 12 ? `${PE_HEAT_MONTHS[i]}\nGas: ${peHeatGbp(gm[i])}\nHeat pump: ${peHeatGbp(hm[i])}` : null;
      });
      key(".k3", [["var(--gas)", "Gas, with standing charge"], ["var(--b)", "Heat pump electricity"]]);
    }

    {
      const e = model.elec(PE_HEAT_COLD, v.cop), rate = (v.house + e.s * (1 - v.shift / 100)) / (24 - v.hours);
      const day = (size) => {                       // hours counted from the start of the cheap period
        const full = Math.min(size * cfg.usable, v.hours * v.kw * cfg.efficiency), pts = [];
        let level = 0, empty = null;
        for (let h = 0; h <= 24; h += 0.5) {
          pts.push([h, level]);
          if (h < v.hours) level = Math.min(full, level + full / v.hours / 2);
          else {
            level -= rate / 2;
            if (level <= 0) { level = 0; if (empty === null) empty = h + 0.5 - v.hours; }
          }
        }
        return { pts, empty };
      };
      const a = day(NOW), b = day(other), f = frame(0, Math.max(1, ...b.pts.map((p) => p[1]), ...a.pts.map((p) => p[1])), (y) => `${y} kWh`);
      const X4 = (h) => L + ((W - L - R) * h) / 24;
      svg(q(".c4"), `<rect x="${L}" y="${T}" width="${X4(v.hours) - L}" height="${H - T - B}" fill="var(--b)" opacity=".12"/>${f.grid}`
        + [0, 6, 12, 18, 24].map((h) => `<text x="${X4(h)}" y="${H - 8}" text-anchor="${h === 24 ? "end" : "middle"}">${h}${h === 24 ? " h" : ""}</text>`).join("")
        + path(a.pts.map((p) => [X4(p[0]), f.Y(p[1])]), "var(--secondary-text-color)", 'stroke-dasharray="5 4"')
        + path(b.pts.map((p) => [X4(p[0]), f.Y(p[1])]), "var(--b)") + `<text x="${L + 6}" y="${T + 12}">cheap hours</text>`);
      hover(q(".c4"), (x) => {
        const i = Math.round(((x - L) / (W - L - R)) * 48);
        return i >= 0 && i <= 48 ? `${i / 2} h after cheap starts\n${other} kWh battery: ${b.pts[i][1].toFixed(1)} kWh\n${NOW} kWh battery: ${a.pts[i][1].toFixed(1)} kWh` : null;
      });
      const lasts = (x) => (x === null ? "lasts until the next cheap period" : `runs out ${x} hours after the cheap period ends`);
      q(".p4").textContent = `The pump uses ${Math.round(e.s + e.w)} kWh that day. A ${other} kWh battery ${lasts(b.empty)}; your ${NOW} kWh ${lasts(a.empty)}.`;
      key(".k4", [["var(--b)", `${other} kWh battery`], ["var(--secondary-text-color)", `${NOW} kWh today`]]);
    }

    {
      const days = this._days;
      if (!days.length) {
        q(".p5").textContent = "No daily gas readings found in Home Assistant's statistics. Set the yearly figure with its slider.";
        q(".c5").innerHTML = "";
        return;
      }
      q(".p5").textContent = `Each dot is one of ${days.length} days. The line is the house the sliders describe.`;
      const lo = Math.floor(Math.min(0, ...days.map((d) => d[0]))), hi = Math.ceil(Math.max(20, ...days.map((d) => d[0])));
      const X5 = (t) => L + ((W - L - R) * (t - lo)) / (hi - lo), f = frame(0, Math.max(...days.map((d) => d[1])), (y) => `${y} kWh`);
      const fit = [];
      for (let t = lo; t <= hi; t += 0.5) fit.push([X5(t), f.Y(model.space(t) / (v.eff / 100) + cfg.hotWater)]);
      svg(q(".c5"), f.grid + [lo, Math.round((lo + hi) / 2), hi].map((t) => `<text x="${X5(t)}" y="${H - 8}" text-anchor="${t === hi ? "end" : "middle"}">${t} °C</text>`).join("")
        + days.map((d) => `<circle cx="${X5(d[0])}" cy="${f.Y(d[1])}" r="3" fill="var(--gas)" opacity=".75"/>`).join("") + path(fit, "var(--b)"));
      hover(q(".c5"), (x, y) => {
        const near = (d) => Math.hypot(X5(d[0]) - x, f.Y(d[1]) - y);
        const d = days.reduce((a, p) => (near(p) < near(a) ? p : a));
        return near(d) < 12 ? `${d[2]}\n${d[0].toFixed(1)} °C, ${Math.round(d[1])} kWh of gas` : null;
      });
    }
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-heatpump-card")) {
  customElements.define("powerengine-heatpump-card", PowerEngineHeatpumpCard);
}
if (typeof module !== "undefined") {
  module.exports = { ...module.exports, peHeatSold, peHeatSellingLost, peHeatSlotDiscount, peHeatWithSlots, peHeatSupply, peHeatModel, peHeatKeepingGas, peHeatCheapestDay, peHeatTariffs, peHeatMonths, peHeatDays, peHeatGasYear, peHeatRun, peHeatDefaults, peHeatUpfront };
}
