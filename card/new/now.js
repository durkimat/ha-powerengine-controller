/* custom:powerengine-now-card: the new dashboard's Now page. What PowerEngine is doing, the picture of the house with
 * the energy moving (picture.js), and the price of electricity. It only reads states; tapping a label opens that sensor.
 *   solar: false   no solar panels          car: false   no car charger
 * Picture and wildlife can each be switched off, per browser. */

const PE_NOW_IDS = {
  solar: "sensor.pe_state_solar_power", home: "sensor.pe_state_house_power", grid: "sensor.pe_state_grid_power",
  batt: "sensor.pe_state_battery_power", car: "sensor.pe_state_ev_power", soc: "sensor.pe_state_battery_soc",
  status: "sensor.pe_state_status", activity: "sensor.pe_state_activity", importRate: "sensor.pe_state_import_rate",
  exportRate: "sensor.pe_state_export_rate",
};
const PE_THREE_URL = "/powerengine_card/three.min.js?v=160";
const PE_PICTURE_KEY = "powerengine-now-picture";
const PE_VISITORS_KEY = "powerengine-now-visitors";

/** A state's number, or null when it is missing, unavailable or not a number. Pure. */
function peNum(states, id) {
  const s = states && states[id];
  if (!s || s.state === null || s.state === "") return null;
  const v = Number(s.state);
  return Number.isFinite(v) ? v : null;
}

/** The live figures in kW and %, signs as PowerEngine publishes them (grid + buying, battery + supplying). Pure. */
function peNowReadings(states, cfg) {
  const o = cfg || {};
  const kw = (id) => { const w = peNum(states, id); return w === null ? null : w / 1000; };
  return {
    solar: o.solar === false ? null : kw(PE_NOW_IDS.solar), home: kw(PE_NOW_IDS.home), grid: kw(PE_NOW_IDS.grid),
    batt: kw(PE_NOW_IDS.batt), car: o.car === false ? null : kw(PE_NOW_IDS.car), soc: peNum(states, PE_NOW_IDS.soc),
  };
}

/** {word, reason, problem, tone, doing} for the line above the picture. Pure. */
function peNowStatus(states) {
  const s = states && states[PE_NOW_IDS.status];
  const word = !s || s.state === "unknown" || s.state === "unavailable" ? "Not running" : s.state;
  const reason = (s && s.attributes && s.attributes.reason) || "";
  const tone = word === "Active" ? "good" : word === "Passive" || word === "Paused" ? "warn" : word === "Not set up yet" ? "plain" : "bad";
  const a = states && states[PE_NOW_IDS.activity];
  const entries = (a && a.attributes && a.attributes.entries) || [];
  let last = null;
  for (const e of entries) if (!last || String(e.time) > String(last.time)) last = e;
  // what it last decided: not shown as fact when it has stopped, and only as what it would do when it is not in control
  let doing = last && tone !== "bad" ? String(last.text) : "";
  if (doing && tone === "warn") doing = `Would be: ${doing}`;
  // free power is said up here too: it is easy to miss under the picture
  const imp = (states && states[PE_NOW_IDS.importRate] && states[PE_NOW_IDS.importRate].attributes) || {};
  const free = imp.free && tone !== "bad" ? `Free power${imp.until ? ` until ${imp.until}` : ""}` : "";
  return { word, free, reason: word === "Active" ? "" : reason, problem: tone === "bad", tone, doing };
}

/** "Import 7p until 07:00 (then 30p) · Export 15p", or the free-power line during a session; "" when no price is
 * known. Pure. */
function pePriceLine(states) {
  const imp = states && states[PE_NOW_IDS.importRate], exp = states && states[PE_NOW_IDS.exportRate];
  const a = (imp && imp.attributes) || {}, e = (exp && exp.attributes) || {};
  const p = (v) => `${Math.round(v * 100) / 100}p`;
  const parts = [];
  if (a.free) {
    parts.push(`Free power now${a.until ? ` until ${a.until}` : ""}: importing costs nothing`);
  } else if (typeof a.pence === "number") {
    let t = `Import ${p(a.pence)}`;
    if (a.until) t += ` until ${a.until}${typeof a.next_rate_pence === "number" ? ` (then ${p(a.next_rate_pence)})` : ""}`;
    parts.push(t);
  }
  if (typeof e.pence === "number") parts.push(`Export ${p(e.pence)}`);
  return parts.join(" · ");
}

/** The sun at a moment and place: height and bearing in degrees, and the direction as [east, north, up]. Pure. */
function peSunPosition(date, lat, lon) {
  const r = Math.PI / 180, days = date.getTime() / 86400000 - 10957.5;            // days since 2000-01-01 12:00 UTC
  const L = (280.46 + 0.9856474 * days) * r, g = (357.528 + 0.9856003 * days) * r;
  const lam = L + (1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * r, eps = 23.439 * r;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)), dec = Math.asin(Math.sin(eps) * Math.sin(lam));
  const h = (280.46061837 + 360.98564736629 * days + lon) * r - ra, phi = lat * r;
  const el = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(h));
  const az = Math.atan2(-Math.sin(h) * Math.cos(dec), Math.sin(dec) * Math.cos(phi) - Math.cos(dec) * Math.sin(phi) * Math.cos(h));
  return { el: el / r, az: (az / r + 360) % 360, v: [Math.cos(el) * Math.sin(az), Math.cos(el) * Math.cos(az), Math.sin(el)] };
}

/** The way the panels face, degrees from north, from a solar forecast sensor that says (azimuth and tilt attributes,
 * 0 = north, -90 = east); south when nothing does. Pure. */
function pePanelAzimuth(states) {
  for (const id of Object.keys(states || {})) {
    if (!id.startsWith("sensor.")) continue;
    const a = states[id].attributes || {};
    if (typeof a.azimuth === "number" && typeof a.tilt === "number" && Math.abs(a.azimuth) <= 180) return (360 - a.azimuth) % 360;
  }
  return 180;
}

/** "Clear", "Cloudy" or "Rain", from the first weather entity. Pure. */
function peWeather(states) {
  const id = Object.keys(states || {}).filter((k) => k.startsWith("weather.")).sort()[0];
  const s = id ? states[id].state : "";
  if (/rain|pouring|hail|snow/.test(s)) return "Rain";
  return /cloud|fog|overcast/.test(s) ? "Cloudy" : "Clear";
}

let peThreePromise = null;
/** three.js, served by the integration and fetched only when a picture is first wanted. */
function peLoadThree() {
  if (peThreePromise) return peThreePromise;
  peThreePromise = new Promise((resolve, reject) => {
    const before = window.THREE, script = document.createElement("script");
    script.src = PE_THREE_URL;
    script.onload = () => { const three = window.THREE; window.THREE = before; if (three) resolve(three); else reject(new Error("no THREE")); };
    script.onerror = () => { peThreePromise = null; script.remove(); reject(new Error("three.js did not load")); };
    document.head.appendChild(script);
  });
  return peThreePromise;
}

const peStored = (key) => { try { return window.localStorage.getItem(key) !== "off"; } catch (e) { return true; } };
const peStore = (key, on) => { try { window.localStorage.setItem(key, on ? "on" : "off"); } catch (e) { /* private mode */ } };

let pePicture = null;                                             // one WebGL picture for the life of the page
const pePictureEnv = {
  world: { t: 12, weather: "Clear", yaw: 0, problem: false, facing: "home" }, facing: 180, hasSolar: true, hasCar: true,
  visitors: true, readings: { solar: null, home: null, grid: null, batt: null, car: null, soc: null }, lat: 52, lon: -1.5,
  onTap: () => {},
  read() { return this.readings; },
  sunAt(t) { const d = new Date(); d.setHours(0, 0, 0, 0); return peSunPosition(new Date(d.getTime() + t * 3600000), this.lat, this.lon); },
};

const PE_NOW_CSS = `
  :host { display: block; }
  ha-card { overflow: hidden; }
  .head { padding: 12px 16px 10px; }
  .state { display: flex; align-items: center; gap: 8px; font-size: 18px; font-weight: 600; }
  .state i { width: 10px; height: 10px; border-radius: 50%; background: var(--secondary-text-color); }
  .state.good i { background: var(--success-color, #43a047); }
  .state.warn i { background: var(--warning-color, #ffa600); }
  .state.bad i { background: var(--error-color, #db4437); }
  .sub { margin-top: 2px; font-size: 13px; color: var(--secondary-text-color); }
  .sub:empty { display: none; }
  /* as large as the screen's height lets the whole picture be */
  .stage { max-width: max(360px, calc((100vh - 230px) * 0.82)); margin: 0 auto; }
  .stage:empty { display: none; }
  .flat { display: grid; grid-template-columns: repeat(auto-fit, minmax(90px, 1fr)); gap: 8px; padding: 4px 16px 8px; }
  .flat button { border: 0; border-radius: 12px; padding: 10px; background: var(--secondary-background-color); color: var(--primary-text-color);
    font: inherit; font-size: 17px; font-weight: 600; cursor: pointer; }
  .flat small { display: block; font-size: 11px; font-weight: 400; color: var(--secondary-text-color); }
  .price { padding: 10px 16px 0; font-size: 14px; }
  .price:empty { display: none; }
  .opts { display: flex; justify-content: flex-end; gap: 4px; padding: 4px 8px 6px; }
  .opts button { border: 0; background: none; padding: 8px; min-height: 44px; color: var(--secondary-text-color); font: inherit; font-size: 12px; cursor: pointer; }
`;

const PE_LABEL_IDS = { solar: PE_NOW_IDS.solar, home: PE_NOW_IDS.home, grid: PE_NOW_IDS.grid, car: PE_NOW_IDS.car, battery: PE_NOW_IDS.soc };

class PowerEngineNowCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `<style>${PE_NOW_CSS}</style><ha-card>
      <div class="head"><div class="state"><i></i><span></span></div><div class="sub doing"></div><div class="sub why"></div></div>
      <div class="stage"></div><div class="flat" hidden></div><div class="price"></div>
      <div class="opts"><button class="more">Surprise me</button><button class="pic"></button><button class="wild"></button></div></ha-card>`;
    this.shadowRoot.querySelector(".pic").addEventListener("click", () => { peStore(PE_PICTURE_KEY, !peStored(PE_PICTURE_KEY)); this._show(); });
    this.shadowRoot.querySelector(".wild").addEventListener("click", () => { peStore(PE_VISITORS_KEY, !peStored(PE_VISITORS_KEY)); this._show(); });
    this.shadowRoot.querySelector(".more").addEventListener("click", () => { if (pePicture) pePicture.surprise(); });
    this._key = "";
  }

  getCardSize() { return 8; }

  set hass(hass) {
    this._hass = hass;
    this._update();
  }

  connectedCallback() {
    this._onScreen = true;
    this._visible = () => this._animate();
    document.addEventListener("visibilitychange", this._visible);
    if (typeof IntersectionObserver !== "undefined") {
      this._io = new IntersectionObserver((e) => { this._onScreen = e[e.length - 1].isIntersecting; this._animate(); });
      this._io.observe(this);
    }
    this._clock = setInterval(() => this._update(), 60000);
    this._show();
  }

  disconnectedCallback() {
    document.removeEventListener("visibilitychange", this._visible);
    if (this._io) this._io.disconnect();
    clearInterval(this._clock);
    this._stop();
  }

  _more(entityId) {
    this.dispatchEvent(new CustomEvent("hass-more-info", { bubbles: true, composed: true, detail: { entityId } }));
  }

  /** Put the picture, or the plain figures, on the card as this browser has chosen. */
  _show() {
    if (!this.shadowRoot || !this._config) return;
    const on = peStored(PE_PICTURE_KEY) && !this._failed, root = this.shadowRoot;
    root.querySelector(".pic").textContent = on ? "Hide picture" : "Show picture";
    root.querySelector(".wild").textContent = peStored(PE_VISITORS_KEY) ? "Wildlife: on" : "Wildlife: off";
    root.querySelector(".wild").hidden = !on;
    root.querySelector(".more").hidden = !on || !peStored(PE_VISITORS_KEY) || this._still();
    root.querySelector(".flat").hidden = on;
    this._key = "";
    if (!on) {
      this._stop();
      root.querySelector(".stage").textContent = "";
      this._update();
      return;
    }
    peLoadThree().then((three) => {
      if (!this.isConnected || !peStored(PE_PICTURE_KEY)) return;
      this._apply();
      if (!pePicture) pePicture = peMakePicture(three, pePictureEnv);
      root.querySelector(".stage").appendChild(pePicture.el);
      this._update();
      this._animate();
    }).catch((err) => {
      console.warn("PowerEngine: the picture cannot be drawn", err);
      this._failed = true;
      this._show();
    });
  }

  /** Copy what Home Assistant says into the picture's description of the house. */
  _apply() {
    const states = this._hass ? this._hass.states : {}, env = pePictureEnv, now = new Date();
    const conf = (this._hass && this._hass.config) || {};
    if (typeof conf.latitude === "number") { env.lat = conf.latitude; env.lon = conf.longitude; }
    env.facing = pePanelAzimuth(states);
    env.hasSolar = this._config.solar !== false;
    env.hasCar = this._config.car !== false;
    env.visitors = peStored(PE_VISITORS_KEY) && !this._still();
    env.readings = peNowReadings(states, this._config);
    env.onTap = (name) => this._more(PE_LABEL_IDS[name]);
    env.world.t = now.getHours() + now.getMinutes() / 60;
    env.world.weather = peWeather(states);
    env.world.problem = peNowStatus(states).problem;
  }

  _still() {
    return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  _update() {
    if (!this._hass || !this.shadowRoot || !this._config) return;
    const states = this._hass.states, root = this.shadowRoot, status = peNowStatus(states);
    root.querySelector(".state").className = `state ${status.tone}`;
    root.querySelector(".state span").textContent = status.free ? `${status.word} · ${status.free}` : status.word;
    root.querySelector(".doing").textContent = status.doing;
    root.querySelector(".why").textContent = status.reason;
    root.querySelector(".price").textContent = pePriceLine(states);
    const r = peNowReadings(states, this._config);
    const drawn = pePicture && pePicture.el.parentNode === root.querySelector(".stage");
    if (drawn) {
      this._apply();
      const key = JSON.stringify([r, pePictureEnv.world, pePictureEnv.facing, pePictureEnv.hasCar, pePictureEnv.hasSolar]);
      if (key !== this._key) { this._key = key; pePicture.update(); pePicture.render(); }
    } else if (!root.querySelector(".flat").hidden) {
      this._flat(r);
    }
  }

  _flat(r) {
    const box = this.shadowRoot.querySelector(".flat");
    box.textContent = "";
    const kw = (v) => (v === null ? "?" : Math.abs(v) < 0.08 ? `${Math.round(Math.abs(v) * 1000)} W` : `${Math.abs(v).toFixed(1)} kW`);
    const tiles = [
      this._config.solar === false ? null : ["solar", "Solar", kw(r.solar)],
      ["home", "Home", kw(r.home)],
      ["grid", r.grid === null ? "Grid" : r.grid < -0.08 ? "Selling" : "Buying", kw(r.grid)],
      this._config.car === false ? null : ["car", "Car", kw(r.car)],
      ["battery", r.batt === null || Math.abs(r.batt) < 0.08 ? "Battery" : r.batt < 0 ? `Charging ${kw(r.batt)}` : `Supplying ${kw(r.batt)}`,
        r.soc === null ? "?" : `${Math.round(r.soc)}%`],
    ].filter(Boolean);
    for (const [name, label, value] of tiles) {
      const b = document.createElement("button");
      b.textContent = value;
      const s = document.createElement("small");
      s.textContent = label;
      b.appendChild(s);
      b.addEventListener("click", () => this._more(PE_LABEL_IDS[name]));
      box.appendChild(b);
    }
  }

  /** Run the animation only while the picture can be seen, at about 30 frames a second. */
  _animate() {
    const wanted = pePicture && this.isConnected && this._onScreen && !document.hidden && !this._still()
      && this.shadowRoot && pePicture.el.parentNode === this.shadowRoot.querySelector(".stage");
    if (!wanted) { this._stop(); return; }
    if (this._raf) return;
    let last = performance.now();
    const step = (now) => {
      this._raf = requestAnimationFrame(step);
      if (now - last < 30) return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      pePicture.frame(dt);
    };
    this._raf = requestAnimationFrame(step);
  }

  _stop() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-now-card")) {
  customElements.define("powerengine-now-card", PowerEngineNowCard);
}
if (typeof module !== "undefined") {
  module.exports = { ...module.exports, peNum, peNowReadings, peNowStatus, pePriceLine, peSunPosition, pePanelAzimuth, peWeather, PE_NOW_IDS };
}
