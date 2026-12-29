/*
 * PowerEngine config card for Home Assistant.
 *
 * Edits PowerEngine's input mappings, features, settings and operation
 * mode. (Equipment, meaning the parts, solar plants and other devices, is changed in the Your system card.) Reads the input catalogue from the app (sensor.pe_map_catalogue), so
 * descriptions, units and sign conventions live in one place. Saves by firing
 * an HA event; the app validates, writes config.yaml (with a backup) and
 * reports the result.
 */
const CARD_VERSION = "0.9.288";
const VERSION_SENSOR = "sensor.pe_diag_version";
const MODE_SENSOR = "sensor.pe_state_operation_mode";
const CATALOGUE_SENSOR = "sensor.pe_map_catalogue";
const SETTINGS_SENSOR = "sensor.pe_map_settings";
const MAPPING_SENSOR = "sensor.pe_map_config";

/**
 * A catalogue sensor's attributes. The app puts a catalogue too big for one sensor on numbered ones (sensor.pe_map_catalogue,
 * _2, _3, ...; `parts` says how many) and this joins their lists back together. Null while a part is missing, so nothing
 * is built from half a catalogue.
 */
function catalogueAttrs(states, id) {
  const first = states[id];
  if (!first) return null;
  const out = Object.assign({}, first.attributes || {});
  const n = Number(out.parts) || 1;
  delete out.parts;
  for (let i = 2; i <= n; i++) {
    const more = states[`${id}_${i}`];
    if (!more || more.state === "unavailable") return null;
    for (const [k, v] of Object.entries(more.attributes || {})) if (Array.isArray(v)) out[k] = (out[k] || []).concat(v);
  }
  return out;
}
const SAVE_EVENT = "pe_config_save";
const NOT_SET_UP = "Not set up yet";      // what the app's Mode and Health say before there is a config
const RESULT_EVENT = "pe_config_result";
const ALEXA_TEST_EVENT = "pe_alexa_test", ALEXA_TEST_RESULT = "pe_alexa_test_result";
const ALEXA_TEST_WAIT_MS = 20000;
// How long a save waits for PowerEngine's answer. A late answer still replaces the message (the subscription stays open).
const SAVE_WAIT_MS = 45000;
const SAVE_NO_REPLY = "No reply from PowerEngine yet. It may be busy, and the change may still go through: refresh this page in a minute to check. If it hasn't, look at PowerEngine's log (Settings, System, Logs).";

// What this user's supplier and devices are called comes from the app (sensor.pe_diag_version, attribute "names").
// Texts here never hard-code one: they carry <<term>> placeholders, filled by fillNames.
const NAME_FALLBACK = {
  supplier: "your supplier", tariff: "tariff", dispatch: "smart-charge slot", dispatch_short: "smart slot",
  smart_charge: "smart charge", ev_charger: "car charger", forecast: "forecast", inverter: "inverter",
  event: "grid-services",
};
let currentNames = null;

/** Replaces <<term>> with the name from `names`, or a neutral word if the app doesn't say (or isn't reachable). */
function fillNames(text, names) {
  const n = names || {};
  return String(text).replace(/<<([a-z_]+)>>/g, (m, term) => n[term] || NAME_FALLBACK[term] || m);
}
function setNames(hass) {
  const a = (((hass || {}).states || {})[VERSION_SENSOR] || {}).attributes;
  currentNames = a && a.names && typeof a.names === "object" ? a.names : null;
}
function T(text) { return fillNames(text, currentNames); }

const FEATURES = [
  ["auto_cheap_threshold", "Automatic cheap threshold", "Work out what counts as cheap from the prices ahead (the bottom fifth of the range, and only if storing it pays), capped by the Cheap import threshold setting."],
  ["fill_when_cheap", "Top up when cheap", "Charge to the grid-charge target in every cheap slot, not just what the forecast needs. A buffer in case the forecast is wrong."],
  ["smart_charge_optimisation", "Smart-charge optimisation", "Ask <<supplier>> for extra smart-charge slots by changing the car's ready-by time when it's worth it, with back-off and within the limits below. Replaces the fixed daily triggers. Sends nothing in Passive mode."],
  ["slots_whole_house", "Smart slots cover the whole house", "Tick if your supplier charges the whole house the slot rate during a smart-charge slot, even when the car isn't charging (<<supplier>> does). Off: PowerEngine plans slots at your normal rate for the house and battery, and doesn't ask for extra slots, since they'd only help the car."],
  ["smart_skip_full_car", "Don't ask when the car is full", "Skip requests while the charger says the charge is complete, or the car drew nothing in the last smart slot. Leave off if your supplier gives slots even when the car is full: the Config page's success rate shows whether requests for a full car work."],
  ["learn_car_min", "Learn: shortest real charge", "Move the Shortest real charge setting towards what the car's confirmed smart-charge slots show: half of a typical short real charge, a little at a time, and never below half or above double the setting. Until there are enough confirmed slots it uses the setting as it is."],
  ["arbitrage", "Energy arbitrage", "Sell stored energy just before a cheap refill when it pays after losses and wear, keeping enough for the house. In Passive mode this only plans and simulates it, so you can see what it would earn.",
    "Check your export tariff terms first: some only pay for exported solar, not energy bought from the grid."],
  ["deep_overnight", "Deeper selling overnight", "Inside the fixed overnight window, where the cheap refill is guaranteed, arbitrage may sell below the band's bottom (down to the reserve plus 10%): one deeper sale and one refill instead of many shallow cycles, for the same money. Off: the band's bottom holds overnight too."],
  ["use_check_meter", "Use the check meter", "When a check meter is set and reporting, use it for grid power instead of the inverter's meter, and correct the inverter's house load by the difference (also in the learned usage history). If it stops reporting for 3 minutes, the inverter's meter is used again. Off: the check meter is only compared."],
  ["grid_events", "Take part in grid events", "Force-discharge during grid events (run by <<event>>) and hold charge beforehand, so the battery is full when one starts."],
  ["grid_event_plus_export", "Grid events also earn the export rate", "Your supplier pays its normal export rate on grid-event exports as well as the event payment (<<event>>: £1/kWh; <<supplier>>: £1 + 15p). Planning and the event figures count both. Off: the event payment only."],
  ["grid_event_stop_car", "Stop the car charger during grid events", "While a grid event (<<event>>) runs, set the car charger (<<ev_charger>>) to Stopped, so the battery's export isn't charged into the car, and put its mode back when the event ends. Without this, a smart-charge slot or a manual charge can take the whole event's energy and the event earns almost nothing. Needs the Charger mode entity (a select) mapped. Applies in Active mode only."],
  ["grid_event_heating_setback", "Turn the heating down before grid events", "Turn your heating's set-back switch on shortly before a grid event (<<event>>) starts and off when it ends, so the boiler's pump isn't drawing power while the battery is exporting. Choose the switch below (for example input_boolean.heating_off) and how long before the event to start: the pump's overrun. A switch that is already on is left alone, and one you turn off during the set-back stays off. Applies in Active mode only."],
  ["free_power_days", "Free-power sessions", "Make full use of <<supplier>> free-electricity sessions."],
  ["optimised_plan", "Optimised planning", "The optimiser chooses each half-hour's action for the lowest cost (arbitrage band and safety rules included), with plain-English reasons. Off: the simpler rule-based planner."],
  ["learn_taper", "Learn: charge and discharge slow-down", "Plan with how much charging slows from 90% and 95%, and how much discharging slows below 40%, 30% and 20%, as seen: the overnight charge starts early enough to finish, and deep sales are planned at the speed they really run. Health tab, Learned from use, shows each learned figure and how many half-hours it's based on."],
  ["learn_conversion", "Learn: inverter conversion losses", "Measure how much grid energy reaches the battery when charging, and how much of the battery's output reaches the house and grid when selling (no solar, full rate). Plans then use the real grid-to-grid round trip, so arbitrage is only planned where it pays after all losses. Works for any inverter and battery, and re-learns if either changes."],
  ["learn_reserve", "Learn: where discharging stops", "Plan with the charge level where the battery has been seen to stop supplying the house. It only ever raises the reserve (engine 1) or the hard floor (engine 2), never lowers it."],
  ["learn_export", "Learn: export ceiling", "If selling is seen to top out below the battery's own rate (a grid limit), plan with that ceiling."],
  ["learn_car", "Learn: car charge rate", "Plan the car's share of smart-charge slots with its real charging kW instead of Car charger power."],
  ["cold_caution", "Cold battery caution", "Plan a slower charge when the battery is likely to be cold, estimated from the outside temperature (Open-Meteo forecast for your home's location) with a lag, so a cold spell is expected to chill it gradually and it stays cautious until the weather has been milder for a while. Settings under Cold battery."],
  ["cold_learning", "Learn cold behaviour", "Adjust the cold threshold and rate from what's seen: charging slowed at 5°C raises the threshold; charging normally at 3°C lowers it to 3°C."],
  ["damp_restart", "Restart hold-off", "After PowerEngine starts, or control resumes or goes live, write nothing for a few minutes (Restart hold-off setting) while the plan and its inputs settle. The inverter keeps running the windows already set. Safety changes (grid events, free power, the car charging, the reserve) never wait."],
  ["damp_bursts", "Burst damping", "The first change to a window slot, current or the mode goes straight through; another change to the same thing within the Burst window waits until the plan has been steady for the Burst settle time, so several quick changes become one write. Off by default while its effect is evaluated. Safety changes never wait."],
  ["engine_compare", "Compare the two engines each night", "Each night, replay yesterday with engine v1 and engine v2 (using the forecasts as they were) and show on the Costs page what each would have saved. It runs in the background on your PowerEngine and changes nothing."],
  ["standing_charge_window", "Keep the overnight charge in the inverter as a fail-safe", "Leave one charge window over your overnight hours in the inverter's own settings (written once, checked every ten minutes). If Home Assistant, the connection to the inverter or PowerEngine stops, the inverter still refills the battery overnight instead of running on the dear rate all next day. While PowerEngine is running it lets the window do a full-power charge, takes over and tells you if nothing is charging after 3 minutes, and holds the battery when it does not want it charged. Needs remote control, and the inverter's charge window mapped under Inverter control."],
  ["optimisation_tests", "Optimisation tests each night", "After the nightly comparison, replay yesterday a few more times with changes to PowerEngine that are being tried, and keep a running tally at the top of the Simulator page. It runs in the background, takes about half an hour more, and changes nothing. Needs the nightly comparison on."],
  ["new_dashboard", "New dashboard (preview)", "Add a second entry, Power Engine new, to the side panel: the redesigned dashboard while it is being built. The present dashboard stays as it is. Appears, or goes, within a minute of saving."],
  ["tariff_simulator", "Tariff simulator", "Each night at 01:30, compare your recorded days on current Octopus and EDF tariffs (fetched from their public tariff lists) and notify you if one would save noticeably. Reads only; changes nothing."],
];
const NOTIFY_EVENTS = [
  ["health", "Health problems", "When the Health tab finds a problem (checked after start-up and each night).", true],
  ["inputs", "Inputs not working", "When a required input has been unavailable or stale for 15 minutes.", true],
  ["grid_event", "Grid events", "When a grid event (<<event>>) is scheduled, with its time.", true],
  ["free_power", "Free-power sessions", "When a free-electricity session is announced.", true],
  ["daily", "Daily summary", "Each morning at 08:00: yesterday's cost and savings.", false],
  ["alexa", "Alexa announcements", "Spoken reminders before a grid event, saying whether the battery looks ready. Choose the speakers and the allowed hours below.", false],
  ["simulator", "Tariff opportunities", "When the overnight Simulator finds a tariff that would have cost noticeably less (at least £5 and 5% a month), or new tariffs appear.", true],
];
// Alexa announcements (the app's ALEXA_DEFAULT): speakers, hours before the event (0 = as it starts) and the allowed times
const ALEXA_DEFAULT = { services: ["notify.alexa_media_everywhere"], hours_before: [8, 5, 2, 1, 0], earliest_weekday: "07:30", earliest_weekend: "09:00", latest: "21:00", intro: "Daddybot here.", finish: true };
const TIME_OF_DAY = /^([01]?\d|2[0-3]):[0-5]\d$/;
/** The Alexa settings as a draft holds them: defaults for anything missing, bad values dropped. */
function alexaDraft(raw) {
  const a = Object.assign({}, ALEXA_DEFAULT, raw && typeof raw === "object" ? raw : {});
  const time = (v, d) => (typeof v === "string" && TIME_OF_DAY.test(v.trim()) ? v.trim().padStart(5, "0") : d);
  const hours = Array.isArray(a.hours_before) ? a.hours_before.map(Number).filter((h) => Number.isFinite(h) && h >= 0 && h <= 48) : [];
  return { services: (Array.isArray(a.services) ? a.services : []).filter((s) => /^notify\.[a-z0-9_]+$/.test(s)),
    hours_before: hours.length ? [...new Set(hours)].sort((x, y) => y - x) : ALEXA_DEFAULT.hours_before.slice(),
    earliest_weekday: time(a.earliest_weekday, ALEXA_DEFAULT.earliest_weekday), earliest_weekend: time(a.earliest_weekend, ALEXA_DEFAULT.earliest_weekend),
    latest: time(a.latest, ALEXA_DEFAULT.latest), intro: typeof a.intro === "string" ? a.intro.trim().slice(0, 80) : ALEXA_DEFAULT.intro,
    finish: typeof a.finish === "boolean" ? a.finish : ALEXA_DEFAULT.finish,
    // the WhatsApp copy is kept only when the saved settings or the page carry it
    ...(a.whatsapp === undefined && a.whatsapp_targets === undefined ? {} : { whatsapp: a.whatsapp === true, whatsapp_targets: whatsappTargets(a.whatsapp_targets) }) };
}
const WHATSAPP_TARGET = /^(\d+(-\d+)?@g\.us|\d{6,15})$/;
/** The WhatsApp chats as a clean list: group ids (120363012345678901@g.us) and phone numbers with the country code, each once. */
function whatsappTargets(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter((x) => WHATSAPP_TARGET.test(x)))];
}
/** "id1, id2" typed in the page -> a list; null when any entry is not a group id or a phone number. */
function parseWhatsappTargets(text) {
  const parts = String(text).split(/[,\s]+/).filter(Boolean);
  return parts.every((x) => WHATSAPP_TARGET.test(x)) ? [...new Set(parts)] : null;
}
/** The draft with the WhatsApp settings present (off, no chats) even when none were saved. */
function withWhatsapp(draft) {
  const n = draft && draft.notifications;
  if (!n || !n.alexa || n.channels) return draft;
  n.alexa = { ...n.alexa, whatsapp: n.alexa.whatsapp === true, whatsapp_targets: whatsappTargets(n.alexa.whatsapp_targets) };
  return draft;
}
// Notifications as channels and rules: where messages can go, and which kinds go where.
const NOTIFY_SENSOR = "sensor.pe_ui_notify";
const NOTIFY_TEST_EVENT = "pe_notify_test", NOTIFY_TEST_RESULT = "pe_notify_test_result";
const CHANNEL_TYPES = [["bell", "Home Assistant notifications"], ["notify", "Phone or other notify service"], ["alexa", "Alexa speakers"], ["whatsapp", "WhatsApp"]];
// what PowerEngine sends: [kind, label, what it is]
const NOTIFY_KINDS = [
  ["health", "Health problems", "When the Health tab finds a problem (checked after start-up and each night)."],
  ["inputs", "Inputs not working", "When a required input has been unavailable or stale for 15 minutes."],
  ["grid_event", "Grid event scheduled", "When a grid event (<<event>>) is scheduled, with its time."],
  ["free_power", "Free-power sessions", "When a free-electricity session is announced."],
  ["daily", "Daily summary", "Each morning at 08:00: yesterday's cost and savings."],
  ["simulator", "Tariff opportunities", "When the overnight Simulator finds a tariff that would have cost noticeably less, or new tariffs appear."],
  ["grid_reminder", "Grid event reminders", "Hours before a grid event, saying whether the battery looks ready (times below)."],
  ["grid_summary", "Grid event summary", "When a grid event ends: what the house used, what was exported and what it should pay."],
];
const ROUTER_LEGACY_KINDS = ["health", "inputs", "grid_event", "free_power", "daily", "simulator"];
const REMINDER_DEFAULT = [8, 5, 2, 1, 0];
function routerChannel(type, name, raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const out = { type, label: typeof r.label === "string" && r.label.trim() ? r.label.trim().slice(0, 40) : name, intro: typeof r.intro === "string" ? r.intro.trim().slice(0, 80) : "",
    hours: null, outside_hours: r.outside_hours === "skip" ? "skip" : "hold" };
  const h = r.hours;
  if (h && typeof h === "object") {
    const time = (v, d) => (typeof v === "string" && (TIME_OF_DAY.test(v.trim()) || v.trim() === "24:00") ? v.trim().padStart(5, "0") : d);
    const weekday = time(h.weekday_from, "00:00");
    out.hours = { weekday_from: weekday, weekend_from: time(h.weekend_from, weekday), until: time(h.until, "24:00") };
  }
  if (type === "notify") out.service = typeof r.service === "string" ? r.service : "";
  if (type === "alexa") out.services = (Array.isArray(r.services) ? r.services : []).filter((x) => /^notify\.[a-z0-9_]+$/.test(x));
  if (type === "whatsapp") out.targets = whatsappTargets(r.targets);
  return out;
}
/** The notification settings as the page edits them: channels, rules and the reminder hours, from the app's own form. */
function routerDraft(n) {
  const channels = {};
  Object.entries((n && n.channels) || {}).forEach(([name, spec]) => { if (spec && CHANNEL_TYPES.some(([t]) => t === spec.type)) channels[name] = routerChannel(spec.type, name, spec); });
  const rules = ((n && n.rules) || []).filter((r) => r && Array.isArray(r.events) && Array.isArray(r.to))
    .map((r) => ({ events: [...new Set(r.events.map(String))], to: [...new Set(r.to.map(String))].filter((c) => channels[c]) })).filter((r) => r.events.length && r.to.length);
  const hours = Array.isArray(n && n.reminder_hours) ? n.reminder_hours.map(Number).filter((h) => Number.isFinite(h) && h >= 0 && h <= 48) : [];
  return { channels, rules, reminder_hours: hours.length ? [...new Set(hours)].sort((x, y) => y - x) : REMINDER_DEFAULT.slice() };
}
/** The older settings (service, events, alexa) as channels and rules, the way the app turns them into the same. */
function routerFromLegacy(n) {
  const channels = {}, rules = [];
  const service = n.service || "";
  const main = service === "persistent_notification" ? "bell" : (service && service !== "off" ? "phone" : null);
  if (main === "bell") channels.bell = routerChannel("bell", "bell", { label: "HA notifications" });
  else if (main) channels.phone = routerChannel("notify", "phone", { label: "Phone", service });
  const events = n.events || {};
  const kinds = ROUTER_LEGACY_KINDS.filter((k) => events[k]);
  if (main && kinds.length) rules.push({ events: kinds, to: [main] });
  const a = alexaDraft(n.alexa);
  const hours = { weekday_from: a.earliest_weekday, weekend_from: a.earliest_weekend, until: a.latest };
  const spoken = [];
  if (a.services.length) { channels.alexa = routerChannel("alexa", "alexa", { label: "Alexa", services: a.services, intro: a.intro, hours }); spoken.push("alexa"); }
  if (a.whatsapp && a.whatsapp_targets && a.whatsapp_targets.length) { channels.whatsapp = routerChannel("whatsapp", "whatsapp", { label: "WhatsApp", targets: a.whatsapp_targets, intro: a.intro, hours }); spoken.push("whatsapp"); }
  if (events.alexa && spoken.length) rules.push({ events: a.finish ? ["grid_reminder", "grid_summary"] : ["grid_reminder"], to: spoken });
  return { channels, rules, reminder_hours: a.hours_before };
}
/** The draft with its notifications in the channels-and-rules form. */
function withRouter(draft) {
  const n = draft && draft.notifications;
  if (n && !n.channels) draft.notifications = routerFromLegacy(n);
  return draft;
}
/** One channel as the app takes it (also what the test button sends). */
function routerChannelConfig(ch) {
  const out = { type: ch.type };
  if (ch.label) out.label = ch.label;
  if (ch.intro) out.intro = ch.intro;
  if (ch.hours) { out.hours = { weekday_from: ch.hours.weekday_from, weekend_from: ch.hours.weekend_from, until: ch.hours.until }; if (ch.outside_hours === "skip") out.outside_hours = "skip"; }
  if (ch.type === "notify") out.service = ch.service;
  if (ch.type === "alexa") out.services = ch.services.slice();
  if (ch.type === "whatsapp") out.targets = ch.targets.slice();
  return out;
}
function routerConfig(n) {
  const channels = {};
  Object.entries(n.channels).forEach(([name, ch]) => { channels[name] = routerChannelConfig(ch); });
  return { channels, rules: n.rules.map((r) => ({ events: r.events.slice(), to: r.to.slice() })), reminder_hours: n.reminder_hours.slice() };
}
/** What stops a channel being saved (the app would refuse it), or "" when it is fine. */
function routerProblem(n) {
  for (const [name, ch] of Object.entries(n.channels || {})) {
    const who = `“${ch.label || name}”`;
    if (ch.type === "notify" && !/^notify\.[a-z0-9_]+$/.test(ch.service || "")) return `Choose the notify service for ${who}.`;
    if (ch.type === "alexa" && !ch.services.length) return `Tick at least one speaker for ${who}.`;
    if (ch.type === "whatsapp" && !ch.targets.length) return `Give ${who} a WhatsApp group id or a phone number.`;
    if (ch.hours && ch.hours.until !== "24:00" && ch.hours.until <= ch.hours.weekday_from && ch.hours.until <= ch.hours.weekend_from) return `${who}: the end of its hours must be after they start.`;
  }
  return "";
}
/** The ticks of the "what goes where" table: "kind|channel" for each rule. */
function routeCells(rules) {
  const cells = new Set();
  (rules || []).forEach((r) => r.events.forEach((k) => r.to.forEach((c) => cells.add(`${k}|${c}`))));
  return cells;
}
/** Rules for a set of ticks: one rule for each channel, listing the kinds it takes (in the table's order). */
function routesFromCells(cells, channelNames, kindOrder) {
  const rules = [];
  channelNames.forEach((c) => {
    const events = kindOrder.filter((k) => cells.has(`${k}|${c}`));
    if (events.length) rules.push({ events, to: [c] });
  });
  return rules;
}
/** The kinds the table lists: PowerEngine's own, then any the app has seen from elsewhere, then any a rule names. */
function notifyKinds(seen, rules) {
  const out = NOTIFY_KINDS.map(([kind, label, desc]) => ({ kind, label, desc, source: "powerengine" }));
  const have = new Set(out.map((k) => k.kind));
  (Array.isArray(seen) ? seen : []).forEach((k) => { if (k && k.kind && !have.has(k.kind)) { have.add(k.kind); out.push({ kind: k.kind, label: k.label || k.kind, desc: "", source: k.source || "external" }); } });
  (rules || []).forEach((r) => r.events.forEach((k) => { if (!have.has(k)) { have.add(k); out.push({ kind: k, label: k, desc: "", source: "external" }); } }));
  return out;
}
/** A name for a new channel of this type that no channel has yet: alexa, alexa_2, ... */
function newChannelName(type, channels) {
  let name = type, i = 2;
  while (channels[name]) name = `${type}_${i++}`;
  return name;
}
/** "8, 5, 2, 1, 0" -> [8, 5, 2, 1, 0]; null when it is not a list of hours between 0 and 48. */
function parseHoursBefore(text) {
  const parts = String(text).split(/[,\s]+/).filter(Boolean).map(Number);
  return parts.length && parts.every((h) => Number.isFinite(h) && h >= 0 && h <= 48) ? [...new Set(parts)].sort((x, y) => y - x) : null;
}
/** A speaker's name from its notify service: notify.alexa_media_kitchen -> "Kitchen". */
/** What the test button fires: the speakers ticked now (saved or not) and the opening words as typed. */
function alexaTestPayload(draft) {
  const a = alexaDraft(((draft || {}).notifications || {}).alexa);
  const out = { services: a.services.filter((x) => /^notify\.alexa_media_[a-z0-9_]+$/.test(x) && x !== "notify.alexa_media_last_called"), intro: a.intro };
  if (a.whatsapp) out.whatsapp = a.whatsapp_targets;
  return out;
}
function alexaSpeakerName(service) {
  const name = String(service).replace(/^notify\.(alexa_media_)?/, "").replace(/_s_/g, "'s ").replace(/_/g, " ").trim();
  return name === "everywhere" ? "Everywhere (every speaker)" : (name ? name.charAt(0).toUpperCase() + name.slice(1) : service);
}
/** Split Alexa Media Player's notify names (without "notify.") into single speakers and speaker groups. A group is an
 *  Amazon "Speaker Group" device (found by the name AMP slugs for its notify service); "everywhere" is all speakers. */
function alexaSpeakerKinds(names, devices) {
  const slug = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const groups = new Set(["alexa_media_everywhere"]);
  Object.values(devices || {}).forEach((d) => {
    if (d && /speaker group/i.test(String(d.model || "")) && /amazon/i.test(String(d.manufacturer || "amazon"))) groups.add(`alexa_media_${slug(d.name || d.name_by_user)}`);
  });
  return { speakers: names.filter((n) => !groups.has(n)), groups: names.filter((n) => groups.has(n)) };
}
const FEATURE_DEFAULTS = { auto_cheap_threshold: true, fill_when_cheap: true, smart_charge_optimisation: true, arbitrage: false, grid_events: true, free_power_days: true, tariff_simulator: true, engine_compare: true, optimisation_tests: false, optimised_plan: true,
  learn_taper: true, learn_conversion: true, learn_reserve: true, learn_export: true, learn_car: true, learn_car_min: true, cold_caution: true, cold_learning: true,
  damp_restart: true, damp_bursts: false, deep_overnight: true,
  use_check_meter: true, standing_charge_window: false, grid_event_plus_export: true, grid_event_stop_car: true, grid_event_heating_setback: false, slots_whole_house: true, smart_skip_full_car: false, new_dashboard: false };

/* ------------------------------------------------------------------ helpers
 * Pure functions (no DOM), exported for tests at the bottom of the file.
 */

function toNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const t = String(v === null || v === undefined ? "" : v).trim();
  if (t === "") return null;
  const n = Number(t);            // whole string must be numeric: "11:00" is not 11
  return Number.isFinite(n) ? n : null;
}

function fmtNumber(n, digits) {
  return n.toLocaleString(undefined, { maximumFractionDigits: digits === undefined ? 2 : digits });
}

/** Split "+ discharging, - charging" into { pos: "discharging", neg: "charging" }. */
function parseSignNote(note) {
  const out = { pos: "positive", neg: "negative" };
  String(note || "").split(",").forEach((part) => {
    const p = part.trim();
    if (p.startsWith("+")) out.pos = p.slice(1).trim();
    if (p.startsWith("-") || p.startsWith("−")) out.neg = p.slice(1).trim();
  });
  return out;
}

function currentItem(items, now) {
  const t = now.getTime();
  return (items || []).find((it) => {
    const s = Date.parse(it.start || it.period_start);
    const e = Date.parse(it.end) || s + 30 * 60 * 1000;
    return s <= t && t < e;
  });
}

function fmtTime(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function summariseAttribute(attr, value, now) {
  if (!Array.isArray(value)) return `${attr}: present`;
  if (attr === "rates") {
    const cur = currentItem(value, now);
    const price = cur ? toNumber(cur.value_inc_vat !== undefined ? cur.value_inc_vat : cur.value) : null;
    return `${value.length} half-hour rates` + (price !== null ? `, now ${fmtNumber(price * 100, 2)}p` : "");
  }
  if (attr === "detailedForecast") {
    const kwh = value.reduce((s, it) => s + (toNumber(it.pv_estimate) || 0) * 0.5, 0);
    return `${value.length} half-hours, ${fmtNumber(kwh, 1)} kWh forecast`;
  }
  if (attr === "planned_dispatches") {
    if (!value.length) return "no planned slots";
    return `${value.length} planned slot(s), next ${fmtTime(value[0].start)}`;
  }
  return `${value.length} items`;
}

/** The app's "In use" sentence for a figure that can be measured or learned (sensor.pe_diag_learned, attribute use), or null. */
function inUseFor(hass, key) {
  const st = hass && hass.states && hass.states["sensor.pe_diag_learned"];
  const u = st && st.attributes && st.attributes.use && st.attributes.use[key];
  return u && u.text ? u : null;
}
/** "Now: ..." for a readout; the app's "In use: ..." sentence already says what it is. */
function nowText(r) { return /^In use/.test(r.text) ? r.text : "Now: " + r.text; }

/**
 * What to show next to an input: the raw value, and for signed inputs how
 * PowerEngine will read it after the optional invert. `inUse` is the app's sentence for a measurable figure: with a
 * typed value, it says which figure the plan really uses (typed, measured or learned) and why.
 */
function readout(role, spec, stateObj, now, inUse) {
  now = now || new Date();
  if (!spec) return { text: "", readsAs: "" };
  if (spec.value !== undefined && spec.value !== "") {
    if (inUse && inUse.text) return { text: inUse.text, readsAs: "" };
    return { text: `Fixed: ${spec.value} ${role.static_unit || ""}`.trim(), readsAs: "" };
  }
  if (!stateObj) return { text: "", readsAs: "" };
  const attrs = stateObj.attributes || {};
  const attr = spec.attribute || role.attribute;
  if (attr) {
    if (!(attr in attrs)) return { text: `No '${attr}' attribute`, readsAs: "" };
    return { text: summariseAttribute(attr, attrs[attr], now), readsAs: "" };
  }
  if (role.kind === "control" && stateObj.entity_id && stateObj.entity_id.startsWith("button.")) {
    return { text: "Button (no value to show)", readsAs: "" };
  }
  const unit = attrs.unit_of_measurement || "";
  const num = toNumber(stateObj.state);
  let text = num !== null ? `${fmtNumber(num)} ${unit}`.trim() : String(stateObj.state);
  if (num !== null && role.kind === "rate" && /GBP|\u00a3/.test(unit)) text = `${fmtNumber(num * 100, 2)}p/kWh`;
  if (num !== null && role.kind === "money" && /GBP|\u00a3/.test(unit)) text = `\u00a3${fmtNumber(num, 2)}${role.key === "standing_charge" ? " per day" : ""}`;
  if (role.kind === "timestamp") text = ["unknown", "unavailable", ""].includes(stateObj.state) ? "none scheduled" : `${fmtTime(stateObj.state)}`;
  let readsAs = "";
  if (role.signed && num !== null) {
    const v = spec.invert ? -num : num;
    const words = parseSignNote(role.sign_note);
    const mag = Math.abs(v);
    const shown = unit === "W" && mag >= 1000 ? `${fmtNumber(mag / 1000, 2)} kW` : `${fmtNumber(mag)} ${unit}`.trim();
    readsAs = v === 0 ? "reads as: idle (0)" : `reads as: ${v > 0 ? words.pos : words.neg} ${shown}`;
  }
  return { text, readsAs };
}

const UNITS = {
  power: ["W", "kW"], energy: ["kWh", "Wh"], percent: ["%"],
  rate: ["GBP/kWh", "£/kWh", "p/kWh"], money: ["GBP", "GBP/day", "£"],
};

/** Instant client-side problem for an input, or "" if it looks fine. */
const BATTERY_PAIR = ["battery_charge_power", "battery_discharge_power"];

/** A role as it applies now: with the battery pair mapped, the single sensor is unused and the pair is required. */
function effectiveRole(role, pairMapped) {
  if (!pairMapped) return role;
  if (role.key === "battery_power") return Object.assign({}, role, { required: "unused" });
  if (BATTERY_PAIR.includes(role.key)) return Object.assign({}, role, { required: "yes" });
  return role;
}

// --- Config page layout: one section per topic, holding its switches, inputs, settings and learning ---------
// Anything the app adds that isn't listed here still appears, in "Other".
const TOPICS = [
  { key: "battery", title: "Battery",
    roles: ["battery_soc", "battery_power", "battery_charge_power", "battery_discharge_power", "battery_capacity",
      "battery_max_charge_power", "battery_max_discharge_power", "battery_charge_today", "battery_discharge_today",
      "battery_round_trip", "battery_soh", "battery_bms_charge_limit", "battery_bms_discharge_limit", "inverter_min_soc"],
    settings: ["battery_floor_soc", "min_reserve_soc", "grid_charge_target_soc", "charge_hysteresis_soc"],
    learning: ["learn_taper", "learn_conversion", "learn_reserve"] },
  { key: "grid", title: "Grid and house",
    roles: ["grid_power", "grid_import_today", "grid_export_today", "house_load_power", "house_load_today",
      "grid_power_reference", "grid_import_today_check", "grid_export_today_check"],
    settings: ["main_fuse_a"], system: ["house_load_includes_ev"], features: ["use_check_meter"] },
  { key: "solar", title: "Solar", roles: ["solar_forecast_today", "solar_forecast_tomorrow", "solar_forecast_day3"],
    plants: true },
  { key: "tariff", title: "Tariff and planning",
    roles: ["import_rate_now", "import_rates_today", "import_rates_tomorrow", "export_rate", "standing_charge", "offpeak_now"],
    features: ["optimised_plan", "auto_cheap_threshold", "fill_when_cheap"],
    system: ["overnight_window"],
    settings: ["overnight_start_h", "overnight_end_h", "cheap_threshold_p", "window_switch_cost_p"] },
  { key: "car", title: "Car and smart charging",
    roles: ["ev_plug_status", "ev_charger_status", "ev_charge_power", "ev_energy_today", "ev_charge_mode",
      "ev_session_energy", "smart_dispatches", "smart_state", "smart_target_soc", "smart_target_time"],
    features: ["smart_charge_optimisation", "slots_whole_house", "smart_skip_full_car"],
    settings: ["ev_charger_kw", "smart_max_requests_per_day", "smart_min_gap_min", "smart_lookahead_h", "car_min_charge_min"],
    learning: ["learn_car", "learn_car_min"] },
  { key: "selling", title: "Selling (arbitrage and export)", features: ["arbitrage", "deep_overnight"],
    settings: ["export_limit_kw", "battery_wear_p", "arbitrage_min_margin_p", "arbitrage_min_soc", "arbitrage_max_soc",
      "arbitrage_band_penalty_p", "overnight_switch_cost_p"],
    roles: ["inverter_export_limit"], learning: ["learn_export"] },
  { key: "grid_events", title: "Grid events", main: "grid_events", features: ["grid_events", "grid_event_plus_export", "grid_event_stop_car", "grid_event_heating_setback"],
    roles: ["grid_event_active", "grid_event_start", "grid_event_end", "grid_event_direction", "heating_setback"],
    settings: ["pre_grid_event_lookahead_h", "grid_event_margin_soc", "heating_pump_overrun_min"] },
  { key: "free", title: "Free-power sessions", main: "free_power_days", features: ["free_power_days"],
    roles: ["free_power_active", "free_power_next_start", "free_power_next_end", "free_power_events"] },
  { key: "cold", title: "Cold battery", main: "cold_caution", features: ["cold_caution"], learning: ["cold_learning"],
    system: ["battery_location"],
    settings: ["cold_caution_temp_c", "cold_charge_pct", "cold_release_c", "battery_temp_lag_h"],
    roles: ["outside_temperature", "battery_temperature"] },
  { key: "control", title: "Inverter control (needed to go live)",
    note: "Written only when PowerEngine is live. Map them now so it can show what it would set (Health tab) and count your current setup's writes. Windows 2 and 3 are found from window 1's entities. RAM remote control uses the inverter integration's Battery control override entities, found by name (the timed windows are still mapped: they're closed when it takes over, and used if those entities go missing).",
    roles: ["timed_charge_start_hour", "timed_charge_start_minute", "timed_charge_end_hour", "timed_charge_end_minute",
      "timed_charge_current", "timed_discharge_start_hour", "timed_discharge_start_minute", "timed_discharge_end_hour",
      "timed_discharge_end_minute", "timed_discharge_current", "timed_update_button", "storage_mode",
      "inverter_clock", "inverter_clock_sync", "guard_read_only", "guard_off_1", "guard_off_2"],
    features: ["standing_charge_window"],
    system: ["other_controller", "control_method"], settings: ["max_writes_per_day", "ram_refresh_min", "ram_switch_cost_p", "ram_max_power_w", "inverter_max_output_w"],
    damp: { note: "Holding inverter writes back briefly when the settings are likely to change again, to save writes. Health tab, Inverter writes today, shows how many changes were held back.",
      features: ["damp_restart", "damp_bursts"], settings: ["damp_restart_min", "damp_burst_window_min", "damp_burst_settle_min"] } },
  { key: "extras", title: "Costs page extras",
    features: ["tariff_simulator", "engine_compare", "optimisation_tests"] },
  { key: "preview", title: "Dashboard preview", features: ["new_dashboard"] },
];
// which group of the Config page each topic sits in (anything unlisted, such as "Other", is with the equipment)
const TOPIC_GROUP = { battery: "equipment", grid: "equipment", solar: "equipment", car: "equipment", cold: "equipment",
  control: "equipment", tariff: "tariff", selling: "tariff", grid_events: "tariff", free: "tariff", extras: "tools", preview: "tools" };
const HOUSE_GROUPS = [["equipment", "Your equipment"], ["tariff", "Tariff and events"], ["tools", "Tools and messages"]];
/** Whether a settings group is unfolded. A settings page of the new dashboard (config `show`) hides the group headings,
 *  so its group must always be open, whatever was folded away on the old Config page. */
function groupOpen(config, dim, closedBefore, hasProblem) {
  return !!(config && config.show) || (!dim && !closedBefore) || hasProblem;
}
// needed before PowerEngine can go live (the rest of the control group is optional)
const GO_LIVE = ["timed_charge_start_hour", "timed_charge_start_minute", "timed_charge_end_hour", "timed_charge_end_minute",
  "timed_charge_current", "timed_discharge_start_hour", "timed_discharge_start_minute", "timed_discharge_end_hour",
  "timed_discharge_end_minute", "timed_discharge_current", "timed_update_button", "storage_mode", "guard_read_only"];
const NEEDED_FOR = { grid_events: "grid_events", free_power: "free_power_days" };
const ROLE_FEATURE = { smart_target_soc: "smart_charge_optimisation", smart_target_time: "smart_charge_optimisation" };

/** The lines under the "Overnight window" choice: what the plan is using now, and what PowerEngine has learned from the
 *  rates. `state` is sensor.pe_diag_overnight (app 0.9.105+); null when it isn't there, so an older app shows nothing. */
function overnightReadout(state) {
  const a = (state && state.attributes) || null;
  if (!a || !state.state || state.state === "unknown" || state.state === "unavailable") return null;
  const fixed = a.source === "fixed";
  const learned = !a.learned || a.learned === "none yet" ? "nothing yet" : a.learned;
  const days = Number(a.learned_days) || 0;
  const lines = [{ label: "In use now", text: `${state.state} (${fixed ? "your fixed times" : "learned"})` },
    { label: "Learned from the rates", text: days ? `${learned} (from ${days} day${days === 1 ? "" : "s"} of rates)` : learned }];
  const notes = [];
  if (a.fixed_not_valid) notes.push("The fixed times don't make a window (the start and end must differ), so the learned window is being used.");
  if (!fixed && days < 2) notes.push("It needs at least two full days of published rates before it can tell the regular overnight rate from a smart-charge slot at the same time.");
  return { lines, notes };
}

/** Where every role, setting and feature goes: TOPICS with anything unlisted gathered into "Other". */
function topicPlan(roleKeys, settingKeys, featureKeys, systemKeys) {
  const used = { roles: new Set(), settings: new Set(), features: new Set(), system: new Set() };
  const topics = TOPICS.map((t) => {
    const pick = (list, have, kind) => (list || []).filter((k) => have.includes(k) && !used[kind].has(k) && used[kind].add(k));
    return Object.assign({}, t, {
      roles: pick(t.roles, roleKeys, "roles"), settings: pick(t.settings, settingKeys, "settings"),
      features: pick(t.features, featureKeys, "features"), learning: pick(t.learning, featureKeys, "features"),
      system: pick(t.system, systemKeys, "system"),
      damp: t.damp && { note: t.damp.note, features: pick(t.damp.features, featureKeys, "features"), settings: pick(t.damp.settings, settingKeys, "settings") } });
  });
  const other = { key: "other", title: "Other",
    roles: roleKeys.filter((k) => !used.roles.has(k)), settings: settingKeys.filter((k) => !used.settings.has(k)),
    features: featureKeys.filter((k) => !used.features.has(k)), learning: [],
    system: systemKeys.filter((k) => !used.system.has(k)) };
  if (other.roles.length || other.settings.length || other.features.length || other.system.length) topics.push(other);
  return topics;
}

/** How much a role matters right now: "req" (required), "cond" (required only for something not in use),
 *  "opt" (optional) or "unused"; with the badge text. */
function roleNeed(role, draft, pairMapped, other) {
  const r = effectiveRole(role, pairMapped);
  const features = (draft && draft.features) || {};
  const live = ((draft && draft.operation) || {}).mode === "active";
  if (r.required === "unused") return { level: "unused", badge: "Not used" };
  if (r.required === "yes") return { level: "req", badge: "Required" };
  const f = NEEDED_FOR[r.required] || ROLE_FEATURE[r.key];
  if (f) {
    const label = T((FEATURES.find((x) => x[0] === f) || [0, f])[1]);
    return features[f] ? { level: "req", badge: `Required for ${label}` } : { level: "cond", badge: `Needed for ${label}` };
  }
  if (GUARD_ROLES.includes(r.key) && guardRolesShown(other).length === 0) return { level: "unused", badge: "Not used" };
  if (GO_LIVE.includes(r.key)) return live ? { level: "req", badge: "Required to go live" } : { level: "cond", badge: "Needed to go live" };
  return { level: "opt", badge: "Optional" };
}

/** Has PowerEngine said this input has no use on the inverter's firmware (its check's message)? Such a row is "Not used",
 *  however much the input matters on other firmware. */
function firmwareUnused(check) {
  return !!check && check.status === "ok" && /^Not used with this .* firmware$/.test(check.message || "");
}

/** Does a row's text match the search (every word, any order, ignoring case)? */
function matchesSearch(text, query) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const t = String(text || "").toLowerCase();
  return words.every((w) => t.includes(w));
}

function instantProblem(role, spec, stateObj) {
  if (!spec) return role.required === "yes" ? "Required" : "";
  if (spec.value !== undefined) {
    if (!role.static_ok) return "Must be an entity";
    return toNumber(spec.value) === null ? "Enter a number" : "";
  }
  const id = spec.entity || "";
  if (!id) return role.required === "yes" ? "Required" : "";
  const domain = id.split(".")[0];
  if (role.kind === "control" && /bump|boost/i.test(id)) return "Never allowed: bump/boost charging";
  if (!(role.domains || ["sensor"]).includes(domain)) return `Must be a ${(role.domains || ["sensor"]).join(" or ")} entity`;
  if (!stateObj) return "Entity not found";
  if (["unavailable"].includes(stateObj.state)) return "Entity is unavailable";
  const attr = spec.attribute || role.attribute;
  if (attr && !(attr in (stateObj.attributes || {}))) return `No '${attr}' attribute`;
  const allowed = UNITS[role.kind];
  if (allowed && !attr) {
    const unit = (stateObj.attributes || {}).unit_of_measurement;
    if (!allowed.includes(unit)) return `Unit is ${unit || "none"}, expected ${allowed.join(" or ")}`;
  }
  return "";
}

/** Problem with a numeric setting, or "". */
function settingProblem(setting, value) {
  const n = toNumber(value);
  if (n === null) return "Enter a number";
  if (n < setting.min || n > setting.max) return `Must be between ${setting.min} and ${setting.max}`;
  return "";
}

function suggestEntity(role, entityIds) {
  const pats = (role.suggest || []).map((p) => new RegExp(p));
  const nots = (role.suggest_not || []).map((p) => new RegExp(p));
  return entityIds.find((id) => pats.some((p) => p.test(id)) && !nots.some((p) => p.test(id))) || "";
}

function settingDefaults(list) {
  const out = {};
  (list || []).forEach((s) => { out[s.key] = s.default; });
  return out;
}

/** A true/false that reached us as the text "true"/"false" (or 1/0) is the boolean it means; anything else is left alone. */
function asBool(v) {
  if (typeof v === "string") { const t = v.trim().toLowerCase(); if (t === "true") return true; if (t === "false") return false; }
  else if (v === 1 || v === 0) return v === 1;
  return v;
}
function asBools(obj) {
  const out = {};
  Object.entries(obj || {}).forEach(([k, v]) => { out[k] = asBool(v); });
  return out;
}

function initialDraft(saved, roles, entityIds, settings, plantSuggest) {
  const draft = JSON.parse(JSON.stringify(saved || {}));
  settings = settings || {};
  draft.inputs = draft.inputs || {};
  draft.features = Object.assign({}, FEATURE_DEFAULTS, asBools(draft.features));
  draft.operation = Object.assign({ mode: "passive" }, draft.operation || {});
  draft.safety = Object.assign(settingDefaults(settings.safety), draft.safety || {});
  const system = Object.assign({}, draft.system || {});
  Object.keys(system).forEach((k) => { if (typeof system[k] === "string" || typeof system[k] === "number") system[k] = system[k] === "true" || system[k] === "false" ? asBool(system[k]) : system[k]; });
  draft.system = Object.assign(settingDefaults(settings.system), system);
  const n = draft.notifications || {};
  const events = {};
  NOTIFY_EVENTS.forEach(([k, , , d]) => { events[k] = (n.events || {})[k] !== undefined ? !!asBool(n.events[k]) : d; });
  // no choice saved yet: HA's notification area (the app's default); "off" = none
  if (n.channels || n.rules || n.reminder_hours) draft.notifications = routerDraft(n);       // saved as channels and rules
  else draft.notifications = { service: n.service === undefined ? "persistent_notification" : (n.service || "off"), events, alexa: alexaDraft(n.alexa) };
  const fresh = !saved || !saved.inputs || !Object.keys(saved.inputs).length;
  if (fresh) {
    roles.forEach((r) => {
      if (r.kind === "static" && r.suggest_static !== undefined) draft.inputs[r.key] = { value: r.suggest_static };
      else {
        const id = suggestEntity(r, entityIds);
        if (id) draft.inputs[r.key] = { entity: id };
      }
    });
    if (!draft.solar_plants || !draft.solar_plants.length) {
      // the entities to suggest for the first plant are published with the catalogue (the inverter's definition)
      const find = (pats) => entityIds.find((id) => (pats || []).some((p) => new RegExp(p).test(id))) || "";
      const sug = plantSuggest || {};
      draft.solar_plants = [{
        id: "main", name: "Main", forecast: "service",
        power: { entity: find(sug.power) },
        energy_today: { entity: find(sug.energy_today) },
      }];
    }
  }
  draft.solar_plants = draft.solar_plants || [];
  return { draft, fresh };
}

function slugify(name, taken) {
  let base = String(name || "plant").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 20) || "plant";
  if (!/^[a-z]/.test(base)) base = "p_" + base;
  let id = base, n = 2;
  while (taken.includes(id)) id = `${base}_${n++}`;
  return id;
}

/** "(18.08 kWh measured)" / "(not measured yet)" for a measurable input, from PowerEngine's diagnostic sensor. */
function measuredText(hass, key) {
  const src = {
    battery_capacity: ["sensor.pe_diag_battery_capacity", (st) => `${Number(st.state).toFixed(2)} kWh`],
    battery_round_trip: ["sensor.pe_diag_battery_efficiency", (st) => st.attributes.measured_round_trip != null
      ? `${Number(st.attributes.measured_round_trip).toFixed(1)}%` : null],
  }[key];
  const learnedKw = (field) => {
    const st = hass && hass.states["sensor.pe_diag_learned"];
    const v = st && st.attributes && st.attributes.raw ? st.attributes.raw[field] : null;
    return v != null ? `${Number(v).toFixed(2)} kW` : null;
  };
  if (key === "battery_max_charge_power" || key === "battery_max_discharge_power") {
    const text = learnedKw(key === "battery_max_charge_power" ? "max_charge_kw" : "max_discharge_kw");
    return text ? `(${text} measured)` : "(not measured yet)";
  }
  const st = hass && src && hass.states[src[0]];
  const text = st && st.attributes && st.attributes.measured ? src[1](st) : null;
  return text ? `(${text} measured)` : "(not measured yet)";
}

/** The config object to save: drop empty inputs, keep everything else. */
function buildConfig(draft) {
  const inputs = {};
  Object.entries(draft.inputs || {}).forEach(([k, spec]) => {
    if (!spec) return;
    if (spec.value !== undefined && spec.value !== "") {
      inputs[k] = { value: toNumber(spec.value) ?? spec.value };
      if (typeof spec.use_measured === "boolean") inputs[k].use_measured = spec.use_measured;
    }
    else if (spec.entity) inputs[k] = spec.invert ? { entity: spec.entity, invert: true } : { entity: spec.entity };
  });
  const plants = (draft.solar_plants || []).filter((p) => p.power && p.power.entity && p.energy_today && p.energy_today.entity)
    .map((p) => ({ id: p.id, name: p.name || p.id, power: { entity: p.power.entity }, energy_today: { entity: p.energy_today.entity },
      forecast: p.forecast || "none", enabled: p.enabled !== false }));
  const out = { schema_version: 1, inputs, solar_plants: plants, features: draft.features, operation: { mode: (draft.operation || {}).mode || "passive" } };
  const safety = {};
  Object.entries(draft.safety || {}).forEach(([k, v]) => { const n = toNumber(v); if (n !== null) safety[k] = n; });
  if (Object.keys(safety).length) out.safety = safety;
  if (draft.system && Object.keys(draft.system).length) out.system = Object.assign({}, draft.system);
  if (draft.notifications && draft.notifications.channels) out.notifications = routerConfig(draft.notifications);
  else if (draft.notifications && draft.notifications.service) {
    out.notifications = { service: draft.notifications.service, events: Object.assign({}, draft.notifications.events), alexa: alexaDraft(draft.notifications.alexa) };
  }
  if (draft.site) out.site = draft.site;      // only set when the app publishes site_options
  if (Array.isArray(draft.devices)) out.devices = buildDevices(draft.devices);   // only set when the app supports devices
  if (Array.isArray(draft.free_power_loads)) out.free_power_loads = buildFreeLoads(draft.free_power_loads);   // only set when the app supports them
  if (draft.engine_v2 && typeof draft.engine_v2 === "object") {      // only set when the app publishes the v2 settings
    const f = engineFields(true, (draft.system || {}).engine, draft.engine_v2);
    if (f.system) out.system = Object.assign({}, out.system, f.system);
    if (f.engine_v2) out.engine_v2 = f.engine_v2;
    if (typeof draft.v2_profile === "string" && draft.v2_profile) out.v2_profile = draft.v2_profile;      // only set when the app has profiles
    if (draft.v2_profiles && Object.keys(draft.v2_profiles).length) out.v2_profiles = draft.v2_profiles;
  }
  return out;
}

/* ------------------------------------------------------------ "Your system" block (step 8b)
 * The app publishes sensor.pe_diag_version attributes site, site_options, firmware_detected and retest_required.
 * Option names are data from site_options; labels here are neutral words or <<term>> placeholders. */
const SITE_KINDS = [
  ["inverter", "Inverter"], ["inverter_firmware", "Firmware"], ["ev_charger", "Car charger"], ["car", "Car"],
  ["tariff", "Electricity tariff"], ["forecast", "Solar forecast"], ["events", "Grid events"],
];
const SITE_WARNING = "Changing the inverter switches PowerEngine to Passive. Run the supervised tests on the Tests page before going Active again.";
const SITE_RETEST = "Inverter changed: run the supervised tests on the Tests page before going Active.";
const SITE_UNKNOWN_FW = "Not listed / unknown";
const SITE_NOT_TESTED = "Not fully tested";

/** The site attributes the section works from, or null when the app is too old to publish site_options (section hidden). */
function siteInfo(attrs) {
  const a = attrs || {};
  const opts = a.site_options;
  if (!opts || typeof opts !== "object" || Array.isArray(opts) || !Object.keys(opts).length) return null;
  const site = a.site && typeof a.site === "object" ? a.site : {};
  return { options: opts, site, detected: a.firmware_detected || null, retest: a.retest_required === true };
}

function siteRows(options, kind) { return Array.isArray((options || {})[kind]) ? options[kind] : []; }
function siteRow(options, kind, id) { return siteRows(options, kind).find((r) => r.id === id) || null; }

/** Firmware ids offered for an inverter (the "Not listed / unknown" choice, null, is added by the card). */
function siteFirmwareOptions(options, inverterId) {
  const row = siteRow(options, "inverter", inverterId);
  return row && Array.isArray(row.firmware_variants) ? row.firmware_variants.slice() : [];
}

/** Which variant a firmware value means: null is the inverter's default (first listed); a value not listed is its own variant. */
function siteVariant(options, inverterId, fw) {
  const list = siteFirmwareOptions(options, inverterId);
  if (fw === null || fw === undefined || fw === "") return list.length ? list[0] : null;
  return list.includes(fw) ? fw : `other:${fw}`;
}

/** The site to save, from the selections. Missing kinds keep the saved value. */
function siteFromSelection(sel, fallback) {
  const s = Object.assign({}, fallback || {}, sel || {});
  const out = {};
  SITE_KINDS.forEach(([k]) => { out[k] = s[k] === undefined || s[k] === "" ? null : s[k]; });
  return out;
}

/** Selection after the inverter dropdown changes: keep the firmware only if the new inverter lists it, else unknown. */
function siteChooseInverter(options, sel, id) {
  const fw = sel.inverter_firmware;
  return Object.assign({}, sel, { inverter: id, inverter_firmware: fw && siteFirmwareOptions(options, id).includes(fw) ? fw : null });
}

/** Warn when the inverter changes, or the firmware's variant changes (app rule: it switches to Passive and needs a retest). */
function siteNeedsWarning(options, saved, next) {
  const a = saved || {}, b = next || {};
  if ((a.inverter || null) !== (b.inverter || null)) return true;
  return siteVariant(options, a.inverter, a.inverter_firmware) !== siteVariant(options, b.inverter, b.inverter_firmware);
}

/** The "Detected: X" line: a match note, or the pick-from-the-list hint when the inverter can't say. */
function siteDetectedLine(detected, chosen) {
  if (!detected) return "Firmware not readable from the inverter; pick it from the list";
  if (!chosen) return `Detected: ${detected} (no firmware chosen below)`;
  return chosen === detected ? `Detected: ${detected} (matches your choice)` : `Detected: ${detected} (differs from your choice, ${chosen})`;
}

/** Option label: name, plus the status when it is not verified. */
function siteOptionLabel(row) { return row.status && row.status !== "verified" ? `${row.name} (${row.status})` : row.name; }

/* ------------------------------------------------------------ Switches to run during free power
 * `free_power_loads` in the app's config : each switch is turned on when a free-electricity session
 * starts and off when it ends. Entries are {entity, name}; only switches and input booleans can be turned on and off. */
const FREE_LOAD_DOMAINS = ["switch", "input_boolean"];

/** The saved list as an editable draft: every entry an {entity, name} (the config also allows a bare entity id). */
function freeLoadDraft(saved) {
  return (Array.isArray(saved) ? saved : []).map((x) => (typeof x === "string" ? { entity: x, name: "" } : { entity: (x && x.entity) || "", name: (x && x.name) || "" }));
}

/** The `free_power_loads` list to save: rows with an entity, each listed once. */
function buildFreeLoads(list) {
  const seen = new Set();
  return (list || []).filter((x) => x && x.entity && !seen.has(x.entity) && seen.add(x.entity))
    .map((x) => (x.name && x.name.trim() ? { entity: x.entity, name: x.name.trim() } : { entity: x.entity }));
}

/* ------------------------------------------------------------ Other devices (multiple-devices plan, M1)
 * Read-only devices beyond the main inverter: the app reads their battery and solar, publishes one sensor per
 * mapped input (sensor.pe_state_dev_<id>_soc / _battery_power / _solar_power) and counts their solar. Nothing is controlled. */
const DEVICE_INPUTS = [          // [input key, label, can be inverted]
  ["battery_soc", "Battery state of charge (%)", false],
  ["battery_power", "Battery power (W); + discharging, - charging", true],
  ["solar_power", "Solar power (W)", false],
];
const DEVICE_NOTE = "Read only: PowerEngine measures these and counts their solar, but only the inverter chosen above is controlled.";


/** The saved devices as an editable draft (a copy with every field present). */
function deviceDraft(saved) {
  return (Array.isArray(saved) ? saved : []).map((d) => ({
    id: d.id, adapter: d.adapter, name: d.name || d.id, firmware: d.firmware || "", control: "read_only",
    inputs: JSON.parse(JSON.stringify(d.inputs || {})),
  }));
}

function deviceNewId(name, taken) { return slugify(name, ["main"].concat(taken || [])); }

/** The `devices` list to save: drop a device with no adapter, and inputs with no entity. */
function buildDevices(list) {
  return (list || []).filter((d) => d && d.id && d.adapter).map((d) => {
    const inputs = {};
    DEVICE_INPUTS.forEach(([key, , invertible]) => {
      const spec = (d.inputs || {})[key];
      if (spec && spec.entity) inputs[key] = invertible && spec.invert ? { entity: spec.entity, invert: true } : { entity: spec.entity };
    });
    const out = { id: d.id, adapter: d.adapter, name: d.name || d.id, control: "read_only", inputs };
    if (d.firmware) out.firmware = d.firmware;
    return out;
  });
}

/** One line of live readings for a device, from the sensors the app publishes for it. */
function deviceReadout(states, dev) {
  const num = (field) => {
    const st = (states || {})[`sensor.pe_state_dev_${dev.id}_${field}`];
    const n = st ? parseFloat(st.state) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  if (!Object.keys(dev.inputs || {}).some((k) => dev.inputs[k] && dev.inputs[k].entity)) return "No inputs chosen yet";
  const parts = [];
  const soc = num("soc"), bp = num("battery_power"), pv = num("solar_power");
  if (soc !== null) parts.push(`battery ${Math.round(soc)}%`);
  if (bp !== null) parts.push(Math.abs(bp) < 10 ? "battery idle" : `battery ${bp > 0 ? "discharging" : "charging"} ${Math.round(Math.abs(bp))} W`);
  if (pv !== null) parts.push(`solar ${Math.round(pv)} W`);
  return parts.length ? parts.join(", ") : "Waiting for the first reading (save, then PowerEngine reads it within a minute)";
}

/* --------------------------------------------------------------------- card */

async function ensureEntityPicker() {
  if (typeof customElements === "undefined") return false;
  if (customElements.get("ha-entity-picker")) return true;
  try {
    const helpers = await window.loadCardHelpers();
    const card = await helpers.createCardElement({ type: "entities", entities: [] });
    if (card && card.constructor && card.constructor.getConfigElement) await card.constructor.getConfigElement();
  } catch (e) { /* fall back to a plain input */ }
  await Promise.race([customElements.whenDefined("ha-entity-picker"), new Promise((r) => setTimeout(r, 3000))]);
  return !!customElements.get("ha-entity-picker");
}

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  Object.entries(attrs || {}).forEach(([k, v]) => {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? "" : v);
  });
  children.flat().forEach((c) => { if (c !== null && c !== undefined) node.append(c instanceof Node ? c : document.createTextNode(String(c))); });
  return node;
}

class PowerEngineConfigCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._rows = [];
    this._pickers = [];
  }

  getCardSize() { return 12; }

  set hass(hass) {
    this._hass = hass;
    setNames(hass);
    (this._pickers || []).forEach((p) => { p.hass = hass; });
    if (!this._built) this._maybeBuild();
    else this._refresh();
  }

  async _maybeBuild() {
    if (this._building) return;
    const s = this._hass.states;
    const ver = s[VERSION_SENSOR];
    const cat = catalogueAttrs(s, CATALOGUE_SENSOR);
    if (!ver || ver.state === "unavailable" || !cat || !cat.roles) {
      this._renderMessage("PowerEngine isn't running. Check the PowerEngine integration is set up (Settings, Devices & services) and that its engine is running.");
      return;
    }
    this._building = true;
    this._usePicker = await ensureEntityPicker();
    // roles leave out "required" when it is "yes" (keeps the published catalogue under HA's 16 KB limit)
    this._catalogue = Object.assign({}, cat,
      { roles: (cat.roles || []).map((r) => Object.assign({ required: "yes" }, r)) });
    const mapping = s[MAPPING_SENSOR];
    this._saved = ((mapping && mapping.attributes) || {}).config || {};
    // settings moved to their own sensor in app 0.5.3 (older apps sent them inside the catalogue)
    this._settings = this._catalogue.settings || catalogueAttrs(s, SETTINGS_SENSOR) || {};
    this._readOnly = !(this._hass.user && this._hass.user.is_admin);
    const { draft, fresh } = initialDraft(this._saved, this._catalogue.roles, Object.keys(s).sort(), this._settings, this._catalogue.plant_suggest);
    this._site = siteInfo(ver.attributes);
    this._siteSaved = this._site ? siteFromSelection(this._site.site) : null;
    if (this._site) draft.site = Object.assign({}, this._siteSaved); else delete draft.site;
    draft.devices = deviceDraft(draft.devices);
    withWhatsapp(draft);
    withRouter(draft);
    draft.free_power_loads = freeLoadDraft(draft.free_power_loads);
    this._v2 = v2Supported(s) ? v2WithProfiles(s) : null;
    if (this._v2) {
      draft.engine_v2 = Object.assign({}, this._saved.engine_v2 || {}); draft.system.engine = uiEngine(this._v2, engineInUse(s, this._saved)); this._engine = draft.system.engine;
      Object.assign(draft, profileDraft(this._v2, this._saved));
    } else { delete draft.engine_v2; delete draft.v2_profile; delete draft.v2_profiles; this._engine = null; }
    // no choice saved yet: the draft shows what the app is using (derived from the mapped guards), or carries none when
    // that is "unset", so the catalogue's empty default is never shown as a real choice or saved by accident
    if (!((this._saved.system || {}).other_controller)) {
      const used = otherControllerValue(s);
      if (used && used !== "unset") draft.system.other_controller = used; else delete draft.system.other_controller;
    }
    this._draft = draft;
    this._prefilled = fresh;
    this._build();
    this._built = true;
    this._building = false;
    this._subscribe();
  }

  async _subscribe() {
    try {
      this._unsub = await this._hass.connection.subscribeEvents((ev) => {
        const d = ev.data || {};
        this._saving = false;
        this._setBanner(d.ok ? "ok" : "error", d.ok ? `Saved. PowerEngine is reloading. ${d.message || ""}` : `Not saved: ${d.message}`);
        this._refresh();
      }, RESULT_EVENT);
    } catch (e) { /* non-admin users can't subscribe; saving is admin-only anyway */ }
    try {
      this._unsubTest = await this._hass.connection.subscribeEvents((ev) => {
        const d = ev.data || {};
        clearTimeout(this._testTimer);
        this._setTestStatus(d.ok ? "ok" : "error", d.message || (d.ok ? "Played." : "Could not play."));
      }, ALEXA_TEST_RESULT);
    } catch (e) { /* the test button is admin-only too */ }
    try {
      this._unsubNotify = await this._hass.connection.subscribeEvents((ev) => {
        const d = ev.data || {};
        clearTimeout(this._notifyTestTimer);
        const status = (this._chanStatus || {})[this._testingChannel];
        if (status) { status.textContent = d.message || (d.ok ? "Sent." : "Could not send."); status.className = d.ok ? "muted" : "warning"; }
      }, NOTIFY_TEST_RESULT);
    } catch (e) { /* admin only */ }
  }

  _setTestStatus(kind, text) {
    if (!this._testStatus) return;
    this._testStatus.textContent = text;
    this._testStatus.className = kind === "error" ? "warning" : "muted";
  }

  /** Play "<opening words> Test message." on the ticked speakers now, whatever the allowed hours say. */
  async _alexaTest() {
    const payload = alexaTestPayload(this._draft);
    if (!payload.services.length && !(payload.whatsapp || []).length) { this._setTestStatus("error", "Tick at least one speaker, or switch on WhatsApp with a chat, first."); return; }
    this._setTestStatus("ok", "Sending…");
    clearTimeout(this._testTimer);
    this._testTimer = setTimeout(() => this._setTestStatus("error",
      "No reply from PowerEngine. Check it is running version 0.9.175 or later, then look at PowerEngine's log."), ALEXA_TEST_WAIT_MS);
    try {
      await this._hass.callWS({ type: "fire_event", event_type: ALEXA_TEST_EVENT, event_data: payload });
    } catch (e) {
      clearTimeout(this._testTimer);
      this._setTestStatus("error", `Could not send the test: ${e && e.message ? e.message : e}`);
    }
  }

  /** Send "Test message." to one channel as it is set on the page (saved or not), whatever its hours say. */
  async _notifyTest(name) {
    const ch = this._draft.notifications.channels[name];
    const status = (this._chanStatus || {})[name];
    const say = (kind, text) => { if (status) { status.textContent = text; status.className = kind === "error" ? "warning" : "muted"; } };
    const problem = routerProblem({ channels: { [name]: ch } });
    if (problem) { say("error", problem); return; }
    say("ok", "Sending…");
    this._testingChannel = name;
    clearTimeout(this._notifyTestTimer);
    this._notifyTestTimer = setTimeout(() => say("error", `No reply from PowerEngine. Check PowerEngine is running, then look at its log.`), ALEXA_TEST_WAIT_MS);
    try {
      await this._hass.callWS({ type: "fire_event", event_type: NOTIFY_TEST_EVENT, event_data: { channel: routerChannelConfig(ch) } });
    } catch (e) {
      clearTimeout(this._notifyTestTimer);
      say("error", `Could not send the test: ${e && e.message ? e.message : e}`);
    }
  }

  /** The Notifications section for channels and rules: the channels, then the table of what goes where, then the
   *  reminder times and what has been sent lately. */
  _notifyRouterUi(nb, track) {
    const n = this._draft.notifications;
    const attrs = ((this._hass.states || {})[NOTIFY_SENSOR] || {}).attributes || {};
    const names = () => Object.keys(n.channels);
    this._chanStatus = {};
    const channelNodes = [];                                   // the channels go below the table of what goes where
    const field = (label, desc, ...ctl) => el("div", { class: "row sub" }, el("div", { class: "head" }, el("span", { class: "label" }, label)), desc ? el("div", { class: "desc" }, desc) : null, el("div", { class: "ctl" }, ...ctl));
    const timeInput = (ch, key) => {
      const input = el("input", { type: "time", onchange: (ev) => { if (TIME_OF_DAY.test(ev.target.value)) { ch.hours[key] = ev.target.value; this._refresh(); } } });
      input.value = ch.hours[key] === "24:00" ? "23:59" : ch.hours[key];
      return input;
    };
    // --- the channels
    names().forEach((name) => {
      const ch = n.channels[name];
      const typeName = (CHANNEL_TYPES.find(([t]) => t === ch.type) || [])[1] || ch.type;
      const label = el("input", { type: "text", size: 22, maxlength: 40, onchange: (ev) => { ch.label = ev.target.value.trim() || name; this._build(); } });
      label.value = ch.label;
      const remove = el("button", { onclick: () => {
        delete n.channels[name];
        n.rules = n.rules.map((r) => ({ events: r.events, to: r.to.filter((c) => c !== name) })).filter((r) => r.to.length);
        this._build();
      } }, "Remove");
      const box = el("div", { class: "row channel" }, el("div", { class: "head" }, el("span", { class: "label" }, label), el("span", { class: "badge sw" }, typeName), remove));
      if (ch.type === "bell") box.append(el("div", { class: "desc" }, "Shown in Home Assistant's notification area (the bell). Nothing to set up; each one clears itself when the problem is over."));
      if (ch.type === "notify") {
        const services = Object.keys((this._hass.services || {}).notify || {}).filter((x) => !/^alexa_media_/.test(x)).sort();
        const sel = el("select", { onchange: (ev) => { ch.service = ev.target.value; this._refresh(); } }, el("option", { value: "" }, "Choose…"),
          services.map((x) => el("option", { value: `notify.${x}` }, `notify.${x}`)));
        if (ch.service && !services.includes(ch.service.slice(7))) sel.append(el("option", { value: ch.service }, `${ch.service} (not found)`));
        sel.value = ch.service;
        box.append(field("Notify service", "Usually notify.mobile_app_<phone name> for the companion app.", sel));
      }
      if (ch.type === "alexa") {
        const speakers = Object.keys((this._hass.services || {}).notify || {}).filter((x) => /^alexa_media_/.test(x) && x !== "alexa_media_last_called").sort();
        ch.services.forEach((x) => { if (!speakers.includes(x.slice(7))) speakers.push(x.slice(7)); });
        const kinds = alexaSpeakerKinds(speakers, this._hass.devices);
        const pick = (x) => {
          const cb = el("input", { type: "checkbox", onchange: (ev) => {
            const set = new Set(ch.services); ev.target.checked ? set.add(`notify.${x}`) : set.delete(`notify.${x}`);
            ch.services = [...set]; this._refresh(); } });
          cb.checked = ch.services.includes(`notify.${x}`);
          return el("label", { class: "head" }, cb, el("span", { class: "label" }, alexaSpeakerName(`notify.${x}`)));
        };
        const picks = el("div", { class: "ctl" });
        if (!speakers.length) picks.append(el("span", { class: "muted" }, "No Alexa speakers found. Install Alexa Media Player in Home Assistant."));
        if (kinds.speakers.length) picks.append(el("div", { class: "muted" }, "Single speakers"), ...kinds.speakers.map(pick));
        if (kinds.groups.length) picks.append(el("div", { class: "muted" }, "Speaker groups (each plays on all of its speakers)"), ...kinds.groups.map(pick));
        box.append(el("div", { class: "row sub" }, el("div", { class: "head" }, el("span", { class: "label" }, "Speakers")),
          el("div", { class: "desc" }, "Played on every speaker ticked. Don't tick a group as well as a speaker that is in it, or that speaker says it twice. \"Everywhere\" is all of them."), picks));
      }
      if (ch.type === "whatsapp") {
        const input = el("input", { type: "text", size: 34, placeholder: "120363012345678901@g.us", onchange: (ev) => {
          const list = parseWhatsappTargets(ev.target.value);
          if (list) { ch.targets = list; ev.target.classList.remove("bad"); } else ev.target.classList.add("bad");
          this._refresh(); } });
        input.value = ch.targets.join(", ");
        box.append(field("Chats", "A group id (find it with the whatsapp.search_groups action) or a phone number with its country code; separate several with commas. Needs the WhatsApp integration in Home Assistant.", input));
      }
      const intro = el("input", { type: "text", size: 30, maxlength: 80, onchange: (ev) => { ch.intro = ev.target.value.trim(); this._refresh(); } });
      intro.value = ch.intro;
      box.append(field("Opening words", "Put at the start of every message to this channel, so the household knows who it is from. Leave empty for none.", intro));
      const hoursOn = el("input", { type: "checkbox", onchange: (ev) => {
        ch.hours = ev.target.checked ? { weekday_from: "07:30", weekend_from: "09:00", until: "21:00" } : null; this._build(); } });
      hoursOn.checked = !!ch.hours;
      box.append(el("div", { class: "row sub" }, el("label", { class: "head" }, hoursOn, el("span", { class: "label" }, "Only send between certain hours")),
        el("div", { class: "desc" }, "Outside them a message is held and sent when they open (marked as held), or skipped.")));
      if (ch.hours) {
        const outside = el("select", { onchange: (ev) => { ch.outside_hours = ev.target.value; this._refresh(); } },
          el("option", { value: "hold" }, "Hold it until the hours open"), el("option", { value: "skip" }, "Skip it"));
        outside.value = ch.outside_hours;
        box.append(el("div", { class: "row sub" }, el("div", { class: "ctl" }, "Weekdays from ", timeInput(ch, "weekday_from"), " weekends from ", timeInput(ch, "weekend_from"), " until ", timeInput(ch, "until"))),
          field("Outside those hours", "", outside));
      }
      const status = el("span", { class: "muted" });
      this._chanStatus[name] = status;
      box.append(el("div", { class: "row sub" }, el("div", { class: "ctl" }, el("button", { onclick: () => this._notifyTest(name) }, "Send a test message"), " ", status)));
      channelNodes.push(track(box, "setting", `notifications channel ${ch.label} ${typeName} opening words hours hold skip test`));
    });
    // add a channel
    const typeSel = el("select", {}, CHANNEL_TYPES.map(([t, text]) => el("option", { value: t }, text)));
    channelNodes.push(track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "Add a channel")),
      el("div", { class: "ctl" }, typeSel, el("button", { onclick: () => {
        const type = typeSel.value, name = newChannelName(type, n.channels);
        n.channels[name] = routerChannel(type, name, { label: (CHANNEL_TYPES.find(([t]) => t === type) || [])[1] });
        this._build();
      } }, "Add"))), "setting", "notifications add a channel"));
    // --- what goes where
    const kinds = notifyKinds(attrs.kinds, n.rules);
    const cells = routeCells(n.rules);
    const table = el("table", { class: "matrix" });
    if (!names().length) nb.append(el("div", { class: "desc" }, "Add a channel to choose what goes where."));
    else {
      table.append(el("thead", {}, el("tr", {}, el("th", {}, "Send"), names().map((name) => el("th", {}, n.channels[name].label)))));
      const body = el("tbody", {});
      let group = null;
      kinds.forEach((k) => {
        if (k.source !== group) { group = k.source; body.append(el("tr", { class: "group" }, el("th", { colspan: String(names().length + 1) }, k.source === "powerengine" ? "PowerEngine" : `From ${k.source}`))); }
        const row = el("tr", {}, el("td", { title: k.desc || "" }, k.label));
        names().forEach((name) => {
          const cb = el("input", { type: "checkbox", onchange: (ev) => {
            const next = routeCells(n.rules);
            ev.target.checked ? next.add(`${k.kind}|${name}`) : next.delete(`${k.kind}|${name}`);
            n.rules = routesFromCells(next, names(), kinds.map((x) => x.kind));
            this._refresh(); } });
          cb.checked = cells.has(`${k.kind}|${name}`);
          row.append(el("td", {}, el("label", { class: "tick" }, cb)));
        });
        body.append(row);
      });
      table.append(body);
      nb.append(track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "What goes where")),
        el("div", { class: "desc" }, "Tick the channels each kind of message goes to. A message from elsewhere (the family dashboard, an automation) appears here once it has been sent for the first time."),
        el("div", { class: "scroll" }, table)), "setting", `notifications what goes where rules ${kinds.map((k) => k.label).join(" ")}`));
    }
    const hoursInput = el("input", { type: "text", size: 14, onchange: (ev) => { const h = parseHoursBefore(ev.target.value); if (h) n.reminder_hours = h; this._refresh(); } });
    hoursInput.value = n.reminder_hours.join(", ");
    nb.append(track(field("Grid event reminders: hours before", "When each reminder is sent, in hours before the event starts; 0 is as it starts.", hoursInput),
      "setting", "notifications grid event reminders hours before times"));
    nb.append(el("h4", { class: "sub" }, "Channels"), ...channelNodes);
    // --- what has been sent lately
    this._notifyLog = el("div", { class: "desc" });
    nb.append(track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "Recent messages")), this._notifyLog), "setting", "notifications recent messages held log"));
    this._updateNotifyLog();
  }

  /** The held count and the last few deliveries, from the app's published state. */
  _updateNotifyLog() {
    if (!this._notifyLog || !this._draft || !this._draft.notifications || !this._draft.notifications.channels) return;
    const attrs = ((this._hass.states || {})[NOTIFY_SENSOR] || {}).attributes || {};
    const labels = {}; Object.entries(this._draft.notifications.channels).forEach(([k, c]) => { labels[k] = c.label; });
    const held = Array.isArray(attrs.held) ? attrs.held : [];
    const log = Array.isArray(attrs.log) ? attrs.log.slice(-8).reverse() : [];
    const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : d.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); };
    const lines = [];
    if (held.length) lines.push(el("div", {}, `${held.length} held until a channel's hours open: ${held.map((h) => `${h.title} (${labels[h.channel] || h.channel})`).join(", ")}.`));
    if (!log.length && !held.length) lines.push(el("div", { class: "muted" }, "Nothing sent yet."));
    log.forEach((e) => lines.push(el("div", { class: "muted" }, `${when(e.at)}: ${e.title} → ${labels[e.channel] || e.channel}, ${e.outcome}${e.note ? ` (${e.note})` : ""}`)));
    this._notifyLog.replaceChildren(...lines);
  }

  disconnectedCallback() {
    if (this._unsub) { this._unsub(); this._unsub = null; }
    if (this._unsubTest) { this._unsubTest(); this._unsubTest = null; }
    if (this._unsubNotify) { this._unsubNotify(); this._unsubNotify = null; }
    clearTimeout(this._testTimer);
    clearTimeout(this._notifyTestTimer);
  }

  _renderMessage(text) {
    if (!this.shadowRoot) return;
    this.shadowRoot.innerHTML = "";
    this.shadowRoot.append(this._style(), el("ha-card", { header: "PowerEngine configuration" }, el("div", { class: "content" }, el("p", {}, text))));
  }

  _style() {
    return el("style", {}, `
      .content { padding: 0 16px 16px; }
      .banner { padding: 8px 12px; border-radius: 6px; margin: 8px 0; }
      .banner.info { background: var(--secondary-background-color); }
      .banner.ok { background: rgba(67,160,71,.15); }
      .banner.error { background: rgba(219,68,55,.15); }
      h3 { margin: 20px 0 4px; font-size: 1.05em; }
      .row { border-top: 1px solid var(--divider-color); padding: 10px 0; }
      .row.channel { border-left-color: var(--primary-color); background: var(--secondary-background-color, transparent); border-radius: 4px; margin: 8px 0; }
      .row.sub { border-top: 0; padding: 4px 0; }
      .row.channel .head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .scroll { overflow-x: auto; }
      table.matrix { border-collapse: collapse; margin-top: 6px; font-size: .92em; }
      table.matrix th, table.matrix td { padding: 4px 6px; text-align: center; border-bottom: 1px solid var(--divider-color); }
      table.matrix td:first-child, table.matrix thead th:first-child { text-align: left; }
      table.matrix thead th { max-width: 84px; overflow-wrap: break-word; font-size: .9em; }
      table.matrix td:first-child { max-width: 150px; }
      table.matrix tr.group th { text-align: left; font-size: max(11px, .8em); text-transform: uppercase; letter-spacing: .04em; color: var(--secondary-text-color); padding-top: 10px; }
      .head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
      .label { font-weight: 500; }
      .badge { font-size: max(11px, .75em); padding: 1px 6px; border-radius: 8px; background: var(--secondary-background-color); color: var(--secondary-text-color); }
      .badge.req { background: var(--primary-color); color: var(--text-primary-color, #fff); }
      .desc { color: var(--secondary-text-color); font-size: .9em; margin: 2px 0 6px; }
      .ctl { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .ctl ha-entity-picker, .ctl input[type=text] { flex: 1 1 260px; min-width: 200px; }
      input[type=text], input[type=number], select { padding: 6px; border-radius: 4px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color); max-width: 100%; box-sizing: border-box; }
      .live { font-size: .9em; margin-top: 4px; }
      .reads { color: var(--primary-color); margin-left: 6px; }
      .sign { font-size: .85em; color: var(--secondary-text-color); }
      .problem { color: var(--error-color); font-size: .9em; }
      .warning { color: var(--warning-color, #b26a00); font-size: .9em; margin-top: 4px; }
      .status { font-size: .85em; color: var(--secondary-text-color); }
      .status.ok { color: var(--success-color, #43a047); }
      .plant { border: 1px solid var(--divider-color); border-radius: 8px; padding: 8px; margin: 8px 0; }
      .actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 16px; position: sticky; bottom: 0; background: var(--card-background-color); padding: 8px 0; }
      button { padding: 8px 14px; border-radius: 6px; border: 1px solid var(--divider-color); background: var(--secondary-background-color); color: var(--primary-text-color); cursor: pointer; }
      button.primary { background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); border: none; }
      button:disabled { opacity: .5; cursor: default; }
      .muted { color: var(--secondary-text-color); font-size: max(11px, .85em); }
      .suggest { font-size: .85em; color: var(--secondary-text-color); margin-top: 4px; }
      .tools { display: flex; gap: 12px; justify-content: flex-end; margin-bottom: 4px; }
      button.link { background: none; border: none; padding: 2px 0; min-height: 32px; color: var(--primary-color); cursor: pointer; font-size: .9em; }
      .tools button.link { min-height: 44px; padding: 2px 6px; }
      label.head { align-items: center; min-height: 32px; cursor: pointer; }
      input[type=text], input[type=number], input[type=time], select { min-height: 40px; }
      .ctl label { display: inline-flex; align-items: center; min-height: 32px; gap: 4px; cursor: pointer; }
      label.tick { display: inline-flex; min-width: 32px; min-height: 32px; align-items: center; justify-content: center; cursor: pointer; }
      details.section { border: 1px solid var(--divider-color); border-radius: 8px; margin: 8px 0; }
      details.section > summary { cursor: pointer; padding: 10px 12px; display: flex; gap: 8px; align-items: baseline; list-style: none; }
      details.section > summary::-webkit-details-marker { display: none; }
      details.section > summary::before { content: "▸"; color: var(--secondary-text-color); transition: transform .15s; display: inline-block; }
      details.section[open] > summary::before { transform: rotate(90deg); }
      details.section > summary .title { font-weight: 500; font-size: 1.05em; }
      details.section .count { margin-left: auto; font-size: .85em; color: var(--secondary-text-color); }
      details.section .count.bad { color: var(--error-color); }
      details.section > .body { padding: 0 12px 8px; }
      h4 { margin: 8px 0 4px; }
      h4.sub { margin: 14px 0 2px; font-size: .8em; text-transform: uppercase; letter-spacing: .05em; color: var(--secondary-text-color); }
      .toolbar { display: flex; flex-direction: column; gap: 6px; margin: 4px 0 8px; }
      input.search { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 18px; }
      .chips { display: flex; gap: 6px; flex-wrap: wrap; }
      .chip { padding: 3px 10px; min-height: 32px; border-radius: 16px; font-size: .85em; }
      .chip.on { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
      .toolrow { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
      .toolrow .tools { margin: 0; }
      button.summary { background: none; border: none; padding: 2px 0; min-height: 32px; font-weight: 500; text-align: left; }
      button.summary.good { color: var(--success-color, #43a047); cursor: default; }
      button.summary.bad { color: var(--error-color, #db4437); }
      .nomatch { padding: 8px 0; }
      .row { border-left: 4px solid transparent; padding-left: 10px; }
      .row.plain { border-left: none; padding-left: 0; }
      .row.req-ok { border-left-color: var(--success-color, #43a047); }
      .row.req-bad { border-left-color: var(--error-color, #db4437); background: rgba(219, 68, 55, .06); }
      .row.cond { border-left-color: var(--warning-color, #ffa000); }
      .row.opt, .row.unused { border-left-color: var(--divider-color); }
      .row.unused { opacity: .6; }
      .row.feature { border-left-color: var(--primary-color); }
      .badge.req { background: var(--error-color, #db4437); color: #fff; }
      .row.req-ok .badge.req { background: var(--success-color, #43a047); }
      .badge.cond { background: rgba(255, 160, 0, .18); color: var(--warning-color, #b26a00); }
      .badge.opt { background: none; border: 1px solid var(--divider-color); }
      .badge.sw { background: none; border: 1px solid var(--primary-color); color: var(--primary-color); }
      details.section .count.good { color: var(--success-color, #43a047); }
      details.section.off > summary .title { color: var(--secondary-text-color); }
      .offnote { color: var(--secondary-text-color); font-style: italic; font-size: .9em; margin: 6px 0; }
      details.section.off .row:not(.feature) { opacity: .55; }
      .yoursystem { border: 1px solid var(--divider-color); border-radius: 8px; padding: 4px 12px 10px; margin: 8px 0; }
      .yoursystem h3 { margin: 8px 0 4px; }
      .yoursystem .alsolist { margin: 2px 0; padding-left: 20px; }
      .sysgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 4px 16px; }
      .sysgrid .field { padding: 6px 0; }
      .sysgrid select { width: 100%; box-sizing: border-box; min-height: 40px; }
      .enginebox { border: 1px solid var(--divider-color); border-radius: 8px; padding: 8px 12px 12px; margin: 8px 0; }
      .enginepick { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; margin-top: 6px; }
      .engineopt { border: 1px solid var(--divider-color); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 2px;
        text-align: left; background: var(--card-background-color); color: var(--primary-text-color); }
      .engineopt[aria-pressed="true"] { border-color: var(--primary-color); box-shadow: 0 0 0 1px var(--primary-color); }
      .engineopt small { color: var(--secondary-text-color); }
      .engineconfirm { border: 1px solid var(--primary-color); background: rgba(3, 169, 244, .1); border-radius: 10px; padding: 10px 12px; margin-top: 10px; display: flex; flex-direction: column; gap: 10px; }
      .engineconfirm .btns, .profilebox .btns { display: flex; gap: 8px; flex-wrap: wrap; }
      .profilebox { margin-top: 12px; border-top: 1px solid var(--divider-color); padding-top: 8px; }
      .profilebox .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin: 6px 0; }
      .groups { display: flex; flex-direction: column; }
      .group.dim { opacity: .6; }
      .groupchip:empty { display: none; }
      .grouphead { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin: 14px 0 2px; }
      .off-page { display: none !important; }
      .one-part details.group > summary.grouphead { display: none; }
      .one-part { padding-top: 14px; }
      details.group > summary.grouphead { cursor: pointer; list-style: none; justify-content: flex-start; }
      details.group > summary.grouphead::-webkit-details-marker { display: none; }
      details.group > summary.grouphead::before { content: "▸"; color: var(--secondary-text-color); transition: transform .15s; display: inline-block; }
      details.group[open] > summary.grouphead::before { transform: rotate(90deg); }
      .grouphead h3 { margin: 0; }
      .groupchip { font-size: .8em; padding: 1px 10px; border-radius: 999px; background: var(--secondary-background-color); color: var(--secondary-text-color); }
      .groupchip.on { background: rgba(3, 169, 244, .14); color: var(--primary-color); }
      .readline { background: var(--secondary-background-color); border-radius: 8px; padding: 8px 10px; font-size: .9em; margin: 6px 0; }
      .badge.status-verified { border: 1px solid var(--success-color, #43a047); color: var(--success-color, #43a047); background: none; }
      .badge.status-community, .badge.status-draft { background: rgba(255, 160, 0, .18); color: var(--warning-color, #b26a00); }
    `);
  }

  /** The switches PowerEngine turns on while free power is on offer: a row each (switch, optional name, remove) and an add button. */
  _freeLoadsEditor() {
    const box = el("div", { class: "row freeloads" });
    const draw = () => {
      box.innerHTML = "";
      this._pickers = (this._pickers || []).filter((p) => p.isConnected !== false);
      box.append(el("div", { class: "desc" }, "Each switch is turned on when a free-electricity session starts and off when it ends. A switch that is already on is left alone, and one you turn off yourself stays off for that session. Applies in Active mode only, and needs the free-session inputs above (it works even with the switch above off)."));
      this._draft.free_power_loads.forEach((load, i) => {
        const name = el("input", { type: "text", value: load.name || "", placeholder: "Name (optional)", disabled: this._readOnly,
          onchange: (ev) => { load.name = ev.target.value; this._refresh(); } });
        const pick = this._entityInput(load.entity, FREE_LOAD_DOMAINS, (v) => { load.entity = v; this._refresh(); }, "Switch");
        if (pick.disabled !== undefined) pick.disabled = this._readOnly;
        box.append(el("div", { class: "ctl" }, pick, name,
          el("button", { disabled: this._readOnly, onclick: () => { this._draft.free_power_loads.splice(i, 1); draw(); this._refresh(); } }, "Remove")));
      });
      box.append(el("div", { class: "ctl" }, el("button", { disabled: this._readOnly,
        onclick: () => { this._draft.free_power_loads.push({ entity: "", name: "" }); draw(); } }, "Add a switch")));
    };
    draw();
    return box;
  }

  _entityInput(value, domains, onChange, label) {
    if (this._usePicker) {
      const p = document.createElement("ha-entity-picker");
      p.hass = this._hass;
      p.value = value || "";
      p.includeDomains = domains;
      p.allowCustomEntity = true;
      if (label) p.label = label;
      p.addEventListener("value-changed", (ev) => onChange(ev.detail.value || ""));
      this._pickers.push(p);
      return p;
    }
    const listId = `pe-list-${Math.random().toString(36).slice(2)}`;
    const ids = Object.keys(this._hass.states).filter((id) => domains.includes(id.split(".")[0])).sort();
    const input = el("input", { type: "text", value: value || "", list: listId, placeholder: label || "entity id", onchange: (ev) => onChange(ev.target.value.trim()) });
    return [input, el("datalist", { id: listId }, ids.map((id) => el("option", { value: id })))];
  }

  /** The new dashboard shows one part of this card on each settings page (config `show`: equipment, tariff, tools or
   *  engine): the other groups are hidden, not left out, so the saved config is whole. */
  _showOnly(content) {
    const show = this._config && this._config.show;
    if (!show || !Object.keys(this._groups).length) return;
    const wanted = show === "engine" ? ["v1", "v2"] : [show];
    Object.entries(this._groups).forEach(([key, g]) => { g.wrap.classList.toggle("off-page", !wanted.includes(key)); if (wanted.includes(key)) g.wrap.open = true; });
    if (this._engineBox) this._engineBox.classList.toggle("off-page", show !== "engine");
    content.classList.add("one-part");
  }

  /** Changes made here that have not been saved. */
  get peUnsaved() { return this._clean !== undefined && JSON.stringify(this._draft) !== this._clean; }

  _build() {
    const root = this.shadowRoot;
    root.innerHTML = "";
    this._rows = [];
    this._pickers = [];
    const content = el("div", { class: "content" });
    this._banner = el("div", { class: "banner info" });
    content.append(this._banner);
    this._setBanner("info", this._readOnly
      ? "View only: log in as an admin to change PowerEngine's configuration."
      : this._prefilled
        ? "Suggested entities have been pre-filled from your system. Check each live value below, then Save."
        : "Change any input, check its live value, then Save.");
    this._v2Rows = [];
    this._v2Readouts = [];
    this._groups = {};
    if (this._v2) { this._engineBox = el("div", { class: "enginebox" }); content.append(this._engineBox); this._renderEngineBox(); }
    else this._engineBox = null;

    // search, filters and the overall status
    this._items = [];                                      // every row, for search and filters
    this._query = this._query || "";
    this._filter = this._filter || "all";
    const search = el("input", { type: "search", class: "search", placeholder: "Search settings and inputs (name, description or entity)",
      value: this._query, oninput: (ev) => { this._query = ev.target.value; this._applyFilter(); } });
    const chips = el("div", { class: "chips" });
    [["all", "All"], ["attention", "Needs attention"], ["req", "Required"], ["opt", "Optional"]].forEach(([k, label]) => {
      chips.append(el("button", { class: `chip${this._filter === k ? " on" : ""}`, "data-k": k, onclick: () => {
        this._filter = k;
        chips.querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c.dataset.k === k));
        this._applyFilter();
      } }, label));
    });
    this._summary = el("button", { class: "summary", onclick: () => this._jumpToProblem() });
    this._noMatch = el("div", { class: "muted nomatch" }, "Nothing matches.");
    const tools = el("div", { class: "tools" },
      el("button", { class: "link", onclick: () => this._toggleAll(true) }, "Expand all"),
      el("button", { class: "link", onclick: () => this._toggleAll(false) }, "Collapse all"));
    content.append(el("div", { class: "toolbar" }, search, chips, el("div", { class: "toolrow" }, this._summary, tools)), this._noMatch);

    // collapsible sections (open state kept across rebuilds and page loads)
    this._sections = {};
    let host = content;                                    // sections go here (a group's box once the groups start)
    const section = (key, title, note) => {
      const count = el("span", { class: "count" });
      const body = el("div", { class: "body" });
      const d = el("details", { class: "section" }, el("summary", {}, el("span", { class: "title" }, title), count), body);
      d.open = this._openSections().has(key);
      d.addEventListener("toggle", () => { if (!this._filtering) this._rememberOpen(key, d.open); });
      if (note) body.append(el("div", { class: "desc" }, note));
      this._sections[key] = { details: d, count, problems: 0, unsaved: 0, req: 0, reqOk: 0, opt: 0, body };
      this._currentSection = key;
      host.append(d);
      return body;
    };
    const track = (node, kind, text) => {
      node.dataset.kind = kind;
      this._items.push({ node, kind, text: text.toLowerCase(), section: this._currentSection });
      return node;
    };
    const featureRow = (key) => {
      const f = FEATURES.find((x) => x[0] === key);
      if (!f) return null;
      const [, rawLabel, rawDesc, rawWarning] = f;
      const [label, desc, warning] = [T(rawLabel), T(rawDesc), rawWarning && T(rawWarning)];
      const cb = el("input", { type: "checkbox", onchange: (ev) => { this._draft.features[key] = ev.target.checked; this._refresh(); } });
      cb.checked = !!this._draft.features[key];
      return track(el("div", { class: "row feature" }, el("label", { class: "head" }, cb, el("span", { class: "label" }, label),
        el("span", { class: "badge sw" }, "Switch")), el("div", { class: "desc" }, desc),
        warning ? el("div", { class: "warning" }, `⚠ ${warning}`) : null), "feature", `${label} ${desc} ${key}`);
    };
    const systemRow = (key) => {
      const st = (this._settings.system || []).find((x) => x.key === key);
      if (!st) return null;
      if (st.options) return track(this._choiceRow(st), "setting", `${st.label} ${st.help} ${key}`);
      const cb = el("input", { type: "checkbox", onchange: (ev) => { this._draft.system[st.key] = ev.target.checked; this._refresh(); } });
      cb.checked = !!this._draft.system[st.key];
      return track(el("div", { class: "row" }, el("label", { class: "head" }, cb, el("span", { class: "label" }, st.label)),
        el("div", { class: "desc" }, st.help)), "setting", `${st.label} ${st.help} ${key}`);
    };
    const sub = (body, title) => { const h = el("h4", { class: "sub" }, title); body.append(h); return h; };

    // operation
    let body = section("operation", "Operation");
    const activeWarn = el("div", { class: "warning" }, T("⚠ Live: PowerEngine writes the inverter's timed charge and discharge settings (and, with smart-charge optimisation on, asks <<supplier>> for slots). It only goes live when every guard for another controller is safe. Pause any time from the Monitoring tab."));
    const modeSel = el("select", { onchange: (ev) => {
      this._draft.operation.mode = ev.target.value;
      activeWarn.style.display = ev.target.value === "active" ? "" : "none";
      this._refresh();
    } },
      el("option", { value: "passive" }, "Passive: monitor and simulate, never control"),
      el("option", { value: "active" }, "Active: PowerEngine controls the inverter"));
    modeSel.value = this._draft.operation.mode === "active" ? "active" : "passive";
    activeWarn.style.display = modeSel.value === "active" ? "" : "none";
    body.append(track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "Operation mode")),
      el("div", { class: "ctl" }, modeSel), activeWarn), "setting", "operation mode passive active live"));

    // one section per topic
    const roles = this._catalogue.roles;
    const byKey = Object.fromEntries(roles.map((r) => [r.key, r]));
    const allSettings = this._settings.safety || [];
    const settingByKey = Object.fromEntries(allSettings.map((x) => [x.key, x]));
    this._settingRows = [];
    this._useRows = [];
    const grouping = engineGrouping(roles.map((r) => r.key), allSettings.map((x) => x.key), FEATURES.map((f) => f[0]),
      (this._settings.system || []).map((x) => x.key), !!this._v2);
    const renderTopic = (t) => {
      const body = section(`topic_${t.key}`, T(t.title), t.note && T(t.note));
      this._sections[`topic_${t.key}`].main = t.main;
      t.features.forEach((k) => { const r = featureRow(k); if (r) body.append(r); });
      if (t.main) body.append(this._sections[`topic_${t.key}`].offNote = el("div", { class: "offnote" },
        "Switched off: the inputs and settings below aren't used."));
      const guardsOk = guardRolesShown(this._otherEffective());
      const inTopic = t.roles.map((k) => byKey[k]).filter(Boolean).filter((r) => !GUARD_ROLES.includes(r.key) || guardsOk.includes(r.key));
      const pair = BATTERY_PAIR.every((k) => (this._draft.inputs[k] || {}).entity);
      const need = (r) => roleNeed(r, this._draft, pair, this._otherEffective()).level;
      const firstly = inTopic.filter((r) => need(r) !== "opt");
      const optional = inTopic.filter((r) => need(r) === "opt");
      const suggestable = inTopic.filter((r) => this._suggestion(r));
      if (suggestable.length > 1 && !this._readOnly) {
        body.append(el("div", { class: "row plain" }, el("button", { onclick: () => this._useSuggestions(suggestable) },
          `Use all ${suggestable.length} suggested entities`), el("span", { class: "muted" }, " (then check each and Save)")));
      }
      if (firstly.length) {
        sub(body, t.key === "control" ? "Needed to go live" : "Inputs");
        firstly.forEach((r) => body.append(this._roleRow(r)));
      }
      if (optional.length) {
        sub(body, "Optional inputs");
        optional.forEach((r) => body.append(this._roleRow(r)));
      }
      const sets = t.settings.map((k) => settingByKey[k]).filter(Boolean);
      if (sets.length || t.system.length) {
        sub(body, "Settings");
        t.system.forEach((k) => {
          const r = systemRow(k);
          if (r && k === "other_controller") {
            const prompt = otherControllerPrompt(this._otherEffective());
            if (prompt) body.append(el("div", { class: "warning" }, prompt));
          }
          if (r) body.append(r);
          if (r && k === "overnight_window") { const o = this._overnightRow(); if (o) body.append(o); }
        });
        sets.forEach((st) => body.append(track(this._settingRow(st), "setting", `${st.label} ${st.help} ${st.key}`)));
      }
      if (t.learning.length) {
        sub(body, "Learning");
        t.learning.forEach((k) => { const r = featureRow(k); if (r) body.append(r); });
      }
      if (t.damp && (t.damp.features.length || t.damp.settings.length)) {
        sub(body, "Dampening tuning");
        body.append(el("div", { class: "desc" }, T(t.damp.note)), el("div", { class: "note" }, dampingNote(this._hass && this._hass.states)));
        t.damp.features.forEach((k) => { const r = featureRow(k); if (r) body.append(r); });
        t.damp.settings.map((k) => settingByKey[k]).filter(Boolean)
          .forEach((st) => body.append(track(this._settingRow(st), "setting", `${st.label} ${st.help} ${st.key}`)));
      }
      if (t.key === "free") {
        sub(body, "Switches to run during free power");
        body.append(this._freeLoadsEditor());
      }
    };
    // notifications: channels and rules (app 0.9.195+), or HA's notification area / a phone / off (older apps). They sit
    // in "Your house" when the engine groups are shown, else after the topics.
    const renderNotifications = () => {
      if (this._draft.notifications.channels) {
        const nb = section("notifications", "Notifications and announcements",
          "Where messages go, and which ones go where. A channel is a place a message can be sent: Home Assistant's notification area, a phone, the Alexa speakers or WhatsApp.");
        this._notifyRouterUi(nb, track);
      } else {
        const nb = section("notifications", "Notifications",
          "Shown in Home Assistant's notification area (the bell) by default, or sent to your phone through the companion app.");
        const services = Object.keys((this._hass.services || {}).notify || {}).sort();
        const svcSel = el("select", { onchange: (ev) => { this._draft.notifications.service = ev.target.value; this._refresh(); } },
          el("option", { value: "persistent_notification" }, "Home Assistant notification area"),
          services.map((s) => el("option", { value: `notify.${s}` }, `Phone: notify.${s}`)),
          el("option", { value: "off" }, "Off (no notifications)"));
        const curSvc = this._draft.notifications.service || "off";
        if (curSvc.startsWith("notify.") && !services.includes(curSvc.slice(7))) svcSel.append(el("option", { value: curSvc }, `${curSvc} (not found)`));
        svcSel.value = curSvc;
        nb.append(track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "Send to")),
          el("div", { class: "desc" }, "Notification area: nothing to set up; each one clears itself when the problem is over. Phone: your notify service, usually notify.mobile_app_<phone name>."), el("div", { class: "ctl" }, svcSel)),
          "setting", "notifications send to notify service phone notification area bell"));
        NOTIFY_EVENTS.filter(([key]) => key !== "alexa").forEach(([key, rawLabel, rawDesc]) => {   // Alexa has its own section below
          const [label, desc] = [T(rawLabel), T(rawDesc)];
          const cb = el("input", { type: "checkbox", onchange: (ev) => { this._draft.notifications.events[key] = ev.target.checked; this._refresh(); } });
          cb.checked = !!this._draft.notifications.events[key];
          nb.append(track(el("div", { class: "row" }, el("label", { class: "head" }, cb, el("span", { class: "label" }, label)), el("div", { class: "desc" }, desc)),
            "setting", `notification ${label} ${desc}`));
        });
        // Announcements: spoken reminders on Alexa speakers. Their own heading and section, apart from the engine settings
        // above (they work with either engine) and from Home Assistant's notification area.
        if (!grouping.grouped) {
          host = content;
          content.append(el("div", { class: "grouphead" }, el("h3", {}, "Announcements")));
        }
        const ab = section("announcements", "Alexa announcements",
          "Spoken reminders on your Alexa speakers. They work with either engine, and are separate from the notifications above.");
        const alexa = this._draft.notifications.alexa;
        const [, alexaLabel, alexaDesc] = NOTIFY_EVENTS.find(([k]) => k === "alexa");
        const onBox = el("input", { type: "checkbox", onchange: (ev) => { this._draft.notifications.events.alexa = ev.target.checked; this._refresh(); } });
        onBox.checked = !!this._draft.notifications.events.alexa;
        ab.append(track(el("div", { class: "row" }, el("label", { class: "head" }, onBox, el("span", { class: "label" }, T(alexaLabel))), el("div", { class: "desc" }, T(alexaDesc))),
          "setting", `alexa announcements switch on off ${alexaLabel} ${alexaDesc}`));
        const speakers = Object.keys((this._hass.services || {}).notify || {}).filter((s) => /^alexa_media_/.test(s) && s !== "alexa_media_last_called").sort();
        alexa.services.forEach((s) => { if (!speakers.includes(s.slice(7))) speakers.push(s.slice(7)); });
        const kinds = alexaSpeakerKinds(speakers, this._hass.devices);
        const pick = (s) => {
          const cb = el("input", { type: "checkbox", onchange: (ev) => {
            const set = new Set(alexa.services); ev.target.checked ? set.add(`notify.${s}`) : set.delete(`notify.${s}`);
            alexa.services = [...set]; this._refresh(); } });
          cb.checked = alexa.services.includes(`notify.${s}`);
          return el("label", { class: "head" }, cb, el("span", { class: "label" }, alexaSpeakerName(`notify.${s}`)));
        };
        const picks = el("div", { class: "ctl" });
        if (!speakers.length) picks.append(el("span", { class: "muted" }, "No Alexa speakers found. Install Alexa Media Player in Home Assistant."));
        if (kinds.speakers.length) picks.append(el("div", { class: "muted" }, "Single speakers"), ...kinds.speakers.map(pick));
        if (kinds.groups.length) picks.append(el("div", { class: "muted" }, "Speaker groups (each plays on all of its speakers)"), ...kinds.groups.map(pick));
        ab.append(track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "Speakers")),
          el("div", { class: "desc" }, "Announcements play on every speaker ticked. Don't tick a group as well as a speaker that is in it, or that speaker says it twice. \"Everywhere\" is all of them. A speaker added to Alexa Media Player later appears here after the page is reloaded."), picks),
          "setting", "alexa announcements speakers groups devices echo"));
        {
          const waBox = el("input", { type: "checkbox", onchange: (ev) => { alexa.whatsapp = ev.target.checked; this._refresh(); } });
          waBox.checked = alexa.whatsapp === true;
          const waInput = el("input", { type: "text", size: 34, placeholder: "120363012345678901@g.us", onchange: (ev) => {
            const list = parseWhatsappTargets(ev.target.value);
            if (list) { alexa.whatsapp_targets = list; ev.target.classList.remove("bad"); } else ev.target.classList.add("bad");
            this._refresh(); } });
          waInput.value = (alexa.whatsapp_targets || []).join(", ");
          ab.append(track(el("div", { class: "row" }, el("label", { class: "head" }, waBox, el("span", { class: "label" }, "Also send them to WhatsApp")),
            el("div", { class: "desc" }, "Sends the same words to WhatsApp at the same times, inside the same allowed hours. Needs the WhatsApp integration in Home Assistant. Give a group id (find it with the whatsapp.search_groups action) or a phone number with its country code; separate several with commas. Leave the speakers all unticked to use WhatsApp alone."),
            el("div", { class: "ctl" }, waInput)),
            "setting", "alexa announcements whatsapp group chat message send"));
        }
        this._testStatus = el("span", { class: "muted" });
        ab.append(track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "Test announcement")),
          el("div", { class: "desc" }, "Plays the opening words and \"Test message\" on the speakers ticked above, and sends it to WhatsApp if that is switched on, now, without saving first. It ignores the allowed hours."),
          el("div", { class: "ctl" }, el("button", { onclick: () => this._alexaTest() }, "Play a test announcement"), " ", this._testStatus)),
          "setting", "alexa announcements test announcement play button"));
        const timeRow = (label, desc, key) => {
          const input = el("input", { type: "time", onchange: (ev) => { if (TIME_OF_DAY.test(ev.target.value)) alexa[key] = ev.target.value; this._refresh(); } });
          input.value = alexa[key];
          return track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, label)), el("div", { class: "desc" }, desc), el("div", { class: "ctl" }, input)),
            "setting", `alexa announcements quiet hours ${label} ${desc}`);
        };
        ab.append(timeRow("Earliest on a weekday", "Nothing is announced before this on Monday to Friday.", "earliest_weekday"),
          timeRow("Earliest at the weekend", "Nothing is announced before this on Saturday or Sunday.", "earliest_weekend"),
          timeRow("Latest", "Nothing is announced from this time until the earliest time next morning.", "latest"));
        const introInput = el("input", { type: "text", size: 30, maxlength: 80, onchange: (ev) => { alexa.intro = ev.target.value.trim(); this._refresh(); } });
        introInput.value = alexa.intro;
        ab.append(track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "Opening words")),
          el("div", { class: "desc" }, "Said at the start of every announcement, so the household knows who it is from. Leave empty for none."), el("div", { class: "ctl" }, introInput)),
          "setting", "alexa announcements opening words intro name"));
        const hoursInput = el("input", { type: "text", size: 14, onchange: (ev) => { const h = parseHoursBefore(ev.target.value); if (h) alexa.hours_before = h; this._refresh(); } });
        hoursInput.value = alexa.hours_before.join(", ");
        ab.append(track(el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "Hours before a grid event")),
          el("div", { class: "desc" }, "When each reminder is said, in hours before the event starts; 0 is as it starts. A reminder that falls outside the allowed hours is skipped."), el("div", { class: "ctl" }, hoursInput)),
          "setting", "alexa announcements hours before reminders times"));
        const finishBox = el("input", { type: "checkbox", onchange: (ev) => { alexa.finish = ev.target.checked; this._refresh(); } });
        finishBox.checked = alexa.finish;
        ab.append(track(el("div", { class: "row" }, el("label", { class: "head" }, finishBox, el("span", { class: "label" }, "Announce a summary when a grid event ends")),
          el("div", { class: "desc" }, "Says what the house used, what was exported, what the event should pay, and what was turned back (the heating set-back, the car charger) and to what. Only inside the allowed hours: after the latest time it is kept for the morning.")),
          "setting", "alexa announcements summary finish end of grid event"));
      }
    };
    if (!grouping.grouped && !this._config.show) { grouping.house.forEach(renderTopic); renderNotifications(); }
    else {
      // Your equipment, Tariff and events, Tools and messages (both engines use them), then the settings of the engine in
      // use: Engine v1 or Engine v2 (the other one is hidden)
      const groupsBox = el("div", { class: "groups" });
      content.append(groupsBox);
      const startGroup = (key, title) => {
        const chip = el("span", { class: "groupchip" });
        const body = el("div", { class: "groupbody" });
        const wrap = el("details", { class: "group" }, el("summary", { class: "grouphead" }, el("h3", {}, title), chip), body);
        wrap.open = !this._openSections().has(`closed:${key}`);     // open unless closed before
        // remembered on a click of the heading only, so a search or a problem opening a group doesn't change what is kept
        wrap.firstChild.addEventListener("click", () => setTimeout(() => this._rememberOpen(`closed:${key}`, !wrap.open)));
        groupsBox.append(wrap);
        host = body;
        this._groups[key] = { wrap, chip, body };
      };
      HOUSE_GROUPS.forEach(([key, title]) => {
        startGroup(key, title);
        grouping.house.filter((t) => (TOPIC_GROUP[t.key] || "equipment") === key).forEach(renderTopic);
        if (key === "tools") renderNotifications();
      });
      if (grouping.grouped) {
        startGroup("v1", "Engine v1 settings");
        grouping.v1.forEach((sec) => renderTopic(Object.assign({ roles: [], learning: [], system: [] }, sec)));
        startGroup("v2", "Engine v2 settings");
        this._renderV2Sections(section, track, sub);
      }
      host = content;
    }

    this._currentSection = null;

    // actions
    this._saveBtn = el("button", { class: "primary", onclick: () => this._save() }, "Save");
    this._resetBtn = el("button", { onclick: () => { this._built = false; this._maybeBuild(); } }, "Discard changes");
    content.append(el("div", { class: "actions" }, el("span", { class: "muted" }, `Card v${CARD_VERSION}`), this._resetBtn, this._saveBtn));
    this._showOnly(content);
    this._clean = JSON.stringify(this._draft);

    // (on a settings page of the new dashboard the page already has its own title)
    root.append(this._style(), el("ha-card", this._config && this._config.show ? {} : { header: "PowerEngine configuration" }, content));
    if (this._readOnly) {
      content.querySelectorAll("input:not(.search), select, button:not(.link):not(.chip):not(.summary)").forEach((n) => { n.disabled = true; });
      this._pickers.forEach((pk) => { pk.disabled = true; });
    }
    this._refresh();
    // open any section that needs attention
    Object.values(this._sections).forEach((s) => { if (s.problems) this._openWithGroup(s.details); });
    this._applyFilter();
  }

  /** The engine choice at the top: two buttons, and the same inline confirmation whichever way you switch. */
  _renderEngineBox() {
    const box = this._engineBox;
    if (!box) return;
    const cur = this._engine || engineInUse(this._hass.states, this._saved);
    const opt = (id, name, text) => el("button", { class: "engineopt", "aria-pressed": String(cur === id), disabled: this._readOnly || this._saving,
      onclick: () => { this._enginePending = cur === id ? null : id; this._renderEngineBox(); } }, el("b", {}, name), el("small", {}, text));
    box.replaceChildren(el("div", { class: "head" }, el("span", { class: "label" }, "Planning engine")),
      el("div", { class: "enginepick", role: "group", "aria-label": "Planning engine" },
        opt("v1", "Engine v1", "Half-hour plan, remade every 5 minutes and on changes."),
        opt("v2", "Engine v2", "Acts on conditions: a level reached, a price change, the sun falling short. Its settings come as profiles, below."),
        ...(!(this._v2 && this._v2.profiles) && ((this._v2 && Array.isArray(this._v2.engines) && this._v2.engines.includes("v2_1")) || cur === "v2_1")
          ? [opt("v2_1", "Engine 2.1 beta", "Engine v2 following its own plan, with a smooth cost keeping the battery off the very top and bottom. Beta.")] : [])));
    if (this._enginePending && this._enginePending !== cur) {
      const c = engineConfirm(cur, this._enginePending);
      box.append(el("div", { class: "engineconfirm" }, el("p", {}, el("b", {}, c.title), " ", c.text),
        el("div", { class: "btns" },
          el("button", { class: "primary", disabled: this._readOnly || this._saving, onclick: () => this._switchEngine(this._enginePending) }, c.confirm),
          el("button", { onclick: () => { this._enginePending = null; this._renderEngineBox(); } }, c.cancel))));
    }
    if (cur === "v2" && this._v2 && this._v2.profiles) box.append(this._profileView());
  }

  _profileSig() { return JSON.stringify([this._draft && this._draft.v2_profile, this._draft && this._draft.v2_profiles, this._profilePending, profileChanges(this._v2, (this._draft || {}).engine_v2)]); }

  /** The settings profile: which one is in use, whether you have changed it, and loading, saving and deleting. */
  _profileView() {
    const cat = this._v2, d = this._draft, saved = d.v2_profiles || {}, active = d.v2_profile;
    const names = profileList(cat, saved);
    const changed = profileChanges(cat, d.engine_v2);
    const busy = this._readOnly || this._saving;
    const pick = el("select", { disabled: busy, onchange: (ev) => { this._profilePending = ev.target.value === active ? null : { kind: "load", name: ev.target.value }; this._renderEngineBox(); } });
    names.forEach((n) => pick.append(el("option", { value: n.name }, n.builtin ? `${n.name} (built in)` : n.name)));
    pick.value = this._profilePending && this._profilePending.kind === "load" ? this._profilePending.name : active;
    const note = (names.find((n) => n.name === active) || {}).note;
    const isSaved = !!saved[active];
    const btn = (label, kind, extra) => el("button", Object.assign({ disabled: busy, onclick: () => { this._profilePending = { kind }; this._renderEngineBox(); } }, extra || {}), label);
    const row = el("div", { class: "btns" },
      isSaved && changed.length ? btn(`Save changes to “${active}”`, "update") : null,
      changed.length ? btn("Save as a new profile…", "new") : null,
      changed.length ? btn(`Revert to “${active}”`, "load", { onclick: () => { this._profilePending = { kind: "load", name: active }; this._renderEngineBox(); } }) : null,
      isSaved ? btn(`Delete “${active}”`, "delete") : null);
    const out = el("div", { class: "profilebox" },
      el("div", { class: "head" }, el("span", { class: "label" }, "Settings profile")),
      el("div", { class: "row" }, pick, el("span", { class: "desc" }, changed.length ? `Changed from “${active}”: ${changed.length} setting${changed.length === 1 ? "" : "s"}.` : (note || "Your saved profile."))),
      row);
    const p = this._profilePending;
    if (p) {
      let text, confirm, name = null, input = null;
      if (p.kind === "load") {
        text = `Loading “${p.name}” replaces the engine's tuning settings with the profile's. ${changed.length ? "Your changes since you loaded this profile are dropped (save them as a profile first to keep them). " : ""}Your reserve, the smart slot odds and what the engine may do stay as they are. Other unsaved edits on this page stay unsaved.`;
        confirm = `Load “${p.name}”`;
      } else if (p.kind === "delete") {
        text = `Delete the saved profile “${active}”? The engine goes back to the built-in defaults profile and keeps the changes you made on top.`;
        confirm = `Delete “${active}”`;
      } else if (p.kind === "update") {
        text = `Replace the saved profile “${active}” with its values plus your changes.`;
        confirm = `Save changes to “${active}”`;
      } else {
        input = el("input", { type: "text", placeholder: "Profile name", maxlength: String(cat.profiles.max_name || 30), value: p.text || "", oninput: (ev) => { p.text = ev.target.value; } });
        text = `Saves the values in use (“${active}” plus your changes) as a new profile and switches to it. Up to ${cat.profiles.max_saved || 10} profiles can be saved.`;
        confirm = "Save profile";
      }
      const go = () => {
        let fields;
        if (p.kind === "load") fields = profileLoadFields(cat, saved, d.engine_v2, p.name);
        else if (p.kind === "delete") fields = profileDeleteFields(cat, saved, active, d.engine_v2);
        else fields = profileSaveFields(cat, saved, active, d.engine_v2, p.kind === "update" ? active : (p.text || ""));
        if (fields.error) { this._setBanner("error", fields.error); return; }
        this._applyProfile(fields, p.kind === "load" ? `Loading “${p.name}”` : p.kind === "delete" ? "Deleting the profile" : "Saving the profile");
      };
      out.append(el("div", { class: "engineconfirm" }, el("p", {}, text), input,
        el("div", { class: "btns" }, el("button", { class: "primary", disabled: busy, onclick: go }, confirm),
          el("button", { onclick: () => { this._profilePending = null; this._renderEngineBox(); } }, "Cancel"))));
    }
    return out;
  }

  /** Sends the saved configuration with only the profile fields changed (other edits on this page stay unsaved drafts). */
  async _applyProfile(fields, what) {
    if (this._readOnly || this._saving) return;
    const base = this._baseDraft(this._saved || {});
    base.v2_profile = fields.v2_profile;
    base.v2_profiles = fields.v2_profiles;
    base.engine_v2 = fields.engine_v2;
    this._profilePending = null;
    this._saving = true;
    this._renderEngineBox();
    try {
      await this._hass.callWS({ type: "fire_event", event_type: SAVE_EVENT, event_data: { config: buildConfig(base) } });
      this._setBanner("info", `${what}: sent to PowerEngine; waiting for it to check and save…`);
      setTimeout(() => { if (this._saving) { this._saving = false; this._setBanner("info", SAVE_NO_REPLY); this._renderEngineBox(); this._refresh(); } }, SAVE_WAIT_MS);
    } catch (e) {
      this._saving = false;
      this._setBanner("error", `Could not send: ${e.message || e}. Saving needs an admin user.`);
      this._renderEngineBox();
    }
    this._refresh();
  }

  /** Sends the saved configuration with only the engine changed (other edits on this page stay unsaved drafts). */
  async _switchEngine(to) {
    if (this._readOnly || this._saving) return;
    const saved = this._saved || {};
    const base = this._baseDraft(saved);
    base.system.engine = to;
    this._enginePending = null;
    this._draft.system.engine = to;
    this._saving = true;
    this._renderEngineBox();
    try {
      await this._hass.callWS({ type: "fire_event", event_type: SAVE_EVENT, event_data: { config: buildConfig(base) } });
      this._setBanner("info", `Switching to ${engineName(to)}: sent to PowerEngine; waiting for it to check and save…`);
      setTimeout(() => { if (this._saving) { this._saving = false; this._setBanner("info", SAVE_NO_REPLY); this._renderEngineBox(); this._refresh(); } }, SAVE_WAIT_MS);
    } catch (e) {
      this._saving = false;
      this._draft.system.engine = engineInUse(this._hass.states, saved);
      this._setBanner("error", `Could not send: ${e.message || e}. Saving needs an admin user.`);
      this._renderEngineBox();
    }
    this._refresh();
  }

  /** The saved configuration as a draft (what the page is compared with, and what a switch sends). */
  _baseDraft(saved) {
    const base = initialDraft(saved, [], [], this._settings).draft;
    if (this._siteSaved) base.site = this._siteSaved; else delete base.site;
    base.devices = deviceDraft(base.devices);
    base.free_power_loads = freeLoadDraft(base.free_power_loads);
    withWhatsapp(base);
    withRouter(base);
    if (this._v2) { base.engine_v2 = Object.assign({}, saved.engine_v2 || {}); base.system.engine = uiEngine(this._v2, engineInUse(this._hass.states, saved)); Object.assign(base, profileDraft(this._v2, saved)); }
    else { delete base.engine_v2; delete base.v2_profile; delete base.v2_profiles; }
    return base;
  }

  /** The engine v2 settings, from the app's catalogue (sensor.pe_diag_v2_settings): its sections, then each setting. */
  _renderV2Sections(section, track, sub) {
    const cat = this._v2 || {};
    const byKey = Object.fromEntries((cat.settings || []).map((x) => [x.key, x]));
    const listed = new Set();
    const sections = (cat.sections || []).map((sec) => ({ key: sec.key, label: sec.label, keys: (sec.keys || []).filter((k) => byKey[k] && !listed.has(k) && listed.add(k)) }));
    const rest = (cat.settings || []).map((x) => x.key).filter((k) => !listed.has(k));
    if (rest.length) sections.push({ key: "more", label: "More", keys: rest });
    sections.forEach((sec) => {
      if (!sec.keys.length) return;
      const body = section(`v2_${sec.key}`, T(sec.label));
      sec.keys.forEach((k) => body.append(track(this._v2Row(byKey[k], `v2_${sec.key}`), "setting", `${byKey[k].label} ${byKey[k].help} ${k} engine v2`)));
      const readout = (fn) => { const box = el("div", { class: "readline" }); body.append(box); this._v2Readouts.push({ box, fn }); };
      if (sec.key === "range") readout(() => comfortReadout(this._v2Diag(), v2Values(this._v2, this._draft.engine_v2)));
      if (sec.key === "range") readout(() => floorsReadout(this._draft.safety, v2Values(this._v2, this._draft.engine_v2), inUseFor(this._hass, "battery_floor_soc")));
      if (sec.key === "forecast") readout(() => weightsReadout(this._v2Diag()));
    });
  }

  _v2Diag() { return v2Attrs(this._hass.states, V2_DIAG); }

  _v2Row(st, section) {
    const cur = () => (this._draft.engine_v2[st.key] !== undefined ? this._draft.engine_v2[st.key] : (this._v2.values || {})[st.key]);
    const set = (v) => {
      const inSaved = (this._saved.engine_v2 || {})[st.key] !== undefined;
      if (!inSaved && v2Same(v, (this._v2.values || {})[st.key])) delete this._draft.engine_v2[st.key];   // back to what is in use: leave it unset
      else this._draft.engine_v2[st.key] = v;
      this._refresh();
    };
    const label = T(st.label), help = T(st.help || "");
    const problem = el("div", { class: "problem" });
    this._v2Rows.push({ st, problem, section });
    if (st.kind === "bool") {
      const cb = el("input", { type: "checkbox", onchange: (ev) => set(ev.target.checked) });
      cb.checked = !!asBool(cur());
      return el("div", { class: "row" }, el("label", { class: "head" }, cb, el("span", { class: "label" }, label)), el("div", { class: "desc" }, help), problem);
    }
    let input;
    if (st.kind === "choice") {
      input = el("select", { onchange: (ev) => set(ev.target.value) });
      (st.options || []).forEach((o) => input.append(el("option", { value: o }, capFirst(String(o)))));
      input.value = String(cur());
    } else {
      input = el("input", { type: "number", step: st.kind === "int" ? "1" : "any", min: st.min, max: st.max, value: cur(), onchange: (ev) => set(ev.target.value) });
    }
    return el("div", { class: "row" },
      el("div", { class: "head" }, el("span", { class: "label" }, label), el("span", { class: "badge" }, `default ${st.default}${st.unit ? " " + st.unit : ""}`)),
      el("div", { class: "desc" }, help), el("div", { class: "ctl" }, input, el("span", { class: "muted" }, st.kind === "choice" ? "" : (st.unit || ""))), problem);
  }

  /** Search and filter chips: show matching rows only, opening their sections; restore when cleared. */
  _applyFilter() {
    const q = (this._query || "").trim();
    const f = this._filter || "all";
    const active = !!q || f !== "all";
    const shown = {};
    (this._items || []).forEach((it) => {
      const n = it.node;
      const kindOk = f === "all" || (f === "attention" && n.classList.contains("req-bad"))
        || (f === "req" && (it.kind === "req" || it.kind === "cond")) || (f === "opt" && it.kind === "opt");
      const ok = kindOk && (!q || matchesSearch(`${it.text} ${n.dataset.entity || ""}`, q));
      n.style.display = ok ? "" : "none";
      if (ok) shown[it.section] = (shown[it.section] || 0) + 1;
    });
    this._filtering = true;
    Object.entries(this._sections || {}).forEach(([key, s]) => {
      s.details.style.display = !active || shown[key] ? "" : "none";
      s.body.querySelectorAll("h4.sub").forEach((h) => { h.style.display = active ? "none" : ""; });
      if (active) s.details.open = !!shown[key];
      else s.details.open = this._openSections().has(key) || !!s.problems;
    });
    Object.entries(this._groups || {}).forEach(([key, g]) => {
      const any = [...g.body.querySelectorAll("details.section")].some((d) => d.style.display !== "none");
      g.wrap.style.display = !active || any ? "" : "none";
      if (active) g.wrap.open = any;
      else g.wrap.open = groupOpen(this._config, g.wrap.classList.contains("dim"), this._openSections().has(`closed:${key}`),
        Object.values(this._sections).some((x) => x.problems && g.body.contains(x.details)));
    });
    this._filtering = false;
    if (this._noMatch) this._noMatch.style.display = active && !Object.keys(shown).length ? "" : "none";
  }

  _jumpToProblem() {
    const first = (this._items || []).find((it) => it.node.classList.contains("req-bad") && !it.node.closest(".off-page"));
    if (!first) return;
    const s = this._sections[first.section];
    if (s) this._openWithGroup(s.details);
    first.node.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  _overnightRow() {
    const view = overnightReadout(this._hass.states["sensor.pe_diag_overnight"]);
    if (!view) return null;
    return el("div", { class: "row plain" },
      view.lines.map((l) => el("div", { class: "desc" }, el("strong", {}, `${l.label}: `), l.text)),
      view.notes.map((n) => el("div", { class: "muted" }, n)));
  }

  _otherEffective() {
    const sys = (this._draft && this._draft.system) || {};
    return effectiveOtherController(otherControllerValue(this._hass && this._hass.states), sys.other_controller);
  }

  _choiceRow(st) {
    const sel = el("select", { onchange: (ev) => {
      this._draft.system[st.key] = ev.target.value;
      if (st.key === "other_controller") this._build(); else this._refresh();
    } });
    const undecided = st.key === "other_controller" && this._draft.system[st.key] === undefined;
    if (undecided) sel.append(el("option", { value: "" }, "Choose…"));
    st.options.forEach(([value, label]) => sel.append(el("option", { value }, label)));
    sel.value = undecided ? "" : this._draft.system[st.key] !== undefined ? this._draft.system[st.key] : st.default;
    return el("div", { class: "row" },
      el("div", { class: "head" }, el("span", { class: "label" }, st.label)),
      el("div", { class: "desc" }, st.help), el("div", { class: "ctl" }, sel));
  }

  _settingRow(st) {
    const input = el("input", { type: "number", step: "any", min: st.min, max: st.max, value: this._draft.safety[st.key],
      onchange: (ev) => { this._draft.safety[st.key] = ev.target.value; this._refresh(); } });
    const problem = el("div", { class: "problem" });
    this._settingRows.push({ st, problem, section: this._currentSection });
    const use = el("div", { class: "readline" });                 // what the plan really uses, where it can differ from this
    (this._useRows = this._useRows || []).push({ box: use, key: st.key });
    return el("div", { class: "row" },
      el("div", { class: "head" }, el("span", { class: "label" }, st.label), el("span", { class: "badge" }, `default ${st.default}${st.unit ? " " + st.unit : ""}`)),
      el("div", { class: "desc" }, st.help), use,
      el("div", { class: "ctl" }, input, el("span", { class: "muted" }, st.unit || "")), problem);
  }

  _openSections() {
    if (!this._open) {
      try { this._open = new Set(JSON.parse(window.localStorage.getItem("powerengine-config-open") || "[]")); } catch (e) { this._open = new Set(); }
    }
    return this._open;
  }

  _rememberOpen(key, open) {
    const s = this._openSections();
    if (open) s.add(key); else s.delete(key);
    try { window.localStorage.setItem("powerengine-config-open", JSON.stringify([...s])); } catch (e) { /* private mode */ }
  }

  _toggleAll(open) {
    Object.entries(this._sections || {}).forEach(([key, s]) => { s.details.open = open; this._rememberOpen(key, open); });
    // (on a one-part settings page the group has no heading to reopen it with, so only its sections close)
    if (!(this._config && this._config.show)) Object.entries(this._groups || {}).forEach(([key, g]) => { g.wrap.open = open; this._rememberOpen(`closed:${key}`, !open); });
  }

  /** Open a section and the group (Your house, Engine v1 or v2 settings) it sits in. */
  _openWithGroup(details) {
    details.open = true;
    const g = details.closest("details.group");
    if (g) g.open = true;
  }

  _badge(role) {
    if (role.required === "yes") return el("span", { class: "badge req" }, "Required");
    if (role.required === "no") return el("span", { class: "badge" }, "Optional");
    const f = { grid_events: "grid_events", free_power: "free_power_days" }[role.required];
    const label = T((FEATURES.find((x) => x[0] === f) || [0, role.required])[1]);
    return el("span", { class: "badge" }, `Needed for ${label}`);
  }

  /** The pre-filled suggestion for an unmapped role (entity id), or "". */
  _suggestion(role) {
    const cur = this._draft.inputs[role.key];
    if (cur && (cur.entity || cur.value !== undefined) || role.kind === "static") return "";
    return suggestEntity(role, Object.keys(this._hass.states));
  }

  _useSuggestions(roles) {
    roles.forEach((r) => { const id = this._suggestion(r); if (id) this._draft.inputs[r.key] = { entity: id }; });
    this._build();                                        // redraw with the new values (open sections are kept)
  }

  _roleRow(role) {
    const spec = () => this._draft.inputs[role.key];
    const set = (v) => { if (v) this._draft.inputs[role.key] = v; else delete this._draft.inputs[role.key]; this._refresh(); };
    const row = el("div", { class: "row" });
    const badgeBox = el("span", {});
    const item = { node: row, kind: "opt", text: `${role.label} ${role.description} ${role.key}`.toLowerCase(),
      section: this._currentSection };
    (this._items = this._items || []).push(item);
    row.append(el("div", { class: "head" }, el("span", { class: "label" }, role.label), badgeBox));
    row.append(el("div", { class: "desc" }, role.description));
    const ctl = el("div", { class: "ctl" });
    const cur = spec() || {};
    const isStatic = role.kind === "static" || (role.static_ok && cur.value !== undefined);

    const staticInput = el("input", { type: "number", step: "any", value: cur.value !== undefined ? cur.value : "", onchange: (ev) => {
      const prev = spec() || {};
      set(ev.target.value === "" ? null : Object.assign({ value: ev.target.value }, typeof prev.use_measured === "boolean" ? { use_measured: prev.use_measured } : {}));
    } });
    const unit = el("span", { class: "muted" }, role.static_unit || "");
    const entityBox = el("span", { style: "display:contents" }, this._entityInput(cur.entity, role.domains || ["sensor"], (v) => {
      const prev = spec() || {};
      set(v ? Object.assign({ entity: v }, prev.invert ? { invert: true } : {}) : null);
    }, role.label));

    if (role.kind === "static") {
      ctl.append(staticInput, unit);
    } else if (role.static_ok) {
      const modeSel = el("select", { onchange: (ev) => {
        if (ev.target.value === "fixed") { set(null); staticInput.value = ""; } else set(null);
        showMode(ev.target.value);
      } }, el("option", { value: "entity" }, "Entity"), el("option", { value: "fixed" }, "Fixed value"));
      modeSel.value = isStatic ? "fixed" : "entity";
      const showMode = (m) => { entityBox.style.display = m === "entity" ? "contents" : "none"; staticInput.style.display = unit.style.display = m === "fixed" ? "" : "none"; };
      ctl.append(modeSel, entityBox, staticInput, unit);
      showMode(modeSel.value);
    } else {
      ctl.append(entityBox);
    }

    if (role.measurable) {
      // PowerEngine measures this (e.g. usable capacity); ticked = use the measured figure once there is one
      const cb = el("input", { type: "checkbox", onchange: (ev) => {
        const s = spec();
        if (s && s.value !== undefined) s.use_measured = ev.target.checked;
        else {                                   // no figure entered yet: keep the default alongside the choice
          set({ value: role.suggest_static, use_measured: ev.target.checked });
          staticInput.value = role.suggest_static;
        }
        this._refresh();
      } });
      cb.checked = cur.use_measured !== false;
      ctl.append(el("label", { title: "Once PowerEngine has measured it (Health tab), use the measured figure instead of this one" }, cb, " Use measured ",
        el("span", { class: "muted" }, measuredText(this._hass, role.key))));
    }

    let invertCb = null;
    if (role.signed) {
      invertCb = el("input", { type: "checkbox", onchange: (ev) => { const s = spec(); if (s && s.entity) { s.invert = ev.target.checked; if (!s.invert) delete s.invert; this._refresh(); } } });
      invertCb.checked = !!cur.invert;
      ctl.append(el("label", {}, invertCb, " Invert"));
    }
    row.append(ctl);
    const hint = this._suggestion(role);
    if (hint && !this._readOnly) {
      row.append(el("div", { class: "suggest" }, "Suggested: ",
        el("button", { class: "link", onclick: () => this._useSuggestions([role]) }, hint)));
    }
    let signNote = null;
    if (role.signed) {
      const w = parseSignNote(role.sign_note);
      signNote = el("div", { class: "sign" }, `PowerEngine expects: + = ${w.pos}, − = ${w.neg}. Tick Invert if your entity reports it the other way round.`);
      row.append(signNote);
    }
    const live = el("div", { class: "live" });
    const problem = el("div", { class: "problem" });
    const status = el("div", { class: "status" });
    row.append(live, problem, status);
    this._rows.push({ role, spec, live, problem, status, section: this._currentSection, badgeBox, signNote, invertCb, row, item });
    return row;
  }

  _refresh() {
    if (!this._built && !this._rows.length) return;
    const states = this._hass.states;
    this._updateNotifyLog();
    const mapping = states[MAPPING_SENSOR];
    const checks = ((mapping && mapping.attributes) || {}).checks || {};
    const saved = ((mapping && mapping.attributes) || {}).config || {};
    const savedInputs = saved.inputs || {};
    if (this._site) {                                       // the app's published site moves after Apply to System: follow it
      const info = siteInfo(((states[VERSION_SENSOR] || {}).attributes));
      if (info) { this._site = info; this._siteSaved = siteFromSelection(info.site); this._draft.site = Object.assign({}, this._siteSaved); }
    }
    // equipment is changed in Your system, not here: when the saved plants, devices or inputs move, the draft follows
    if (mapping && mapping.attributes && mapping.attributes.config && JSON.stringify(saved) !== JSON.stringify(this._saved)) {
      const next = overlayEquipment(this._draft, this._saved, saved, true);
      this._saved = saved;
      if (JSON.stringify(next) !== JSON.stringify(this._draft)) { this._draft = next; this._build(); return; }
    }
    let blocking = 0;
    const secs = this._sections || {};
    Object.values(secs).forEach((s) => { s.problems = 0; s.unsaved = 0; s.req = 0; s.reqOk = 0; s.opt = 0; s.cond = 0; s.condOk = 0; });
    let reqBad = 0;
    const tally = (key, field) => { if (key && secs[key]) secs[key][field]++; };
    // separate charging/discharging sensors replace an unsigned battery power sensor (and become required)
    const pair = BATTERY_PAIR.every((k) => (this._draft.inputs[k] || {}).entity);
    this._rows.forEach(({ role: baseRole, spec, live, problem, status, section, badgeBox, signNote, invertCb, row, item }) => {
      const s = spec();
      const idle = firmwareUnused(checks[baseRole.key]);
      const need = idle ? { level: "unused", badge: "Not used" } : roleNeed(baseRole, this._draft, pair, this._otherEffective());
      const role = Object.assign({}, effectiveRole(baseRole, pair), need.level === "req" ? { required: "yes" } : {});
      const unused = need.level === "unused";
      badgeBox.replaceChildren(el("span", { class: `badge ${need.level}` }, need.badge));
      if (item) item.kind = need.level === "unused" ? "opt" : need.level;
      if (row) row.dataset.entity = (s && s.entity) || "";
      if (signNote) signNote.style.display = unused ? "none" : "";
      if (invertCb) invertCb.parentElement.style.display = unused ? "none" : "";
      if (unused) {
        live.textContent = idle ? `${checks[baseRole.key].message}.`
          : "Not used: Battery charging power and Battery discharging power are mapped, so PowerEngine uses those.";
        problem.textContent = "";
        status.textContent = "";
        if (row) row.className = "row unused";
        return;
      }
      const st = s && s.entity ? states[s.entity] : null;
      const r = readout(role, s, st, undefined, inUseFor(this._hass, role.key));
      live.textContent = "";
      if (r.text) live.append(nowText(r));
      if (r.readsAs) live.append(el("span", { class: "reads" }, `(${r.readsAs})`));
      const p = role.required === "yes" || s ? instantProblem(role, s, st) : "";
      problem.textContent = p;
      if (p && (s && (s.value !== undefined || /bump|boost/.test(s.entity || "")))) blocking++;
      const same = JSON.stringify(savedInputs[role.key] || null) === JSON.stringify(s ? JSON.parse(JSON.stringify(buildConfig({ inputs: { [role.key]: s }, features: {}, operation: {} }).inputs[role.key] || null)) : null);
      const c = checks[role.key];
      status.className = "status";
      if (!same) status.textContent = "Unsaved change";
      else if (c) { status.textContent = `PowerEngine check: ${c.message}`; if (c.status === "ok") status.className = "status ok"; }
      else status.textContent = "";
      const bad = !!p || (c && same && c.status !== "ok" && c.status !== "unmapped");
      if (bad) tally(section, "problems");
      if (!same) tally(section, "unsaved");
      const mapped = !!(s && (s.entity || s.value !== undefined));
      if (need.level === "req") { tally(section, "req"); if (mapped && !bad) tally(section, "reqOk"); else reqBad++; }
      else if (need.level === "cond") { tally(section, "cond"); if (mapped && !bad) tally(section, "condOk"); }
      else tally(section, "opt");
      if (row) row.dataset.kind = item ? item.kind : "";
      if (row) row.className = `row ${need.level === "req" ? (mapped && !bad ? "req-ok" : "req-bad")
        : need.level === "cond" ? (bad ? "req-bad" : "cond") : (bad ? "req-bad" : "opt")}`;
    });
    const savedSafety = saved.safety || {};
    (this._settingRows || []).forEach(({ st, problem, section }) => {
      const p = settingProblem(st, this._draft.safety[st.key]);
      problem.textContent = p;
      if (p) { blocking++; tally(section, "problems"); }
      const was = savedSafety[st.key] !== undefined ? savedSafety[st.key] : st.default;
      if (Number(this._draft.safety[st.key]) !== Number(was)) tally(section, "unsaved");
    });
    (this._useRows || []).forEach(({ box, key }) => { const u = inUseFor(this._hass, key); box.textContent = u ? u.text : ""; box.style.display = u ? "" : "none"; });
    if (this._v2) {                                         // engine v2 settings and the engine choice
      const savedV2 = saved.engine_v2 || {};
      const vals = v2Values(this._v2, this._draft.engine_v2);
      const contra = v2Contradictions(vals);
      (this._v2Rows || []).forEach(({ st, problem, section }) => {
        const p = v2Problem(st, vals[st.key]) || contra[st.key] || "";
        problem.textContent = p;
        if (p) { blocking++; tally(section, "problems"); }
        const was = savedV2[st.key] !== undefined ? savedV2[st.key] : (this._v2.values || {})[st.key];
        if (!v2Same(vals[st.key], was)) tally(section, "unsaved");
      });
      (this._v2Readouts || []).forEach(({ box, fn }) => { const t = fn(); box.textContent = t || ""; box.style.display = t ? "" : "none"; });
      const eng = uiEngine(this._v2, engineInUse(states, saved));
      if (eng !== this._engine) { this._engine = eng; this._draft.system.engine = eng; }
      const g = this._groups || {};
      if (g.v1 && g.v2) {
        // the engine in use shows its settings as normal; the other is greyed out and folded away, still there to
        // change (v1's planning settings still shape its comparison plan and the simulators)
        ["v1", "v2"].forEach((k) => {
          const on = this._engine === k;
          g[k].wrap.classList.toggle("dim", !on);
          g[k].chip.textContent = on ? "in use" : "not in use: can be set now";
          g[k].chip.className = `groupchip${on ? " on" : ""}`;
          if (g[k].was !== on) {                           // the engine changed (or the page was just built)
            g[k].was = on;
            g[k].wrap.open = on && !this._openSections().has(`closed:${k}`);
          }
        });
      }
      const sig = [this._engine, this._enginePending, this._saving, this._readOnly, this._profileSig()].join("|");
      if (sig !== this._engineSig) { this._engineSig = sig; this._renderEngineBox(); }
    }
    Object.values(secs).forEach((s) => {
      const parts = [];
      if (s.problems) parts.push(`${s.problems} to check`);
      if (s.req) parts.push(s.reqOk === s.req ? `${s.req} required ✓` : `${s.reqOk} of ${s.req} required set`);
      if (s.cond) parts.push(s.condOk === s.cond ? `${s.cond} for going live ✓` : `${s.cond - s.condOk} of ${s.cond} for going live not set`);
      if (s.opt) parts.push(`${s.opt} optional`);
      if (s.unsaved) parts.push(`${s.unsaved} unsaved`);
      const off = s.main && !this._draft.features[s.main];
      if (off) parts.unshift("off");
      s.count.textContent = parts.join(" · ");
      s.count.className = s.problems || s.reqOk < s.req ? "count bad" : (s.req && !off ? "count good" : "count");
      s.details.classList.toggle("off", !!off);
      if (s.offNote) s.offNote.style.display = off ? "" : "none";
    });
    if (this._summary) {
      // a settings page of the new dashboard speaks only for what it shows
      const part = !!(this._config && this._config.show);
      const bad = part ? (this._items || []).filter((it) => it.node.classList.contains("req-bad") && !it.node.closest(".off-page")).length : reqBad;
      this._summary.textContent = bad ? `⚠ ${bad} required input${bad === 1 ? " needs" : "s need"} attention: show` : `✓ All required inputs${part ? " here" : ""} are set`;
      this._summary.className = bad ? "summary bad" : "summary good";
    }
    if (this._filter === "attention" || this._query) this._applyFilter();
    const base = this._baseDraft(saved);
    const dirty = JSON.stringify(buildConfig(this._draft)) !== JSON.stringify(buildConfig(base));
    if (this._saveBtn) {
      this._saveBtn.disabled = this._readOnly || blocking > 0 || this._saving || !dirty;
      this._saveBtn.textContent = this._saving ? "Saving…" : "Save";
    }
    if (this._resetBtn) this._resetBtn.disabled = this._readOnly || !dirty || this._saving;
  }

  _setBanner(kind, text) {
    if (!this._banner) return;
    this._banner.className = `banner ${kind}`;
    this._banner.textContent = text;
  }

  async _save() {
    const problem = this._draft.notifications && this._draft.notifications.channels ? routerProblem(this._draft.notifications) : "";
    if (problem) { this._setBanner("error", `Not saved: ${problem}`); return; }
    this._saving = true;
    this._refresh();
    try {
      await this._hass.callWS({ type: "fire_event", event_type: SAVE_EVENT, event_data: { config: buildConfig(this._draft) } });
      this._setBanner("info", "Sent to PowerEngine; waiting for it to check and save…");
      setTimeout(() => { if (this._saving) { this._saving = false; this._setBanner("info", SAVE_NO_REPLY); this._refresh(); } }, SAVE_WAIT_MS);
    } catch (e) {
      this._saving = false;
      this._setBanner("error", `Could not send: ${e.message || e}. Saving needs an admin user.`);
      this._refresh();
    }
  }
}

/* ------------------------------------------------------------ toggle card
 * A small, discreet header row for PowerEngine dashboards: an optional title on the left and a compact switch
 * on the right. No card box unless `boxed`. Used for the Costs tab's number alignment.
 *   type: custom:powerengine-toggle-card
 *   title: Costs
 *   entity: switch.pe_ui_right_align
 *   name: Alignment
 *   icon_on: mdi:format-align-right     (optional)
 *   icon_off: mdi:format-align-left     (optional)
 */
class PowerEngineToggleCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    if (!config || !config.entity) throw new Error("entity is required");
    this._config = config;
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  getCardSize() { return 1; }

  getGridOptions() { return { columns: "full", rows: 1, min_rows: 1 }; }

  _render() {
    if (!this.shadowRoot || !this._config) return;
    const c = this._config;
    const st = this._hass && this._hass.states[c.entity];
    const on = !!st && st.state === "on";
    const icon = on ? (c.icon_on || "mdi:format-align-right") : (c.icon_off || "mdi:format-align-left");
    if (!this._built) {
      this.shadowRoot.innerHTML = `
        <style>
          :host { display: block; }
          .bar { display: flex; align-items: center; justify-content: space-between; min-height: 40px; }
          .title { font-size: var(--ha-font-size-xl, 1.3em); color: var(--primary-text-color); }
          .ctl { display: inline-flex; align-items: center; gap: 6px; padding: 2px 4px 2px 8px; border-radius: 16px;
                 color: var(--secondary-text-color); font-size: .9em; cursor: pointer; user-select: none; }
          .ctl:hover { background: var(--secondary-background-color); }
          ha-card { display: block; padding: 6px 12px 6px 16px; }
          ha-card .title { font-size: 16px; font-weight: 600; }
          ha-icon { --mdc-icon-size: 18px; }
          .tools { display: inline-flex; gap: 14px; font-size: .85em; margin-right: auto; }
          .tools button { font: inherit; background: none; border: 0; padding: 0 2px; min-height: 44px; cursor: pointer; color: var(--primary-color); }
          .sw { position: relative; width: 30px; height: 16px; border-radius: 8px; background: var(--disabled-color, #bdbdbd);
                transition: background .15s; flex: none; }
          .sw::after { content: ""; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%;
                       background: #fff; transition: left .15s; }
          .sw.on { background: var(--primary-color); }
          .sw.on::after { left: 16px; }
        </style>
        ${c.boxed ? "<ha-card>" : ""}<div class="bar"><span class="title"></span>${c.tools ? '<span class="tools"><button data-open="1">Expand all</button><button data-open="0">Collapse all</button></span>' : ""}
          <span class="ctl" role="switch" tabindex="0"><ha-icon></ha-icon><span class="name"></span><span class="sw"></span></span>
        </div>${c.boxed ? "</ha-card>" : ""}`;
      this.shadowRoot.querySelectorAll(".tools button").forEach((b) => b.addEventListener("click", () =>
        window.dispatchEvent(new CustomEvent(SECTIONS_EVENT, { detail: { open: b.dataset.open === "1" } }))));
      const ctl = this.shadowRoot.querySelector(".ctl");
      const toggle = () => {
        if (!this._hass) return;
        const cur = this._hass.states[this._config.entity];
        const svc = cur && cur.state === "on" ? "turn_off" : "turn_on";
        this._hass.callService(this._config.entity.split(".")[0], svc, { entity_id: this._config.entity });
      };
      ctl.addEventListener("click", toggle);
      ctl.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); } });
      this._built = true;
    }
    this.shadowRoot.querySelector(".title").textContent = c.title || "";
    this.shadowRoot.querySelector(".name").textContent = c.name || "";
    this.shadowRoot.querySelector("ha-icon").setAttribute("icon", icon);
    const sw = this.shadowRoot.querySelector(".sw");
    sw.className = on ? "sw on" : "sw";
    const ctl = this.shadowRoot.querySelector(".ctl");
    ctl.setAttribute("aria-checked", on ? "true" : "false");
    ctl.title = st ? `${c.name || c.entity}: ${on ? "on" : "off"}` : `${c.entity} not found`;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-toggle-card")) {
  customElements.define("powerengine-toggle-card", PowerEngineToggleCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-toggle-card", name: "PowerEngine toggle", description: "A discreet title + switch row." });
}

// --- Other battery controller ----------------------------------------------------------------------------------
// The app publishes `other_controller` on sensor.pe_diag_version: none | other | unset. Older apps publish nothing,
// so the guards are shown as before.
const OTHER_CONTROLLERS = ["none", "other"];
const GUARD_ROLES = ["guard_read_only", "guard_off_1", "guard_off_2"];
const OTHER_UNSET_PROMPT = "Choose whether another battery controller is installed. PowerEngine won't go Active until you do.";

/** The published value (null for an older app that doesn't publish it). */
function otherControllerValue(states) {
  const a = (((states || {})[VERSION_SENSOR] || {}).attributes) || {};
  return typeof a.other_controller === "string" ? a.other_controller : null;
}

/** The value in force for the config page: what the owner has picked in the form (if different from what's saved),
 *  else what the app reports (the draft holds no value while it is unset). null = older app (behave as before). */
function effectiveOtherController(published, draftValue) {
  if (published === null || published === undefined) return null;
  if (OTHER_CONTROLLERS.includes(draftValue)) return draftValue;
  return published;
}

/** Which guard roles the Inverter control topic shows for a value. */
function guardRolesShown(value) {
  return value === null || value === undefined || value === "other" ? GUARD_ROLES.slice() : [];
}

/** The prompt above the choice (empty unless the owner hasn't chosen yet). */
function otherControllerPrompt(value) { return value === "unset" ? OTHER_UNSET_PROMPT : ""; }

/** The first step of the Tests card's checklist. */
function testsPauseHint() {
  return "Turn on <b>Pause control</b> on the Monitoring page. Tests are refused while PowerEngine is in control.";
}

// --- Supervised tests (the Tests page) ---------------------------------------------------------------------
// Admin only (HA only lets admins fire events). Each test writes to the inverter for a few minutes while someone
// watches, records what the battery did, then hands the inverter back to Self-Use. The app refuses unless the
// guards for another controller are safe and PowerEngine isn't in control.
const TEST_EVENT = "pe_test_write";
const TEST_ENTITY = "sensor.pe_diag_test_write";
// The inverter's control entities, as the engine published which ones it drives (no entity names in the card):
// {remote_control: {rc_mode, rc_charge_power, rc_discharge_power}, windows: [entity ids]}.
const CONTROL_ENTITIES_SENSOR = "sensor.pe_diag_control_entities";
function controlEntities(states) {
  const a = ((states || {})[CONTROL_ENTITIES_SENSOR] || {}).attributes || {};
  return { remote: a.remote_control && typeof a.remote_control === "object" ? a.remote_control : {},
    windows: Array.isArray(a.windows) ? a.windows : [] };
}
const SCREEN = "On the inverter screen watch the battery reading (power or current, and whether it is charging or " +
  "discharging) and the grid reading. If the screen is slow to update, the <<inverter>> app's live view or the readings " +
  "below show the same thing.";
const TESTS = [
  { key: "hold", group: "timed", label: "Hold (0 A charge window)", minutes: 5, power: false,
    what: "Opens a timed charge window with 0 A, which should stop the battery charging or discharging.",
    watch: "Battery near 0 W (neither charging nor discharging); the house runs from the grid (and any solar).",
    checks: "The window settings read back from the inverter; battery power is logged every minute." },
  { key: "charge", group: "timed", label: "Grid charge (timed window)", minutes: 5, power: true,
    what: "Opens a timed charge window: the battery charges from the grid at the chosen power (or the maximum).",
    watch: "Battery charging at about the chosen power; grid import goes up by the same amount.",
    checks: "The window settings read back; battery power is logged every minute." },
  { key: "discharge", group: "timed", label: "Force discharge (timed window)", minutes: 5, power: true,
    what: "Opens a timed discharge window: the battery discharges at the chosen power, exporting what the house " +
      "doesn't use.",
    watch: "Battery discharging at about the chosen power; the grid shows export.",
    checks: "The window settings read back; battery power is logged every minute." },
  { key: "self_use", group: "timed", label: "Self-Use (windows closed)", minutes: 2, power: false,
    what: "Closes both timed windows: plain Self-Use.",
    watch: "Battery covers the house load (discharging about what the house uses); little or no grid import.",
    checks: "The settings read back as closed." },
  { key: "rc_charge", group: "rc", label: "RC force charge", minutes: 5, power: true, defPower: 2000,
    what: "Closes the timed windows, then sets remote control to 'Force charge' at the chosen power (register " +
      "43135 with 43136). No timed-window (EEPROM) settings are used for the charge itself.",
    watch: "Battery charging at about the chosen power within a minute; grid import goes up by the same amount. " +
      "At the end the battery goes back to normal Self-Use.",
    checks: "Battery power every 30 s: 'worked' if it charged at 60% or more of the asked power. Also checks the " +
      "timed-window settings didn't change and that remote control is Off at the end." },
  { key: "rc_discharge", group: "rc", label: "RC force discharge", minutes: 5, power: true, defPower: 2000,
    what: "Closes the timed windows, then sets remote control to 'Force discharge' at the chosen power (43135 " +
      "with 43129).",
    watch: "Battery discharging at about the chosen power; the grid shows export of whatever the house doesn't " +
      "use.",
    checks: "'Worked' if the battery discharged at 60% or more of the asked power; windows unchanged; Off at the " +
      "end." },
  { key: "rc_hold", group: "rc", label: "RC hold (force charge at 0 W)", minutes: 5, power: false,
    what: "Remote control 'Force charge' at 0 W. The RC registers have no hold option, so this checks whether a " +
      "0 W force charge holds the battery. Run it with some house load (a kettle helps) so a hold is visible.",
    watch: "Battery near 0 W while the house draws from the grid. If the battery discharges to cover the house, " +
      "0 W doesn't mean hold on this firmware.",
    checks: "'Worked' if the battery stayed within 300 W of zero throughout." },
  { key: "rc_failsafe", group: "rc", label: "RC failsafe (stop re-sending)", minutes: 12, power: true,
    defPower: 2000,
    what: "Force charges for 2 minutes, then stops the command being re-sent by reloading the inverter's Modbus " +
      "integration, without writing Off. This is what would happen if HA or PowerEngine's engine died: the inverter should " +
      "drop the command by itself after its RC timeout (reported as 5 to 30 minutes). Its entities show as " +
      "unavailable for a few seconds during the reload; that's expected.",
    watch: "Charging starts, then keeps going for a while after the reload. Note the time it stops by itself " +
      "and the battery goes back to Self-Use. If it's still charging when the test ends, the test switches it " +
      "Off.",
    checks: "'Reverted' (with the time) if charging stopped by itself after the reload; 'did not revert' if it " +
      "was still charging at the end (then run it again with more minutes, up to 35). This is the key test for a " +
      "safe fallback." },
];
const TEST_BY_KEY = Object.fromEntries(TESTS.map((t) => [t.key, t]));

function findRcEntities(states) {
  return Object.assign({}, controlEntities(states).remote);
}

function dampingNote(states) {
  const st = states && states["sensor.pe_diag_writes_today"];
  const w = st && st.attributes && st.attributes.damping_week;
  if (!w || !(w.none || w.restart || w.both)) return "Measured savings appear here (and on the Health tab) once PowerEngine has been live for a while.";
  const on = (st.attributes.damping || {});
  const n = (x) => `${x} write${x === 1 ? "" : "s"}`;
  return `Last ${w.days} days (modelled): no dampening ${n(w.none)}; restart hold-off saved ${n(w.saved_restart)}` +
    `${on.restart === false ? " (would have)" : ""}; burst damping ${on.bursts ? "saved" : "would have saved"} ${n(w.saved_bursts)} more.`;
}

function testSummary(st) {
  if (!st || ["unknown", "unavailable"].includes(st.state)) return { status: "idle", problems: [], lines: [] };
  const a = st.attributes || {};
  const w = (v) => (v === undefined || v === null ? null : Math.round(v));
  const lines = (a.steps || []).map((s) => {
    const t = (s.time || "").slice(11, 19);
    const bits = [];
    if (s.ok === true) bits.push("OK");
    if (s.ok === false) bits.push("MISMATCH: " + (s.mismatched || []).join(", "));
    if (s.writes) bits.push(`${s.writes.length} write${s.writes.length === 1 ? "" : "s"}`);
    if (w(s.soc) !== null) bits.push(`SoC ${w(s.soc)}%`);
    if (w(s.battery_w) !== null) {
      const b = w(s.battery_w);
      bits.push(`battery ${b < 0 ? "charging " + -b : b > 0 ? "discharging " + b : "0"} W`);
    }
    if (w(s.grid_w) !== null) {
      const g = w(s.grid_w);
      bits.push(`grid ${g < 0 ? "export " + -g : "import " + g} W`);
    }
    if (s.rc) bits.push(`RC ${s.rc}`);
    if (s.note) bits.push(s.note);
    return `${t} ${s.what}${bits.length ? ": " + bits.join(", ") : ""}`;
  });
  return { status: st.state, action: a.action, minutes: a.minutes, problems: a.problems || [], lines,
    verdict: a.verdict || null, explanation: a.explanation || "" };
}

function liveLine(states) {
  const v = (id) => { const s = states && states[id]; return s && !isNaN(Number(s.state)) ? Number(s.state) : null; };
  const b = v("sensor.pe_state_battery_power"), g = v("sensor.pe_state_grid_power"), c = v("sensor.pe_state_battery_soc");
  const parts = [];
  if (c !== null) parts.push(`Battery ${Math.round(c)}%`);
  if (b !== null) parts.push(b < 0 ? `charging ${Math.round(-b)} W` : b > 0 ? `discharging ${Math.round(b)} W` : "idle");
  if (g !== null) parts.push(g < 0 ? `grid export ${Math.round(-g)} W` : `grid import ${Math.round(g)} W`);
  return parts.join(" · ") || "No live readings";
}

class PowerEngineTestCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    setNames(hass);
    this._render();
  }

  getCardSize() { return 8; }

  async _fire(data) {
    try {
      await this._hass.callWS({ type: "fire_event", event_type: TEST_EVENT, event_data: data });
      this._msg = "";
    } catch (err) {
      this._msg = "Could not start: " + ((err && err.message) || err) + " (admin users only)";
    }
    this._render();
  }

  _describe() {
    const q = (sel) => this.shadowRoot.querySelector(sel);
    const t = TEST_BY_KEY[q(".action").value];
    q(".what").textContent = t.what;
    q(".watch").textContent = t.watch;
    q(".checks").textContent = t.checks;
    q(".minutes").value = t.minutes;
    q(".minutes").max = t.key === "rc_failsafe" ? 35 : t.group === "rc" ? 15 : 10;
    q(".minutes").min = t.key === "rc_failsafe" ? 4 : 1;
    q(".powerrow").style.display = t.power ? "" : "none";
    q(".power").value = t.defPower || "";
    q(".power").placeholder = t.defPower ? String(t.defPower) : "max";
  }

  _render() {
    if (!this.shadowRoot) return;
    if (!this._built) {
      const opts = (g) => TESTS.filter((t) => t.group === g).map((t) => `<option value="${t.key}">${t.label}</option>`).join("");
      this.shadowRoot.innerHTML = `
        <style>
          ha-card { padding: 16px; }
          h2 { margin: 0 0 8px; font-size: 1.2em; font-weight: 500; }
          h3 { margin: 14px 0 4px; font-size: 1em; font-weight: 500; }
          p, li { color: var(--secondary-text-color); }
          p { margin: 4px 0 8px; }
          ol { margin: 4px 0 8px; padding-left: 1.3em; }
          .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 8px 0; }
          select, input { font: inherit; padding: 4px 6px; max-width: 100%; }
          select, input[type=number] { min-height: 40px; }
          label { display: inline-flex; align-items: center; gap: 4px; min-height: 32px; }
          input[type=number] { width: 6em; }
          button { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid var(--divider-color);
                   background: var(--primary-color); color: var(--text-primary-color, #fff); cursor: pointer; }
          button.stop { background: var(--error-color, #db4437); }
          button:disabled { opacity: .5; cursor: default; }
          .box { border: 1px solid var(--divider-color); border-radius: 8px; padding: 8px 12px; margin: 8px 0; }
          .box b { color: var(--primary-text-color); }
          .live { font-weight: 500; }
          .status { font-weight: 500; }
          .passed, .worked, .reverted { color: var(--success-color, #43a047); }
          .failed, .refused, .no-effect, .did-not-revert { color: var(--error-color, #db4437); }
          .inconclusive { color: var(--warning-color, #f9a825); }
          pre { background: var(--secondary-background-color); padding: 8px; border-radius: 6px; overflow-x: auto;
                font-size: .85em; margin: 8px 0 0; white-space: pre-wrap; }
          .msg { color: var(--error-color, #db4437); }
          .rc { font-size: .9em; }
        </style>
        <ha-card>
          <h2>Supervised inverter tests</h2>
          <p>Each test writes to the inverter for a few minutes while you watch, logs what the battery did, then
             hands the inverter back to Self-Use. Run one at a time.</p>
          <h3>Before you start</h3>
          <ol>
            <li class="pausehint"></li>
            <li>Best in the evening or at night: no solar, the car not charging, battery between about 30% and 90%
                so it can both charge and discharge.</li>
            <li>Stand where you can see the inverter screen, or have the ${escHtml(T("<<inverter>>"))} app's live view open.</li>
            <li>When you've finished, turn Pause control off again.</li>
          </ol>
          <div class="row"><span>Now:</span><span class="live"></span></div>
          <h3>Choose a test</h3>
          <div class="row">
            <select class="action">
              <optgroup label="RAM remote control (43135): no EEPROM writes">${opts("rc")}</optgroup>
              <optgroup label="Timed windows (current method, EEPROM)">${opts("timed")}</optgroup>
            </select>
          </div>
          <div class="box">
            <p><b>What it does:</b> <span class="what"></span></p>
            <p><b>Watch for:</b> <span class="watch"></span></p>
            <p class="screen"></p>
            <p><b>PowerEngine checks:</b> <span class="checks"></span></p>
          </div>
          <div class="row">
            <label>Minutes <input class="minutes" type="number" min="1" max="15"></label>
            <label class="powerrow">Power (W) <input class="power" type="number" min="100" max="6000" step="100"></label>
          </div>
          <div class="row">
            <label><input class="confirm" type="checkbox"> I'm watching the inverter and PowerEngine is paused</label>
          </div>
          <div class="row">
            <button class="start">Start test</button>
            <button class="stop">Stop and revert</button>
            <span class="msg"></span>
          </div>
          <div class="row"><span>Status:</span><span class="status"></span><span class="verdict"></span></div>
          <pre class="log"></pre>
          <p class="rc"></p>
        </ha-card>`;
      const q = (sel) => this.shadowRoot.querySelector(sel);
      q(".screen").textContent = T(SCREEN);
      q(".action").addEventListener("change", () => { this._describe(); this._render(); });
      q(".start").addEventListener("click", () => {
        const t = TEST_BY_KEY[q(".action").value];
        const data = { action: t.key, minutes: Number(q(".minutes").value), confirm: q(".confirm").checked };
        const power = q(".power").value;
        if (t.power && power) data.power_w = Number(power);
        this._fire(data);
        q(".confirm").checked = false;
      });
      q(".stop").addEventListener("click", () => this._fire({ action: "stop" }));
      q(".confirm").addEventListener("change", () => this._render());
      this._built = true;
      this._describe();
    }
    const q = (sel) => this.shadowRoot.querySelector(sel);
    const states = this._hass ? this._hass.states : {};
    const sum = testSummary(states[TEST_ENTITY]);
    const running = sum.status === "running" || sum.status === "reverting";
    q(".pausehint").innerHTML = testsPauseHint(states);
    q(".live").textContent = liveLine(states);
    q(".status").textContent = sum.status + (sum.action && sum.status !== "idle" ? ` (${sum.action}${sum.minutes ? ", " + sum.minutes + " min" : ""})` : "");
    q(".status").className = "status " + sum.status;
    q(".verdict").textContent = sum.verdict ? `: ${sum.verdict}${sum.explanation ? " (" + sum.explanation + ")" : ""}` : "";
    q(".verdict").className = "verdict " + (sum.verdict || "").replace(/ /g, "-");
    q(".log").textContent = [...sum.problems.map((p) => "Problem: " + p), ...sum.lines].join("\n") || "No test run yet.";
    const t = TEST_BY_KEY[q(".action").value];
    const rc = findRcEntities(states);
    const need = t.group !== "rc" ? [] : ["rc_mode", t.key === "rc_discharge" ? "rc_discharge_power" : "rc_charge_power"];
    const gone = need.filter((r) => !rc[r]);
    q(".rc").textContent = t.group !== "rc" ? "" : gone.length
      ? "Remote-control entities not found in HA: " + gone.join(", ") + ". The inverter's remote-control entities need to exist and be mapped on the Config page."
      : "Remote-control entities: " + need.map((r) => `${rc[r]} (${(states[rc[r]] || {}).state})`).join(", ");
    q(".start").disabled = running || !q(".confirm").checked || gone.length > 0;
    q(".stop").disabled = !running;
    q(".msg").textContent = this._msg || "";
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-test-card")) {
  customElements.define("powerengine-test-card", PowerEngineTestCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-test-card", name: "PowerEngine supervised tests", description: "Run short, supervised inverter tests (timed windows and RAM remote control)." });
}

// --- Update (Configuration page) ---------------------------------------------------------------------------
// One button: ask the store (Home Assistant's Marketplace, or HACS before it) to check GitHub now for PowerEngine
// (otherwise it may not notice a new release for hours or days), then call the integration's powerengine.update service, which installs what's new and restarts the
// engine. Admins only (the store's refresh needs admin). Until Home Assistant has restarted onto an integration that has
// the service, the script an earlier version wrote is used if it is there.
const UPDATE_SCRIPT = "script.powerengine_update";

function hasUpdateService(hass) {
  return !!(hass && hass.services && hass.services.powerengine && hass.services.powerengine.update);
}

function peRepos(list) {
  return (list || []).filter((r) => r && r.installed && /powerengine/i.test(String(r.full_name || r.name || "")));
}

// The stores' own interfaces, the Marketplace first (it took over from HACS in Home Assistant 2026.11). Both list
// repositories and refresh one in the same shape.
const STORE_APIS = [
  { list: { type: "marketplace/repositories/list", categories: ["integration"] }, refresh: "marketplace/repository/refresh" },
  { list: { type: "hacs/repositories/list" }, refresh: "hacs/repository/refresh" },
];

// Ask the store to fetch PowerEngine's releases from GitHub again. `pause` lets the update entities catch up
// afterwards. With neither store's interface, the update entities are asked to look (that does not make the
// Marketplace go to GitHub). A refresh the store refuses (GitHub's rate limit) is thrown to the caller.
async function refreshUpdates(hass, pause = 3000) {
  let store = null, repos = [];
  for (const api of STORE_APIS) {
    try {
      repos = peRepos(await hass.callWS({ ...api.list }));
    } catch (err) {
      continue;                                   // this store isn't here (or the user isn't an admin)
    }
    if (repos.length) { store = api; break; }
  }
  if (store) {
    for (const r of repos) await hass.callWS({ type: store.refresh, repository: String(r.id) });
  } else {
    const ids = updateEntities(hass.states);
    if (ids.length) await hass.callService("homeassistant", "update_entity", { entity_id: ids });
  }
  await new Promise((res) => setTimeout(res, pause));
}

function updateEntities(states) {
  return Object.keys(states || {}).filter((id) => /^update\..*powerengine/i.test(id)).sort();
}

function versionLine(states) {
  const running = ((states || {})["sensor.pe_diag_version"] || {}).state || "?";
  const parts = updateEntities(states).map((id) => {
    const a = (states[id] || {}).attributes || {};
    const more = states[id].state === "on" && a.latest_version ? ` → ${a.latest_version} available` : "";
    return `${a.installed_version || "?"}${more}`;
  });
  const rel = (states || {})["sensor.pe_diag_update"];
  const released = rel && rel.state === "available" ? (rel.attributes || {}).latest : null;
  const entities = updateEntities(states);
  const hacsOn = entities.some((id) => (states[id] || {}).state === "on");
  // Nothing to install when HACS and the release check both say we're current. With no HACS entities at all we can't
  // tell, so the button stays usable.
  const known = hacsOn || !!released || !entities.length;
  return { running, parts, released, known, notes: released ? (rel.attributes || {}).notes || "" : "" };
}

class PowerEngineUpdateCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }

  set hass(hass) {
    this._hass = hass;
    const running = ((hass.states || {})["sensor.pe_diag_version"] || {}).state;
    if (this._busy && this._from && running && running !== this._from && running !== "unavailable") {
      this._busy = false;
      this._msg = `PowerEngine ${running} is running. Reload the page to load the matching cards.`;
      this._reload = true;
    }
    this._render();
  }

  getCardSize() { return 2; }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  async _refresh() { await refreshUpdates(this._hass); }

  async _checkNow() {
    const hass = this._hass;
    if (!hass || this._busy || this._checkingNow) return;
    this._checkingNow = true;
    this._status("Checking GitHub for new releases…");
    try {
      await this._refresh();
      this._checkingNow = false;
      const v = versionLine(this._hass.states);
      this._status(v.known && v.parts.some((p) => p.includes("available")) || v.released
        ? "A new version is available." : "You're up to date.");
    } catch (err) {
      this._checkingNow = false;
      this._status("Couldn't check: " + ((err && err.message) || err));
    }
  }

  async _update() {
    const hass = this._hass;
    if (!hass || this._busy) return;
    this._busy = true;
    this._reload = false;
    this._from = ((hass.states || {})["sensor.pe_diag_version"] || {}).state;
    try {
      if (hass.user && hass.user.is_admin) {
        this._status("Checking GitHub for new releases…");
        // a refused refresh doesn't stop the update: the store may already know of the release
        try { await this._refresh(); } catch (err) { /* carry on with what the store knows */ }
      }
      const native = hasUpdateService(hass);
      if (!native && !hass.states[UPDATE_SCRIPT]) {
        this._busy = false;
        this._status("The update service isn't available yet: restart Home Assistant once so it loads the current " +
          "PowerEngine integration.");
        return;
      }
      this._status("Installing what's new and restarting the engine (a minute or two)…");
      if (native) {
        await hass.callService("powerengine", "update", {});
        this._busy = false;
        const done = ((this._hass.states || {})["sensor.pe_diag_version"] || {}).state;
        this._status(done === this._from
          ? `Still ${done}: nothing new to install (see the notification).`
          : `PowerEngine ${done} is running. Reload the page to load the matching cards.`);
        this._reload = done !== this._from;
        this._render();
        return;
      }
      await hass.callService("script", "turn_on", { entity_id: UPDATE_SCRIPT });
      setTimeout(() => {
        if (this._busy) {
          this._busy = false;
          const now = ((this._hass.states || {})["sensor.pe_diag_version"] || {}).state;
          this._status(now === this._from
            ? `Still ${now}: nothing new to install, or it's still going (see the notification).`
            : `PowerEngine ${now} is running. Reload the page to load the matching cards.`);
          this._reload = now !== this._from;
          this._render();
        }
      }, 180000);
    } catch (err) {
      this._busy = false;
      this._status("Update failed: " + ((err && err.message) || err));
    }
  }

  _status(text) {
    this._msg = text;
    this._render();
  }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    if (!this._built) {
      this.shadowRoot.innerHTML = `
        <style>
          ha-card { padding: 12px 16px; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
          .text { flex: 1 1 260px; }
          .msg { color: var(--secondary-text-color); font-size: 0.9em; margin-top: 4px; }
          .notes { flex: 1 1 100%; border-top: 1px solid var(--divider-color); padding-top: 4px; }
          .notes:empty { display: none; }
          button { font: inherit; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--divider-color);
                   background: var(--primary-color); color: var(--text-primary-color, #fff); cursor: pointer; }
          button.second { background: none; color: var(--primary-text-color); }
          button:disabled { opacity: .5; cursor: default; }
          button.go:disabled { background: none; color: var(--disabled-text-color, var(--secondary-text-color)); }
        </style>
        <ha-card>
          <div class="text"><div class="line"></div><div class="msg"></div></div>
          <button class="reload second">Reload page</button>
          <button class="chk second">Check for updates</button>
          <button class="go">Update</button>
          <div class="notes"></div>
        </ha-card>`;
      this.shadowRoot.querySelector(".go").addEventListener("click", () => {
        if (confirm("Install the latest PowerEngine and restart its engine? Control pauses for " +
            "about a minute while it restarts.")) this._update();
      });
      this.shadowRoot.querySelector(".chk").addEventListener("click", () => this._checkNow());
      this.shadowRoot.querySelector(".reload").addEventListener("click", () => location.reload());
      this._built = true;
    }
    const { running, parts, released, known, notes } = versionLine(this._hass.states);
    const q = (s) => this.shadowRoot.querySelector(s);
    q(".line").innerHTML = `<b>PowerEngine ${running}</b> running` + (parts.length
      ? " · installed " + parts.join(" · ") : " · update entity not found")
      + (released ? ` · <b>${released} released</b>` : "");
    if (notes !== this._notes) {
      this._notes = notes;
      const box = q(".notes");
      box.innerHTML = "";
      if (notes) {
        const md = document.createElement("ha-markdown");
        md.breaks = true;
        md.content = "**What's new**\n\n" + notes;
        box.appendChild(md);
      }
    }
    q(".msg").textContent = this._msg || "";
    const admin = !!(this._hass.user && this._hass.user.is_admin);
    q(".go").disabled = !!this._busy || !known;
    q(".go").title = known ? "" : "No update is known. Press Check for updates.";
    q(".chk").style.display = admin ? "" : "none";
    q(".chk").disabled = !!this._busy || !!this._checkingNow;
    q(".chk").textContent = this._checkingNow ? "Checking…" : "Check for updates";
    q(".go").textContent = this._busy ? "Updating…" : "Update";
    q(".reload").style.display = this._reload ? "" : "none";
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-update-card")) {
  customElements.define("powerengine-update-card", PowerEngineUpdateCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-update-card", name: "PowerEngine update",
    description: "Check for and install the latest PowerEngine release." });
}

// --- Setup checklist ---------------------------------------------------------------------------------------
// PowerEngine is one install (the integration, with this card, the dashboard and its charts and energy-flow picture
// bundled), so what is left to check is that the engine is running and, if it is not yet known, whether another battery
// controller is installed. Nothing here installs anything.

/** A version sensor that exists and has a value. */
function peRunning(states) {
  const s = (states || {})[VERSION_SENSOR];
  return s && s.state !== "unavailable" && s.state !== "unknown" && s.state !== "" ? String(s.state) : null;
}

/**
 * The checklist. facts: {peVersion (string or null), otherController}.
 * Row: {key, title, why, status: "ok"|"missing", needed, detail}.
 */
function setupRows(facts) {
  const f = facts || {};
  const rows = [];
  // 1. PowerEngine running
  const ver = f.peVersion || null;
  rows.push({ key: "running", title: "PowerEngine running", why: "It publishes its version once its engine has started.", status: ver ? "ok" : "missing", needed: true,
    detail: ver ? `Version ${ver}.` : "Not running yet. Open Settings, Devices & services, PowerEngine: its Repairs say what is wrong, and its Restart engine button starts it again." });
  // 2. Another battery controller: the app won't go Active until the owner has said whether there is one
  if (f.otherController === "unset") rows.push({ key: "controller", title: "Other battery controller", needed: true, status: "missing",
    why: "PowerEngine won't go Active until you choose.", detail: OTHER_UNSET_PROMPT });
  return rows;
}

/** "All set" when PowerEngine is running and nothing else is waiting for a choice. */
function setupSummary(facts) {
  const rows = setupRows(facts);
  const allSet = rows.every((r) => r.status === "ok");
  return { allSet, line: allSet ? `All set. PowerEngine is running ${(facts || {}).peVersion}` : null,
    todo: rows.filter((r) => r.needed && r.status !== "ok").length };
}

class PowerEngineSetupCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  getCardSize() { return 3; }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  _facts() {
    const hass = this._hass;
    const attrs = ((hass.states || {})[VERSION_SENSOR] || {}).attributes || {};
    return { peVersion: peRunning(hass.states), otherController: otherControllerValue(hass.states),
      setup: attrs.setup || null, demo: !!attrs.demo };
  }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    const facts = this._facts();
    const sig = JSON.stringify(facts);
    if (sig === this._sig) return;      // hass updates come often; only redraw when something we show changed
    this._sig = sig;
    const rows = setupRows(facts);
    const sum = setupSummary(facts);
    const root = this.shadowRoot;
    // all set: nothing to do here, so the card takes no room (the update card shows the version)
    this.style.display = sum.allSet ? "none" : "";
    if (sum.allSet) { root.innerHTML = ""; return; }
    root.innerHTML = `
      <style>
        ha-card { padding: 12px 16px; display: block; }
        .head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .head h2 { flex: 1 1 auto; margin: 0; font-size: 1.1em; font-weight: 500; }
        .btns { display: flex; gap: 8px; flex: 0 0 auto; flex-wrap: wrap; }
        .sub { color: var(--secondary-text-color); font-size: 0.9em; margin: 4px 0 8px; }
        .row { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; padding: 8px 0; border-top: 1px solid var(--divider-color); }
        .dot { flex: 0 0 22px; height: 22px; border-radius: 50%; color: #fff; text-align: center; line-height: 22px; font-size: 13px; font-weight: 600; }
        .ok .dot { background: var(--success-color, #43a047); }
        .missing .dot { background: var(--error-color, #db4437); }
        .text { flex: 1 1 200px; min-width: 0; }
        .title { font-weight: 500; }
        .why, .detail { color: var(--secondary-text-color); font-size: 0.9em; overflow-wrap: anywhere; }
        button { font: inherit; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--divider-color); background: none;
                 color: var(--primary-text-color); cursor: pointer; box-sizing: border-box; }
      </style>
      <ha-card><div class="head"><h2>PowerEngine setup</h2><div class="btns"></div></div><div class="sub"></div><div class="list"></div></ha-card>`;
    const q = (sel) => root.querySelector(sel);
    const mk = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
    q(".sub").textContent = sum.todo ? `${sum.todo} thing${sum.todo === 1 ? "" : "s"} still to do.` : "";
    if (showDemoLink(facts)) {
      const tryIt = mk("button", "", "Try the demo");
      tryIt.title = "The demo is at the top of this page";
      tryIt.addEventListener("click", () => { if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" }); });
      q(".btns").append(tryIt);
    }
    rows.forEach((r) => {
      const row = mk("div", `row ${r.status}`);
      row.append(mk("div", "dot", r.status === "ok" ? "✓" : "✕"));
      const text = mk("div", "text");
      text.append(mk("div", "title", r.title), mk("div", "why", r.why));
      if (r.detail) text.append(mk("div", "detail", r.detail));
      row.append(text);
      q(".list").append(row);
    });
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-setup-card")) {
  customElements.define("powerengine-setup-card", PowerEngineSetupCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-setup-card", name: "PowerEngine setup",
    description: "Checks that PowerEngine is running and whether it still needs to know about another battery controller." });
}

// --- Demo card: welcome, banner, day picker and exit --------------------------------------------------------
// The controller puts this card first on every dashboard view. What it shows comes from sensor.pe_diag_version:
//   attributes.setup  "unconfigured" | "configured"
//   attributes.demo   null, or {day, title, days: [{key, title}], note}
// It asks for changes by firing the event pe_demo {action: "start" | "day" | "exit", day}, and hears the answer as the
// event pe_demo_result {ok, message}. Only admins can fire (HA's fire_event needs admin).
const DEMO_EVENT = "pe_demo";
const DEMO_RESULT_EVENT = "pe_demo_result";
const DEMO_NOTE = "Recorded data from a real home. Nothing is controlled.";
// Until the app says which days exist (the welcome only knows "unconfigured"), these match the demo pack's keys.
const DEMO_DAYS = [
  { key: "sunny", title: "Sunny day" }, { key: "dull", title: "Dull day" },
  { key: "axle", title: "<<event>> event day" }, { key: "car", title: "Car charging day" },
];
const DEMO_WAIT = "Working on it… (a few seconds; the page reloads when it's done)";
// The demo switches the dashboard file (the demo view, the flow card's plants), which HA only reads when the page loads.
const DEMO_RELOAD_DELAY_MS = 3000;    // the app writes the dashboard just after it publishes the change

/** Should the page reload? Only when this card sent a start, day change or exit (`pending`) and the app's answer has
 *  since changed the demo state. A page that was just reloaded has no pending, so it can't loop. */
function demoNeedsReload(pending, stateBefore, stateNow) {
  return !!pending && pending.from !== undefined && pending.from !== stateNow && stateBefore !== undefined;
}

function capFirst(text) { const s = String(text); return s.charAt(0).toUpperCase() + s.slice(1); }

/** Which of the card's three modes to show, and what goes in it. attrs: the version sensor's attributes. */
function demoView(attrs, isAdmin) {
  const a = attrs || {};
  const names = a.names && typeof a.names === "object" ? a.names : null;
  const title = (t) => capFirst(fillNames(t, names));
  const canAct = !!isAdmin;
  const demo = a.demo && typeof a.demo === "object" ? a.demo : null;
  if (demo) {
    const list = Array.isArray(demo.days) && demo.days.length ? demo.days : [];
    return { mode: "banner", canAct, title: title(demo.title || demo.day || "demo"), day: demo.day || null,
      note: demo.note || DEMO_NOTE,
      days: list.filter((d) => d && d.key).map((d) => ({ key: d.key, title: title(d.title || d.key), current: d.key === demo.day })) };
  }
  if (a.setup === "unconfigured") {
    // the app lists the days titled as the demo will show them (its own names), so the welcome and the banner agree;
    // an older app doesn't, and the fixed list is filled from the names map it does publish
    const offered = Array.isArray(a.demo_days) ? a.demo_days.filter((d) => d && d.key) : [];
    const days = offered.length ? offered : DEMO_DAYS;
    return { mode: "welcome", canAct, days: days.map((d, i) => ({ key: d.key, title: title(d.title || d.key), current: i === 0 })) };
  }
  return { mode: "hidden", canAct, days: [] };
}

/** The fire_event call for a demo action, or null if the action or day isn't valid. */
function demoEventPayload(action, day) {
  if (!["start", "day", "exit"].includes(action)) return null;
  const data = { action };
  if (action !== "exit") {
    if (!day || typeof day !== "string") return null;
    data.day = day;
  }
  return { type: "fire_event", event_type: DEMO_EVENT, event_data: data };
}

/** Where the Configuration view is, on the dashboard the visitor is on: /<dashboard>/config. */
function configPath(pathname) {
  const seg = String(pathname || "").split("/").filter(Boolean)[0];
  return seg ? `/${seg}/config` : "/powerengine/config";
}

/** The setup card offers the demo when PowerEngine runs but nothing is set up yet (and the demo is not already running). */
function showDemoLink(facts) {
  const f = facts || {};
  return !!f.peVersion && f.setup === "unconfigured" && !f.demo;
}

class PowerEngineDemoCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._selected = this._selected || null;
  }

  // HA removes a hidden card's element from the page unless it says it wants to stay connected. We must stay, or the
  // card could never come back when a demo starts.
  get connectedWhileHidden() { return true; }

  getCardSize() { return this._mode === "hidden" ? 0 : 2; }

  getGridOptions() {
    return this._mode === "hidden" ? { columns: "full", rows: 1, min_rows: 0 } : { columns: "full", rows: "auto" };
  }

  connectedCallback() { if (this._hass) this._subscribe(); }

  disconnectedCallback() { this._unsubscribe(); }

  set hass(hass) {
    this._hass = hass;
    this._subscribe();
    this._render();
  }

  _subscribe() {
    const conn = this._hass && this._hass.connection;
    if (this._unsub || this._subscribing || !conn || !conn.subscribeEvents) return;
    this._subscribing = true;
    conn.subscribeEvents((ev) => this._result(ev && ev.data), DEMO_RESULT_EVENT).then((unsub) => {
      this._subscribing = false;
      if (!this.isConnected) unsub();          // removed while we were subscribing
      else this._unsub = unsub;
    }, () => { this._subscribing = false; });
  }

  _unsubscribe() {
    if (this._unsub) { try { this._unsub(); } catch (e) { /* connection already gone */ } }
    this._unsub = null;
  }

  _result(data) {
    const d = data || {};
    this._msg = { ok: d.ok !== false, text: String(d.message || (d.ok === false ? "That didn't work." : "Done.")) };
    if (d.ok === false) this._pending = null;
    this._render();
  }

  async _fire(action, day) {
    const payload = demoEventPayload(action, day);
    if (!payload || !this._hass) return;
    const view = demoView(this._attrs(), this._isAdmin());
    if (!view.canAct) return;
    this._msg = null;
    this._confirm = false;
    this._pending = { text: DEMO_WAIT, from: this._sig0 };
    this._render();
    try {
      await this._hass.callWS(payload);
    } catch (err) {
      this._pending = null;
      this._msg = { ok: false, text: "Couldn't send that: " + ((err && err.message) || err) };
      this._render();
    }
  }

  _isAdmin() { return !!(this._hass && this._hass.user && this._hass.user.is_admin); }

  _reloadOnce() {
    if (this._reloading) return;
    this._reloading = true;
    this._msg = { ok: true, text: "Done. Reloading the page…" };
    setTimeout(() => { try { location.reload(); } catch (e) { /* not in a page */ } }, DEMO_RELOAD_DELAY_MS);
  }

  _attrs() {
    const s = ((this._hass || {}).states || {})[VERSION_SENSOR];
    return (s && s.attributes) || {};
  }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    const attrs = this._attrs();
    const view = demoView(attrs, this._isAdmin());
    this._mode = view.mode;
    const state0 = JSON.stringify([attrs.setup, attrs.demo && attrs.demo.day, !!attrs.demo]);
    if (this._pending && this._pending.from !== undefined && this._pending.from !== state0) {
      const reload = demoNeedsReload(this._pending, this._pending.from, state0);
      this._pending = null;                        // the sensor moved on: the start, day change or exit happened
      this._msg = null;
      if (reload) this._reloadOnce();
    }
    this._sig0 = state0;
    const editing = !!this.editMode;
    const hide = view.mode === "hidden" && !editing;
    this.hidden = hide;                            // HA's card wrapper hides its tile when the card says so
    if (hide !== this._wasHidden) {
      this._wasHidden = hide;
      this.dispatchEvent(new CustomEvent("card-visibility-changed", { detail: { value: !hide }, bubbles: true, composed: true }));
    }
    const sig = JSON.stringify([view, this._selected, this._pending, this._msg, this._confirm, editing]);
    if (sig === this._sig) return;
    this._sig = sig;
    const root = this.shadowRoot;
    if (hide) { root.innerHTML = ""; return; }
    root.innerHTML = `
      <style>
        :host { display: block; }
        ha-card { display: block; padding: 10px 16px; }
        .banner { background: color-mix(in srgb, var(--primary-color, #03a9f4) 16%, var(--card-background-color, #fff));
                  border-left: 5px solid var(--primary-color, #03a9f4); }
        .row { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; }
        .text { flex: 1 1 260px; min-width: 0; }
        .text b { font-weight: 600; }
        h2 { margin: 0 0 4px; font-size: 1.1em; font-weight: 500; }
        .sub, .msg { color: var(--secondary-text-color); font-size: 0.9em; margin-top: 4px; overflow-wrap: anywhere; }
        .msg.bad { color: var(--error-color, #db4437); }
        .chips { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0; }
        .section { padding: 8px 0; border-top: 1px solid var(--divider-color); }
        .section:first-of-type { border-top: 0; }
        button, a.btn { font: inherit; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--divider-color); cursor: pointer;
                        background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); text-decoration: none;
                        display: inline-block; box-sizing: border-box; }
        button.second, a.btn.second, button.chip { background: none; color: var(--primary-text-color); }
        button.chip { border-radius: 16px; padding: 4px 12px; }
        button.chip.on { background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); border-color: var(--primary-color, #03a9f4); }
        button:disabled { opacity: .5; cursor: default; }
      </style>
      <ha-card class="${view.mode}"></ha-card>`;
    const card = root.querySelector("ha-card");
    const mk = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
    const busy = !!this._pending;
    const chips = (list, currentKey, onPick) => {
      const box = mk("div", "chips");
      list.forEach((d) => {
        const on = d.key === currentKey;
        const b = mk("button", "chip" + (on ? " on" : ""), d.title);
        b.setAttribute("aria-pressed", on ? "true" : "false");
        if (!view.canAct || busy) b.disabled = true;
        b.addEventListener("click", () => onPick(d.key));
        box.append(b);
      });
      return box;
    };
    const status = (parent) => {
      const note = this._pending ? this._pending.text : this._msg ? this._msg.text : "";
      if (note) parent.append(mk("div", "msg" + (this._msg && !this._msg.ok && !this._pending ? " bad" : ""), note));
    };
    if (view.mode === "hidden") {
      card.append(mk("div", "sub", "PowerEngine demo card: shows a welcome when PowerEngine isn't set up yet, and a banner during the demo. Nothing to show now."));
    } else if (view.mode === "banner") {
      const row = mk("div", "row");
      const text = mk("div", "text");
      const line = mk("div");
      line.append(mk("b", "", `Demo: ${view.title}.`), document.createTextNode(" " + view.note));
      text.append(line);
      if (view.canAct) text.append(mk("div", "sub", "Ready for your own system? Exit the demo, then open the Config tab."));
      status(text);
      row.append(text);
      if (view.canAct) {
        const act = mk("div", "row");
        if (this._confirm) {
          act.append(mk("span", "", "Leave the demo? Settings you changed are reset."));
          const yes = mk("button", "", "Leave demo");
          yes.disabled = busy;
          yes.addEventListener("click", () => this._fire("exit"));
          const no = mk("button", "second", "Stay");
          no.addEventListener("click", () => { this._confirm = false; this._render(); });
          act.append(yes, no);
        } else {
          const exit = mk("button", "second", "Exit demo");
          exit.disabled = busy;
          exit.addEventListener("click", () => { this._confirm = true; this._render(); });
          act.append(exit);
        }
        row.append(act);
      }
      card.append(row);
      if (view.days.length > 1 && view.canAct) card.append(chips(view.days, view.day, (k) => this._fire("day", k)));
    } else {
      const pick = this._selected || view.days[0].key;
      const a = mk("div", "section");
      a.append(mk("h2", "", "PowerEngine is installed but not set up yet."));
      a.append(mk("div", "sub", "Have a look around first, or set up your own system."));
      const demo = mk("div", "section");
      demo.append(mk("b", "", "Try the demo"));
      demo.append(mk("div", "sub", "Uses recorded data from a real home and controls nothing. Pick a day to start with:"));
      demo.append(chips(view.days, pick, (k) => { this._selected = k; this._render(); }));
      if (view.canAct) {
        const go = mk("button", "", busy ? "Starting…" : "Start the demo");
        go.disabled = busy;
        go.addEventListener("click", () => this._fire("start", pick));
        demo.append(go);
      } else demo.append(mk("div", "sub", "An admin can start the demo."));
      status(demo);
      const setup = mk("div", "section");
      setup.append(mk("b", "", "Set up your system"));
      setup.append(mk("div", "sub", "Open the Configuration page to connect your inverter and meters. The PowerEngine setup card there checks what is installed."));
      const path = configPath(typeof location !== "undefined" ? location.pathname : "");
      const link = mk("a", "btn second", "Open Configuration");
      link.href = path;
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        history.pushState(null, "", path);
        window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
      });
      setup.append(link);
      card.append(a, demo, setup);
    }
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-demo-card")) {
  customElements.define("powerengine-demo-card", PowerEngineDemoCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-demo-card", name: "PowerEngine demo",
    description: "Welcome and demo banner: try PowerEngine on recorded data before setting it up." });
}

// --- Manual override (Monitoring page) --------------------------------------------------------------------------
// Switches the inverter to Self-use, Hold, Charge or Export for a while, or until cancelled. Fires the event
// pe_override {action: "set", mode, window | slots | until | permanent} or {action: "clear"} (admin only, like the demo)
// and hears pe_override_result {ok, message}. The app (pe_core/override.py) does the checks; this only offers valid
// choices. Hidden when the app publishes no sensor.pe_state_override (an older app). Plan: the app repo's
// docs/plans/mode-override.md.
const OVERRIDE_EVENT = "pe_override";
const OVERRIDE_RESULT_EVENT = "pe_override_result";
const OVERRIDE_SENSOR = "sensor.pe_state_override";
const OVERRIDE_MODES = [
  { key: "self_use", label: "Self-use", help: "The battery covers the house." },
  { key: "hold", label: "Hold", help: "The grid runs the house; the battery is kept." },
  { key: "grid_charge", label: "Charge", help: "Charge the battery from the grid to the charge target." },
  { key: "export", label: "Export", help: "Sell from the battery to the grid." },
];
const OVERRIDE_PERIODS = [
  { key: "window", label: "This plan window" },
  { key: "slots", label: "Half-hours" },
  { key: "until", label: "Until a time" },
  { key: "permanent", label: "Permanent" },
];
const OVERRIDE_MAX_SLOTS = 24;      // 12 hours
const INVERTER_WORDS = {
  self_use: "Self-use", grid_charge: "Charging from the grid", hold: "Holding (grid runs the house)",
  force_discharge: "Force discharging", export: "Exporting", none: "No decision",
};

/** What the inverter is doing, in words, from the decision sensor's state. */
function inverterWords(decision) {
  return INVERTER_WORDS[decision] || (decision && decision !== "unknown" && decision !== "unavailable" ? String(decision) : "Unknown");
}

/** The half-hour boundaries from the end of the half-hour now running, up to 12 hours on: [{iso, label}]. `tz` is
 *  HA's time zone (hass.config.time_zone); a bad or missing one falls back to the browser's. */
function overrideEndOptions(now, tz) {
  const t = new Date(now instanceof Date ? now.getTime() : now);
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() < 30 ? 30 : 60);       // next boundary (half-hours are UTC half-hours everywhere)
  let fmt;
  try { fmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz || undefined }); }
  catch (e) { fmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }); }
  const out = [];
  for (let i = 0; i < OVERRIDE_MAX_SLOTS; i += 1) {
    out.push({ iso: t.toISOString(), label: fmt.format(t) });
    t.setUTCMinutes(t.getUTCMinutes() + 30);
  }
  return out;
}

/** The fire_event call for a choice {mode, period, slots, until}, or null when it isn't valid. */
function overridePayload(choice) {
  const c = choice || {};
  if (c.clear) return { type: "fire_event", event_type: OVERRIDE_EVENT, event_data: { action: "clear" } };
  if (!OVERRIDE_MODES.some((m) => m.key === c.mode)) return null;
  const data = { action: "set", mode: c.mode };
  if (c.period === "window") data.window = true;
  else if (c.period === "permanent") data.permanent = true;
  else if (c.period === "slots") {
    const n = Number(c.slots);
    if (!Number.isInteger(n) || n < 1 || n > OVERRIDE_MAX_SLOTS) return null;
    data.slots = n;
  } else if (c.period === "until") {
    if (!c.until || Number.isNaN(Date.parse(c.until))) return null;
    data.until = c.until;
  } else return null;
  return { type: "fire_event", event_type: OVERRIDE_EVENT, event_data: data };
}

/** What the card shows. states: hass.states. */
function overrideView(states, isAdmin) {
  const st = states || {};
  const ov = st[OVERRIDE_SENSOR];
  if (!ov) return { shown: false };
  const a = ov.attributes || {};
  const active = ov.state && ov.state !== "none" && ov.state !== "unknown" && ov.state !== "unavailable";
  const op = st["sensor.pe_state_operation_mode"];
  const isActive = !!op && op.state === "active";
  const dec = st["sensor.pe_state_decision"];
  const rate = st["sensor.pe_state_import_rate"];
  const p = rate && rate.attributes && rate.attributes.pence != null ? Number(rate.attributes.pence) : null;
  let blocked = "";
  if (!isAdmin) blocked = "Only an admin user can change the override.";
  else if (!isActive && !active) blocked = "An override works only while PowerEngine is Active.";
  return {
    shown: true, active: !!active, text: active ? String(a.text || ov.state) : "", mode: active ? ov.state : null,
    inverter: inverterWords(dec && dec.state), canAct: !blocked, blocked, canCancel: !!isAdmin && !!active,
    priceNow: p != null && Number.isFinite(p) ? `${Number(p.toFixed(2))}p` : null,
  };
}

/** The line shown before applying: what the choice means and, for Charge, the price being paid now. */
function overrideSummary(choice, priceNow) {
  const m = OVERRIDE_MODES.find((x) => x.key === (choice || {}).mode);
  if (!m) return "";
  let line = m.help;
  if (m.key === "grid_charge" && priceNow) line += ` The grid rate now is ${priceNow}.`;
  if (m.key === "export") line += " It stops at the minimum reserve.";
  if ((choice || {}).period === "permanent") line += " It stays until you cancel it.";
  line += " A grid event in progress still takes over.";
  return line;
}

class PowerEngineOverrideCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._choice = this._choice || { mode: "hold", period: "window", slots: 2 };
    this._open = !!this._open;
  }

  get connectedWhileHidden() { return true; }

  getCardSize() { return 2; }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  connectedCallback() { if (this._hass) this._subscribe(); }

  disconnectedCallback() {
    if (this._unsub) { try { this._unsub(); } catch (e) { /* connection already gone */ } }
    this._unsub = null;
  }

  set hass(hass) {
    this._hass = hass;
    this._subscribe();
    this._render();
  }

  _subscribe() {
    const conn = this._hass && this._hass.connection;
    if (this._unsub || this._subscribing || !conn || !conn.subscribeEvents) return;
    this._subscribing = true;
    conn.subscribeEvents((ev) => this._result(ev && ev.data), OVERRIDE_RESULT_EVENT).then((unsub) => {
      this._subscribing = false;
      if (!this.isConnected) unsub();
      else this._unsub = unsub;
    }, () => { this._subscribing = false; });
  }

  _result(data) {
    const d = data || {};
    this._busy = false;
    this._msg = { ok: d.ok !== false, text: String(d.message || (d.ok === false ? "That didn't work." : "Done.")) };
    if (d.ok !== false) this._open = false;
    this._render();
  }

  async _fire(choice) {
    const payload = overridePayload(choice);
    if (!payload || !this._hass) return;
    this._busy = true;
    this._msg = null;
    this._render();
    try {
      await this._hass.callWS(payload);
    } catch (err) {
      this._busy = false;
      this._msg = { ok: false, text: "Couldn't send that: " + ((err && err.message) || err) };
      this._render();
    }
  }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    const isAdmin = !!(this._hass.user && this._hass.user.is_admin);
    const view = overrideView(this._hass.states, isAdmin);
    const hide = !view.shown && !this.editMode;
    this.hidden = hide;
    if (hide !== this._wasHidden) {
      this._wasHidden = hide;
      this.dispatchEvent(new CustomEvent("card-visibility-changed", { detail: { value: !hide }, bubbles: true, composed: true }));
    }
    const tz = this._hass.config && this._hass.config.time_zone;
    const sig = JSON.stringify([view, this._choice, this._open, this._busy, this._msg, hide]);
    if (sig === this._sig) return;
    this._sig = sig;
    const root = this.shadowRoot;
    if (hide) { root.innerHTML = ""; return; }
    root.innerHTML = `
      <style>
        :host { display: block; }
        ha-card { display: block; padding: 10px 16px; }
        .row { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; }
        .text { flex: 1 1 220px; min-width: 0; overflow-wrap: anywhere; }
        .label { color: var(--secondary-text-color); font-size: 0.85em; }
        .big { font-size: 1.1em; font-weight: 500; }
        .on-banner { margin-top: 8px; padding: 6px 10px; border-left: 4px solid var(--warning-color, #ff9800);
                     background: color-mix(in srgb, var(--warning-color, #ff9800) 14%, var(--card-background-color, #fff)); }
        .panel { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--divider-color); }
        .sub, .msg { color: var(--secondary-text-color); font-size: 0.9em; margin-top: 6px; overflow-wrap: anywhere; }
        .msg.bad { color: var(--error-color, #db4437); }
        .chips { display: flex; gap: 6px; flex-wrap: wrap; margin: 6px 0; }
        h3 { margin: 8px 0 0; font-size: 0.95em; font-weight: 500; }
        button, select { font: inherit; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--divider-color); cursor: pointer;
                         background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }
        select { background: var(--card-background-color, #fff); color: var(--primary-text-color); padding: 5px 8px; }
        button.second, button.chip { background: none; color: var(--primary-text-color); }
        button.chip { border-radius: 16px; padding: 4px 12px; }
        button.chip.on { background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); border-color: var(--primary-color, #03a9f4); }
        button:disabled, select:disabled { opacity: .5; cursor: default; }
      </style>
      <ha-card></ha-card>`;
    const card = root.querySelector("ha-card");
    const mk = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
    const head = mk("div", "row");
    const text = mk("div", "text");
    text.append(mk("div", "label", "Inverter"), mk("div", "big", view.inverter || "Unknown"));
    head.append(text);
    const btn = mk("button", this._open ? "second" : "", this._open ? "Close" : "Override");
    btn.disabled = !view.canAct || this._busy;
    if (view.blocked) btn.title = view.blocked;
    btn.addEventListener("click", () => { this._open = !this._open; this._msg = null; this._render(); });
    head.append(btn);
    card.append(head);
    if (view.active) {
      const b = mk("div", "on-banner row");
      b.append(mk("div", "text", `Manual override: ${view.text}`));
      const cancel = mk("button", "second", "Cancel override");
      cancel.disabled = !view.canCancel || this._busy;
      cancel.addEventListener("click", () => this._fire({ clear: true }));
      b.append(cancel);
      card.append(b);
    }
    if (this._open) {
      const c = this._choice;
      const panel = mk("div", "panel");
      const chips = (list, current, set) => {
        const box = mk("div", "chips");
        list.forEach((o) => {
          const on = o.key === current;
          const ch = mk("button", "chip" + (on ? " on" : ""), o.label);
          ch.setAttribute("aria-pressed", on ? "true" : "false");
          ch.addEventListener("click", () => { set(o.key); this._render(); });
          box.append(ch);
        });
        return box;
      };
      panel.append(mk("h3", "", "Switch the inverter to"), chips(OVERRIDE_MODES, c.mode, (k) => { c.mode = k; }));
      panel.append(mk("h3", "", "For"), chips(OVERRIDE_PERIODS, c.period, (k) => { c.period = k; }));
      if (c.period === "slots") {
        const sel = mk("select");
        for (let n = 1; n <= OVERRIDE_MAX_SLOTS; n += 1) {
          const o = mk("option", "", n === 1 ? "1 half-hour (to the end of this one)" : `${n} half-hours (${n / 2} h)`);
          o.value = String(n);
          if (n === Number(c.slots)) o.selected = true;
          sel.append(o);
        }
        sel.addEventListener("change", () => { c.slots = Number(sel.value); this._render(); });
        panel.append(sel);
      } else if (c.period === "until") {
        const opts = overrideEndOptions(new Date(), tz);
        if (!c.until || !opts.some((o) => o.iso === c.until)) c.until = opts[0].iso;
        const sel = mk("select");
        opts.forEach((o) => { const op = mk("option", "", o.label); op.value = o.iso; if (o.iso === c.until) op.selected = true; sel.append(op); });
        sel.addEventListener("change", () => { c.until = sel.value; this._render(); });
        panel.append(sel);
      }
      panel.append(mk("div", "sub", overrideSummary(c, view.priceNow)));
      const go = mk("button", "", this._busy ? "Applying…" : "Apply");
      go.disabled = this._busy || !overridePayload(c);
      go.addEventListener("click", () => this._fire(c));
      const act = mk("div", "row");
      act.style.marginTop = "8px";
      act.append(go);
      panel.append(act);
      card.append(panel);
    }
    if (this._msg) card.append(mk("div", "msg" + (this._msg.ok ? "" : " bad"), this._msg.text));
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-override-card")) {
  customElements.define("powerengine-override-card", PowerEngineOverrideCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-override-card", name: "PowerEngine override",
    description: "What the inverter is doing, with a button to override it for a while." });
}

// --- Health findings with Dismiss, and PowerEngine's log (Health tab) -------------------------------------------
function escHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function logWhen(iso, now) {
  const d = new Date(iso);
  if (isNaN(d)) return iso || "";
  const p = (n) => String(n).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const today = (now || new Date()).toDateString() === d.toDateString();
  return today ? hm : `${d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })} ${hm}`;
}

function logRows(attrs, warningsOnly) {
  const a = attrs || {};
  return (warningsOnly ? a.warnings : a.recent) || [];
}

class PowerEngineHealthCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }

  set hass(hass) {
    this._hass = hass;
    const st = hass.states["sensor.pe_diag_health"];
    const vs = hass.states[VERSION_SENSOR];
    const sig = (st ? st.last_updated + st.state : "");
    if (sig !== this._sig) {
      this._sig = sig;
      this._render();
    }
  }

  getCardSize() { return 3; }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  async _dismiss(key) {
    try {
      await this._hass.callWS({ type: "fire_event", event_type: "pe_health_dismiss", event_data: { key } });
    } catch (err) {
      this._err = "Couldn't dismiss (admin users only): " + ((err && err.message) || err);
      this._render();
    }
  }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    const st = this._hass.states["sensor.pe_diag_health"];
    const a = (st && st.attributes) || {};
    const f = a.findings || [];
    const admin = !!(this._hass.user && this._hass.user.is_admin);
    let body;
    if (st && st.state === NOT_SET_UP) {
      body = `<p><b>${NOT_SET_UP}.</b> Health checks start once PowerEngine is set up.</p>`;
    } else if (!st || !["ok", "warnings", "problems"].includes(st.state)) {
      body = "<p>Health checks run after start-up and each night.</p>";
    } else if (!f.length) {
      body = "<p><b>All clear.</b> Inputs look healthy and yesterday's data adds up.</p>";
    } else {
      body = `<p><b>${f.length} thing${f.length === 1 ? "" : "s"} to look at${st.state === "problems" ? " (including problems)" : ""}:</b></p><ul>` +
        f.map((x) => `<li><span class="lvl ${x.level === "problem" ? "p" : "w"}">${x.level === "problem" ? "Problem" : "Check"}</span>
          <b>${escHtml(x.title)}.</b> ${escHtml(x.detail)}
          ${admin && x.key ? `<button data-key="${escHtml(x.key)}">Dismiss</button>` : ""}</li>`).join("") + "</ul>";
    }
    const gone = (a.dismissed || []).length
      ? `<p class="small">Dismissed recently: ${a.dismissed.map((d) => escHtml(d.title)).join("; ")}. A new or changed finding shows again.</p>` : "";
    this.shadowRoot.innerHTML = `
      <style>
        ha-card { padding: 12px 16px; }
        ul { padding-left: 18px; margin: 4px 0; }
        li { margin: 6px 0; }
        .lvl { font-size: 0.8em; padding: 1px 6px; border-radius: 8px; margin-right: 4px; color: #fff; }
        .lvl.p { background: var(--error-color, #db4437); }
        .lvl.w { background: var(--warning-color, #ffa600); }
        button { font: inherit; font-size: 0.85em; margin-left: 6px; padding: 2px 10px; border-radius: 6px;
                 border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); cursor: pointer; }
        .small, .err { color: var(--secondary-text-color); font-size: 0.85em; }
        .err { color: var(--error-color, #db4437); }
      </style>
      <ha-card>${body}${gone}${this._err ? `<p class="err">${escHtml(this._err)}</p>` : ""}</ha-card>`;
    this.shadowRoot.querySelectorAll("button[data-key]").forEach((b) =>
      b.addEventListener("click", () => this._dismiss(b.dataset.key)));
  }
}

class PowerEngineLogCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    this._warn = this._config.warnings_only !== false;
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }

  set hass(hass) {
    this._hass = hass;
    const st = hass.states["sensor.pe_diag_log"];
    const sig = st ? st.last_updated : "";
    if (sig !== this._sig) {
      this._sig = sig;
      this._render();
    }
  }

  getCardSize() { return 6; }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    const st = this._hass.states["sensor.pe_diag_log"];
    const rows = logRows(st && st.attributes, this._warn);
    const n = (st && st.attributes && st.attributes.warning_count) || 0;
    this.shadowRoot.innerHTML = `
      <style>
        ha-card { padding: 12px 16px; }
        .top { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
        .top b { flex: 1; }
        button { font: inherit; font-size: 0.85em; padding: 3px 10px; border-radius: 6px; cursor: pointer;
                 border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); }
        button.on { background: var(--primary-color); color: var(--text-primary-color, #fff); }
        table { width: 100%; border-collapse: collapse; font-size: 0.88em; }
        td { padding: 3px 6px 3px 0; vertical-align: top; border-top: 1px solid var(--divider-color); }
        td.t { white-space: nowrap; color: var(--secondary-text-color); width: 1%; }
        tr.W td.m, tr.E td.m { color: var(--warning-color, #ffa600); }
        tr.E td.m { color: var(--error-color, #db4437); }
        .none { color: var(--secondary-text-color); }
      </style>
      <ha-card>
        <div class="top"><b>PowerEngine log</b>
          <button class="w ${this._warn ? "on" : ""}">Warnings (${n})</button>
          <button class="a ${this._warn ? "" : "on"}">All recent</button></div>
        ${rows.length ? `<table>${rows.map((r) => `<tr class="${escHtml(r.l)}"><td class="t">${escHtml(logWhen(r.t))}</td>
          <td class="m">${escHtml(r.m)}</td></tr>`).join("")}</table>`
          : `<p class="none">${st ? "Nothing to show." : "The log appears once PowerEngine 0.9.49 or later is running."}</p>`}
        <p class="none">Newest first; the full log is in the diagnostics export.</p>
      </ha-card>`;
    this.shadowRoot.querySelector("button.w").addEventListener("click", () => { this._warn = true; this._render(); });
    this.shadowRoot.querySelector("button.a").addEventListener("click", () => { this._warn = false; this._render(); });
  }
}

if (typeof customElements !== "undefined") {
  if (!customElements.get("powerengine-health-card")) customElements.define("powerengine-health-card", PowerEngineHealthCard);
  if (!customElements.get("powerengine-log-card")) customElements.define("powerengine-log-card", PowerEngineLogCard);
}

/* ------------------------------------------------------------ waterfall card
 * The Costs page's savings waterfall: what each feature saved, period by period (from sensor.pe_cost_waterfall's
 * `periods` attribute, built by pe_core.costs.waterfall).
 *   type: custom:powerengine-waterfall-card
 *   entity: sensor.pe_cost_waterfall
 *   period: week            (today | yesterday | week | month | days30 | custom; a button row also switches it)
 *
 * "Custom" totals any range of dates inside the last 31 days from the sensor's `daily` rows, with the same
 * steps the app builds for the fixed periods (pe_core.costs._steps_for).
 */

function waterfallRows(steps) {
  // steps: [{label, kind, value}] (kind: total | subtotal | step). Returns [{label, kind, from, to, value}]:
  // a total/subtotal bar runs from 0 to its value and resets the running total; a step bar floats between the
  // running total before and after it.
  let running = 0;
  return (steps || []).map((s) => {
    if (s.kind === "total" || s.kind === "subtotal") {
      running = s.value;
      return { label: s.label, kind: s.kind, from: 0, to: s.value, value: s.value };
    }
    const from = running;
    running += s.value;
    return { label: s.label, kind: s.kind, from, to: running, value: s.value };
  });
}

function waterfallScale(rows) {
  // The x-axis range for a set of rows: always includes 0 (so a day you earned money still shows the zero line).
  let min = 0;
  let max = 0;
  for (const r of rows) {
    min = Math.min(min, r.from, r.to);
    max = Math.max(max, r.from, r.to);
  }
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.08 || 1;
  return { min: min - pad, max: max + pad };
}

const WATERFALL_PERIODS = [
  { key: "today", label: "Today" },
  { key: "yesterday", label: "Yesterday" },
  { key: "week", label: "7 days" },
  { key: "month", label: "This month" },
  { key: "days30", label: "30 days" },
  { key: "custom", label: "Custom" },
];

const WATERFALL_FIELDS = ["none", "solar", "tariff", "actual_adj", "carry", "events_metered", "axle_income", "free_metered"];

function waterfallCustom(daily, from, to, names) {
  // The steps for the days from..to (YYYY-MM-DD, inclusive) out of the app's per-day rows.
  return waterfallSteps((daily || []).filter((d) => d.date >= from && d.date <= to), names);
}

function waterfallSteps(chosen, names) {
  // The steps for some days' rows. Mirrors pe_core.costs._steps_for: each running total is rounded once, so steps
  // and totals chain to the penny.
  const sums = {};
  for (const k of WATERFALL_FIELDS) sums[k] = chosen.reduce((a, d) => a + (d[k] || 0), 0);
  const r2 = (x) => Math.round(x * 100) / 100 + 0;
  const nm = Object.assign({ tariff: "tariff", event: "Event" }, names);
  const r0 = r2(sums.none);
  const r1 = r2(sums.solar);
  const rTariff = r2(sums.tariff);
  const r5 = r2(sums.actual_adj + sums.carry);
  const r6 = r2(sums.actual_adj + sums.carry + sums.events_metered - sums.axle_income);
  const steps = [
    { label: "No solar or battery", kind: "total", value: r0 },
    { label: "Solar", kind: "step", value: r2(r1 - r0) },
    { label: nm.tariff, kind: "step", value: r2(rTariff - r1) },
    { label: "PowerEngine", kind: "step", value: r2(r5 - rTariff) },
  ];
  if (r2(sums.events_metered - sums.axle_income) !== 0) {
    // named after what happened: a grid event (it pays), free power, or both
    const label = !r2(sums.axle_income) ? "Free power" : r2(sums.free_metered) ? `${nm.event} & free power` : nm.event;
    steps.push({ label, kind: "step", value: r2(r6 - r5) });
  }
  const verb = r6 < -0.005 ? "You were paid" : "You paid";
  steps.push({ label: r2(sums.axle_income) > 0 ? `${verb} (after ${nm.event} payments)` : verb, kind: "total", value: r6 });
  return { days: costsDayCount(chosen), from: chosen.length ? chosen[0].date : null,
           to: chosen.length ? costsLastDate(chosen[chosen.length - 1]) : null, steps };
}


/* ------------------------------------------------------------ the Costs page's shared period
 * One choice of period (Today, Yesterday, 7 days, This month, 30 days, or two dates) for every card on the Costs page
 * that shows a period: the picker card sets it, the others follow. Kept in this browser (localStorage, tried and
 * caught) and announced on `window` so cards on the page redraw together. All of it is worked out from the per-day rows
 * the app publishes (sensor.pe_cost_waterfall `daily`).
 */
const COSTS_PERIOD_KEY = "powerengine-costs-period";
const COSTS_PERIOD_EVENT = "powerengine-costs-period";
const COSTS_PERIOD_LABELS = { today: "Today so far", yesterday: "Yesterday", week: "Last 7 days", month: "This month so far", days30: "Last 30 days" };

function costsPeriodLoad() {
  try {
    const raw = JSON.parse(localStorage.getItem(COSTS_PERIOD_KEY) || "null");
    if (raw && WATERFALL_PERIODS.some((p) => p.key === raw.key)) return raw;
  } catch (e) { /* no storage */ }
  return { key: "week" };
}
function costsPeriodSet(sel) {
  try { localStorage.setItem(COSTS_PERIOD_KEY, JSON.stringify(sel)); } catch (e) { /* private mode: it still works for now */ }
  window.dispatchEvent(new CustomEvent(COSTS_PERIOD_EVENT, { detail: sel }));
}

function costsDayLabel(date) {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? String(date) : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

// The older days the app publishes by column (COSTS_HISTORY_SENSORS; see costs.history_pack), back to rows.
const COSTS_EVENTS_SENSOR = "sensor.pe_event_months";   // EVENT_MONTHS_SENSOR, needed before that is declared
const COSTS_HISTORY_SENSORS = ["sensor.pe_cost_history", "sensor.pe_cost_history_2", "sensor.pe_cost_history_3",
  "sensor.pe_cost_history_weeks", "sensor.pe_cost_history_weeks_2"];   // the last two: one row a week (`n` days)

// A row is a day, or (older history) a week: dated its Monday, holding `n` days.
function costsLastDate(r) {
  if (!r.n) return r.date;
  const d = new Date(`${r.date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 6);
  return d.toISOString().slice(0, 10);
}
function costsRowDates(r) {
  if (!r.n) return [r.date];
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(`${r.date}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().slice(0, 10);
  });
}
function costsDayCount(rows) { return (rows || []).reduce((a, r) => a + (r.n || 1), 0); }
function costsRowLabel(r) { return r.n ? `Week of ${costsDayLabel(r.date)}` : costsDayLabel(r.date); }

function costsHistoryRows(attrs) {
  const a = attrs || {};
  if (!a.from || !Array.isArray(a.d) || !Array.isArray(a.f) || !Array.isArray(a.x)) return [];
  const [y, m, d] = String(a.from).split("-").map(Number);
  return a.d.map((off, i) => {
    const row = { date: new Date(Date.UTC(y, m - 1, d + off)).toISOString().slice(0, 10), done: true };
    a.f.forEach((k, j) => { row[k] = (a.x[j] || [])[i] || 0; });
    return row;
  });
}

/** Every day the app has figures for, oldest first: the older days from the history sensors, then the waterfall
 *  sensor's own (about the last month, today included). Pure. */
function costsDaily(states, entity) {
  const st = states || {};
  const wf = st[entity || "sensor.pe_cost_waterfall"];
  const recent = (wf && wf.attributes && wf.attributes.daily) || [];
  const cut = recent.length ? recent[0].date : "9999-99-99";
  const older = COSTS_HISTORY_SENSORS.flatMap((id) => costsHistoryRows(st[id] && st[id].attributes))
    .filter((r) => r.date < cut).sort((p, q) => (p.date < q.date ? -1 : 1));
  return older.concat(recent);
}

function costsRange(sel, daily) {
  // The days a period covers: {key, label, rows, from, to}. As the app's own periods: Yesterday, 7 days, 30 days and
  // This month count complete days only; Today is the unfinished day; two dates take every day between them.
  const all = Array.isArray(daily) ? daily : [];
  const done = all.filter((d) => d.done);
  const key = (sel && sel.key) || "week";
  let rows;
  if (key === "today") rows = all.slice(-1).filter((d) => !d.done);
  else if (key === "yesterday") rows = done.slice(-1);
  else if (key === "days30") rows = done.slice(-30);
  else if (key === "month") {
    const month = all.length ? all[all.length - 1].date.slice(0, 7) : "";
    rows = done.filter((d) => d.date.startsWith(month));
  } else if (key === "custom") {
    const from = (sel && sel.from) || (all.length ? all[Math.max(0, all.length - 7)].date : "");
    const to = (sel && sel.to) || (all.length ? all[all.length - 1].date : "");
    rows = all.filter((d) => costsLastDate(d) >= from && d.date <= to);          // a week counts if any of it is in
  } else rows = done.slice(-7);
  const from = rows.length ? rows[0].date : null;
  const to = rows.length ? costsLastDate(rows[rows.length - 1]) : null;
  let label = COSTS_PERIOD_LABELS[key];
  if (key === "custom") label = from ? (from === to ? costsDayLabel(from) : `${costsDayLabel(from)} to ${costsDayLabel(to)}`) : "Those dates";
  return { key: key === "custom" || COSTS_PERIOD_LABELS[key] ? key : "week", label: label || COSTS_PERIOD_LABELS.week, rows, from, to };
}

function costsSteps(range, names) {
  return waterfallSteps(range.rows, names);
}

function stepValue(steps, label) {
  const s = steps.find((x) => x.label === label);
  return s ? s.value : 0;
}

/** The sentences under the picker for the chosen period. `today` is {halfHours, axle:{kwh,gross,net}, free:{kwh,net},
 *  lastEvent:{time,end}} from the day-so-far sensors, used when the period includes today. Pure. */
function costsSummary(range, names, today) {
  const nm = Object.assign({ tariff: "tariff", event: "Event" }, names);
  if (!range.rows.length) {
    return [range.key === "today" ? "Nothing recorded yet today." : "No complete days yet. The savings appear after the first full day."];
  }
  const steps = costsSteps(range, nm).steps;
  const paid = steps[steps.length - 1].value;
  const hasEvent = /payments\)$/.test(steps[steps.length - 1].label);
  const none = stepValue(steps, "No solar or battery");
  const withSolarTariff = none + stepValue(steps, "Solar") + stepValue(steps, nm.tariff);
  const pe = stepValue(steps, "PowerEngine");
  const money = (v) => gbp(Math.abs(v));
  const lead = paid < -0.005 ? `${range.label}: you were paid ${money(paid)}` : `${range.label}: you paid ${money(paid)}`;
  const out = [`**${lead}**${hasEvent ? ` after ${nm.event}'s payments` : ""}. With no solar or battery it would have been ${gbp(none)}, with solar and your ${nm.tariff} alone ${gbp(withSolarTariff)}. **The battery and PowerEngine saved ${gbp(-pe)}** on top of that.`];
  const hasToday = range.rows.some((d) => !d.done);
  if (hasToday && today) {
    if (today.halfHours) out.push(`Today covers ${today.halfHours} of the day's 48 half-hours, with the standing charge for the whole day.`);
    if (today.axle) {
      const pays = toNumber(today.axle.pay) === null
        ? `paid you ${gbp(today.axle.gross)}`                                            // an app from before the two were kept apart
        : `paid ${gbp(today.axle.pay)}, and the export rate adds ${gbp(toNumber(today.axle.gross) - toNumber(today.axle.pay))}`;
      out.push(`${nm.event} exported ${today.axle.kwh} kWh today and ${pays} (${gbp(today.axle.net)} net of the battery energy it used).${today.lastEvent ? ` The last event ran from ${today.lastEvent.time} to ${today.lastEvent.end}.` : ""}`);
    }
    if (today.free) out.push(`Free power today: ${today.free.kwh} kWh, a net ${gbp(today.free.net)}.`);
  }
  return out;
}

/** What the day-so-far sensors say, for costsSummary. */
function costsTodayInfo(states) {
  const t = states && states["sensor.pe_cost_today"];
  const a = (t && t.attributes) || {};
  const ev = a.events || {};
  const e = states && states["sensor.pe_event_last"];
  const ea = (e && e.attributes) || {};
  const todayIso = new Date().toLocaleDateString("en-CA");
  let last = null;
  if (ea.type === "axle" && ea.date === todayIso && ea.time && ea.end) {
    const end = new Date(ea.end);
    last = { time: ea.time, end: Number.isNaN(end.getTime()) ? "" : end.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) };
    if (!last.end) last = null;
  }
  return { halfHours: toNumber(a.half_hours), axle: ev.axle || null, free: ev.free_power || null, lastEvent: last };
}

/** Per day, how the PowerEngine step splits (the app's cost book): energy carried in, the battery itself, timing. */
function peParts(row) {
  const num = (v) => toNumber(v) || 0;
  const carried = -num(row.carry);
  const plain = num(row.tariff) - num(row.self_use_adj);
  const timing = num(row.self_use_adj) - num(row.actual_adj);
  return { carried, plain, timing, total: carried + plain + timing };
}

/** The chart's five bars for a day: what it would have cost with no solar or battery, with solar, with the tariff, as
 *  PowerEngine ran it, and the net cost after events. Pure. */
function costsBars(row) {
  const num = (v) => toNumber(v) || 0;
  const pe = num(row.actual_adj) + num(row.carry);
  return [
    { key: "none", label: "No solar or battery", value: num(row.none) },
    { key: "solar", label: "Solar", value: num(row.solar) },
    { key: "tariff", label: "Tariff", value: num(row.tariff) },
    { key: "pe", label: "PowerEngine", value: pe },
    { key: "net", label: "Net cost", value: pe + num(row.events_metered) - num(row.axle_income) },
  ];
}

// A long period is shown by week or by month: hundreds of bars and rows can't be read.
const COSTS_GROUPINGS = [{ key: "day", label: "By day" }, { key: "week", label: "By week" }, { key: "month", label: "By month" }];
const COSTS_DAYS_UP_TO = 31;           // days: more than this is grouped by week
const COSTS_WEEKS_UP_TO = 120;         // days: more than this is grouped by month

/** How a period of `n` days is shown: the person's choice, else by its length. Pure. */
function costsGrouping(n, choice) {
  if (COSTS_GROUPINGS.some((g) => g.key === choice)) return choice;
  return n <= COSTS_DAYS_UP_TO ? "day" : n <= COSTS_WEEKS_UP_TO ? "week" : "month";
}

/** Day rows (oldest first) put together by week (Monday to Sunday) or calendar month: [{key, label, short, rows}],
 *  oldest first. The labels cover only the days there are. Pure. */
function costsGroups(rows, mode) {
  const out = [];
  const at = (date) => new Date(`${date}T12:00:00Z`);
  const fmt = (date, opts) => at(date).toLocaleDateString("en-GB", Object.assign({ timeZone: "UTC" }, opts));
  for (const r of rows || []) {
    let key = r.date;
    if (mode === "month") key = r.date.slice(0, 7);
    else if (mode === "week") {
      const d = at(r.date);
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
      key = d.toISOString().slice(0, 10);
    }
    let g = out[out.length - 1];
    if (!g || g.key !== key) { g = { key, rows: [] }; out.push(g); }
    g.rows.push(r);
  }
  for (const g of out) {
    const first = g.rows[0].date;
    const last = costsLastDate(g.rows[g.rows.length - 1]);
    if (mode === "month") {
      g.label = fmt(first, { month: "long", year: "numeric" });
      g.short = fmt(first, { month: "short" });
    } else if (mode === "week") {
      g.label = first === last ? fmt(first, { day: "numeric", month: "short" })
        : `${fmt(first, { day: "numeric", month: "short" })} to ${fmt(last, { day: "numeric", month: "short" })}`;
      g.short = fmt(first, { day: "numeric", month: "short" });
    } else {
      g.label = costsRowLabel(g.rows[0]);
      g.short = fmt(first, rows.length > 10 ? { day: "numeric" } : { weekday: "short", day: "numeric" });
    }
  }
  return out;
}

/** The chart's five bars for several days together. Pure. */
function costsGroupBars(rows) {
  const all = rows.map((r) => costsBars(r));
  return costsBars({}).map((b, k) => ({ key: b.key, label: b.label, value: all.reduce((a, x) => a + x[k].value, 0) }));
}

/** The grid events' exported kWh by day, from the listed days with events (the last three months):
 *  {byDate: {date: kWh}, since: "YYYY-MM" or null}. Pure. */
function costsEventDays(attrs) {
  const months = (attrs && Array.isArray(attrs.months) ? attrs.months : []).filter((m) => Array.isArray(m.ev_days));
  const byDate = {};
  for (const d of months.flatMap((m) => m.ev_days)) if (toNumber(d[1])) byDate[d[0]] = toNumber(d[1]);
  return { byDate, since: months.length ? months[0].month : null };
}

/** What a set of days exported in grid events: {n, kwh}, or null when some of them are older than the list. Pure. */
function costsEventsOf(rows, events) {
  if (!events || !events.since || !rows.length || rows[0].date.slice(0, 7) < events.since) return null;
  const kwh = rows.flatMap((r) => costsRowDates(r).map((d) => events.byDate[d])).filter((v) => v);
  return { n: kwh.length, kwh: kwh.reduce((a, v) => a + v, 0) };
}

function inRange(date, range) {
  return !!range.from && date >= range.from && date <= range.to;
}

/** A card that redraws when the shared period changes. */
function followPeriod(proto) {
  const connected = proto.connectedCallback;
  const disconnected = proto.disconnectedCallback;
  proto.connectedCallback = function () {
    if (connected) connected.call(this);
    if (!this._config || !this._config.shared) return;
    this._onPeriod = () => { this._sel = null; this._sig = null; if (this._hass) this._render(); };
    window.addEventListener(COSTS_PERIOD_EVENT, this._onPeriod);
  };
  proto.disconnectedCallback = function () {
    if (disconnected) disconnected.call(this);
    if (this._onPeriod) window.removeEventListener(COSTS_PERIOD_EVENT, this._onPeriod);
  };
}

function pct(v, scale) {
  // Maps a value to a 0-100 position given a {min, max} scale (from waterfallScale). Pure; used to place bars,
  // the zero line and connectors as percentages inside a relatively-positioned track.
  const span = scale.max - scale.min;
  if (!span) return 50;
  return ((v - scale.min) / span) * 100;
}

const WATERFALL_SHORT = {
  "No solar or battery": "No solar/ battery",
  "Battery on self-use": "Self-use battery",
  "Day-to-day cost": "Day-to-day",
  "Battery carry-over": "Carry-over",
};

function shownValue(row) {
  // The number printed for a bar. A period you were paid for says "You were paid" and shows the amount without a minus.
  return row.kind === "total" && /^You were paid/.test(row.label) ? -row.value : row.value;
}

function waterfallBreak(label) {
  return escHtml(label).replace("PowerEngine", "Power<wbr>Engine");
}

function waterfallShortLabel(label) {
  // A label that fits a narrow column on a phone ("You paid (after <event> payments)" -> "You paid").
  const l = String(label || "");
  if (WATERFALL_SHORT[l]) return WATERFALL_SHORT[l];
  if (l.startsWith("You paid")) return "You paid";
  if (l.startsWith("You were paid")) return "You were paid";
  if (/(^| )tariff$/.test(l)) return "Tariff";                       // "EDF tariff", "Octopus tariff", plain "tariff"
  if (l.endsWith(" & free power")) return "Events";                  // both kinds: neither name alone is true
  return l;
}

function compactGbp(v) {
  // £ for a narrow column: whole pounds from £10, else one decimal ("£37", "−£7.7", "£0.4").
  const n = Math.abs(v) < 0.05 ? 0 : v;
  const a = Math.abs(n);
  return (n < 0 ? "−£" : "£") + (a >= 10 ? Math.round(a).toString() : a.toFixed(1));
}

class PowerEngineWaterfallCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    if (!config || !config.entity) throw new Error("entity is required");
    this._config = config;
    this._period = config.period || "week";
    this._range = null;           // {from, to} for the custom period; filled in from the sensor's days
    if (config.shared) this._period = costsPeriodLoad().key;
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }

  set hass(hass) {
    this._hass = hass;
    const st = hass.states[this._config && this._config.entity];
    const sig = (st ? st.last_updated : "") + "|" + this._period;
    if (sig !== this._sig) {
      this._sig = sig;
      this._render();
    }
  }

  getCardSize() { return 6; }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  _setPeriod(key) {
    this._period = key;
    this._sel = null;
    if (key === "custom") this._range = this._range || this._defaultRange();
    const st = this._hass && this._hass.states[this._config.entity];
    this._sig = (st ? st.last_updated : "") + "|" + key;
    this._render();
  }

  _daily() {
    return costsDaily(this._hass && this._hass.states, this._config.entity);
  }

  _defaultRange() {
    // the last 7 days the app has figures for
    const d = this._daily();
    return d.length ? { from: d[Math.max(0, d.length - 7)].date, to: d[d.length - 1].date } : null;
  }

  _setRange(which, value) {
    if (!value) return;
    const r = Object.assign({}, this._range || this._defaultRange());
    r[which] = value;
    if (r.from > r.to) { if (which === "from") r.to = value; else r.from = value; }     // keep from <= to
    this._range = r;
    this._sel = null;
    this._render();
  }

  _gbp(v) {
    const s = Math.abs(v) < 0.005 ? 0 : v;
    return (s < 0 ? "−£" : "£") + Math.abs(s).toFixed(2);
  }

  _render() {
    if (!this.shadowRoot || !this._hass || !this._config) return;
    const st = this._hass.states[this._config.entity];
    const periods = (st && st.attributes && st.attributes.periods) || {};
    const daily = this._daily();
    if (this._config.shared) return this._renderShared(st, daily);
    const custom = this._period === "custom";
    if (custom && !this._range) this._range = this._defaultRange();
    const p = custom
      ? (this._range && daily.length ? waterfallCustom(daily, this._range.from, this._range.to, st.attributes.names) : null)
      : periods[this._period];
    const picker = custom && daily.length
      ? `<div class="range"><label>From <input type="date" data-range="from" value="${escHtml(this._range.from)}" min="${escHtml(daily[0].date)}" max="${escHtml(daily[daily.length - 1].date)}"></label>
           <label>To <input type="date" data-range="to" value="${escHtml(this._range.to)}" min="${escHtml(daily[0].date)}" max="${escHtml(daily[daily.length - 1].date)}"></label></div>`
      : "";
    const buttons = WATERFALL_PERIODS.map((w) =>
      `<button data-period="${w.key}" class="${w.key === this._period ? "on" : ""}">${escHtml(w.label)}</button>`).join("");

    if (!st || !p || !p.days) {
      this.shadowRoot.innerHTML = `
        <style>${this._css()}</style>
        <ha-card class="wf"><div class="top">${buttons}</div>${picker}<p class="none">${this._noneText(custom, daily)}</p></ha-card>`;
      this._wire();
      return;
    }

    const rows = waterfallRows(p.steps);
    const scale = waterfallScale(rows);
    const zeroPct = pct(0, scale);
    // columns left to right: the starting total, the steps cascading down, the final total on the right
    const cols = rows.map((r, i) => {
      let cls = "neutral";
      if (r.kind === "step") cls = r.value <= 0 ? "good" : "bad";
      if (r.kind === "total" && i === rows.length - 1) cls = "final";
      const lo = pct(Math.min(r.from, r.to), scale);
      const hi = pct(Math.max(r.from, r.to), scale);
      const height = Math.max(0.8, hi - lo);
      // dashed line from the previous bar's end level across the gap to this bar
      const conn = i > 0 ? `<div class="conn" style="bottom:${pct(rows[i - 1].to, scale)}%"></div>` : "";
      const shown = shownValue(r);
      const full = this._gbp(shown);
      return `
        <div class="col${this._sel === i ? " sel" : ""}" data-i="${i}" title="${escHtml(r.label)}: ${full}">
          ${conn}
          <div class="bar ${cls}" style="bottom:${lo}%; height:${height}%"></div>
          <div class="v" style="bottom:${hi}%"><span class="full">${full}</span><span class="short">${compactGbp(shown)}</span></div>
        </div>`;
    }).join("");
    const labels = rows.map((r) =>
      `<div class="lbl" data-i="${rows.indexOf(r)}"><span class="full">${waterfallBreak(r.label)}</span><span class="short">${waterfallBreak(waterfallShortLabel(r.label))}</span></div>`).join("");
    const n = rows.length;

    this.shadowRoot.innerHTML = `
      <style>${this._css()}</style>
      <ha-card class="wf">
        <div class="top">${buttons}</div>
        ${picker}
        <div class="selinfo">${this._sel != null && rows[this._sel]
          ? `<b>${escHtml(rows[this._sel].label)}:</b> ${this._gbp(shownValue(rows[this._sel]))}`
          : "Tap a column for its name and exact value."}</div>
        <div class="plot" style="grid-template-columns: repeat(${n}, 1fr)">
          <div class="zero" style="bottom:${zeroPct}%"></div>
          ${cols}
        </div>
        <div class="labels" style="grid-template-columns: repeat(${n}, 1fr)">${labels}</div>
        <p class="caption">${escHtml(p.from === p.to ? p.from : `${p.from}–${p.to}`)}, ${p.days} day${p.days === 1 ? "" : "s"}${this._period === "today" || (custom && p.to === daily[daily.length - 1].date && !daily[daily.length - 1].done) ? " (today so far, with the whole day's standing charge)" : ""}. Green steps saved money; orange ones cost money.</p>
      </ha-card>`;
    this._wire();
  }

  _renderShared(st, daily) {
    // The Costs page: the period is the page's (see costsRange), so there are no buttons here.
    const range = costsRange(costsPeriodLoad(), daily);
    if (!st || !range.rows.length) {
      this.shadowRoot.innerHTML = `<style>${this._css()}</style><ha-card class="wf"><p class="none">${escHtml(range.key === "today" ? "Nothing recorded yet today." : "No days to show for this period yet.")}</p></ha-card>`;
      return;
    }
    const p = costsSteps(range, st.attributes.names);
    const rows = waterfallRows(p.steps);
    const scale = waterfallScale(rows);
    const zeroPct = pct(0, scale);
    const cols = rows.map((r, i) => {
      let cls = "neutral";
      if (r.kind === "step") cls = r.value <= 0 ? "good" : "bad";
      if (r.kind === "total" && i === rows.length - 1) cls = "final";
      const lo = pct(Math.min(r.from, r.to), scale);
      const hi = pct(Math.max(r.from, r.to), scale);
      const conn = i > 0 ? `<div class="conn" style="bottom:${pct(rows[i - 1].to, scale)}%"></div>` : "";
      const shown = shownValue(r);
      return `<div class="col${this._sel === i ? " sel" : ""}" data-i="${i}" tabindex="0" role="button" aria-label="${escHtml(r.label)}: ${this._gbp(shown)}" title="${escHtml(r.label)}: ${this._gbp(shown)}">${conn}<div class="bar ${cls}" style="bottom:${lo}%; height:${Math.max(0.8, hi - lo)}%"></div><div class="v" style="bottom:${hi}%"><span class="full">${this._gbp(shown)}</span><span class="short">${compactGbp(shown)}</span></div></div>`;
    }).join("");
    const labels = rows.map((r, i) => `<div class="lbl" data-i="${i}"><span class="full">${waterfallBreak(r.label)}</span><span class="short">${waterfallBreak(waterfallShortLabel(r.label))}</span></div>`).join("");
    const n = rows.length;
    const today = range.rows.some((d) => !d.done) ? " (today so far, with the whole day's standing charge)" : "";
    this.shadowRoot.innerHTML = `
      <style>${this._css()}</style>
      <ha-card class="wf">
        <div class="selinfo">${this._sel != null && rows[this._sel] ? `<b>${escHtml(rows[this._sel].label)}:</b> ${this._gbp(shownValue(rows[this._sel]))}` : "Tap a column for its name and exact value."}</div>
        <div class="plot" style="grid-template-columns: repeat(${n}, 1fr)"><div class="zero" style="bottom:${zeroPct}%"></div>${cols}</div>
        <div class="labels" style="grid-template-columns: repeat(${n}, 1fr)">${labels}</div>
        <p class="caption">${escHtml(range.from === range.to ? range.from : `${range.from}–${range.to}`)}, ${costsDayCount(range.rows)} day${costsDayCount(range.rows) === 1 ? "" : "s"}${today}. Green steps saved money; orange ones cost money.</p>
      </ha-card>`;
    this._wire();
  }

  _noneText(custom, daily) {
    if (this._period === "today") return "Nothing recorded yet today.";
    if (custom && !daily.length) return "Choosing dates needs the newer PowerEngine app (0.9.183 or later).";
    if (custom) return "No days with costs in that range.";
    return "Costs appear after the first full day.";
  }

  _wire() {
    this.shadowRoot.querySelectorAll("input[data-range]").forEach((i) =>
      i.addEventListener("change", () => this._setRange(i.dataset.range, i.value)));
    this.shadowRoot.querySelectorAll("button[data-period]").forEach((b) =>
      b.addEventListener("click", () => this._setPeriod(b.dataset.period)));
    this.shadowRoot.querySelectorAll("[data-i]").forEach((el) =>
      el.addEventListener("click", () => {
        const i = Number(el.dataset.i);
        this._sel = this._sel === i ? null : i;       // tap again to clear
        this._render();
      }));
    this.shadowRoot.querySelectorAll(".col").forEach((c) => c.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      const i = c.dataset.i;
      c.click();
      this.shadowRoot.querySelector(`.col[data-i="${i}"]`)?.focus();   // the redraw replaced the column
    }));
  }

  _css() {
    return `
      ha-card.wf { display: block; padding: 12px 16px; container-type: inline-size; }
      .top { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
      button { font: inherit; font-size: 0.85em; min-height: 44px; padding: 3px 10px; border-radius: 6px; cursor: pointer;
               border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); }
      button.on { background: var(--primary-color); color: var(--text-primary-color, #fff); }
      .range { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; font-size: 0.85em; }
      .range input { font: inherit; color: var(--primary-text-color); background: none;
                     border: 1px solid var(--divider-color); border-radius: 6px; padding: 2px 6px; }
      .plot { position: relative; display: grid; column-gap: 6px; height: 220px; margin-top: 18px; }
      .col { position: relative; height: 100%; cursor: pointer; }
      .col.sel .bar { outline: 2px solid var(--primary-color); outline-offset: 1px; }
      .lbl { cursor: pointer; }
      .selinfo { min-height: 1.3em; font-size: 0.9em; color: var(--primary-text-color); margin: 2px 0 0; }
      .zero { position: absolute; left: 0; right: 0; height: 0; border-top: 1px solid var(--divider-color); }
      .bar { position: absolute; left: 15%; right: 15%; border-radius: 3px 3px 0 0; }
      .conn { position: absolute; left: calc(-15% - 6px); width: calc(30% + 6px); height: 0;
              border-top: 1px dashed var(--secondary-text-color); opacity: .6; }
      .v { position: absolute; left: -3px; right: -3px; margin-bottom: 2px; text-align: center; white-space: nowrap;
           font-size: max(11px, 0.75em); font-variant-numeric: tabular-nums; color: var(--primary-text-color); }
      .bar.neutral { background: var(--secondary-text-color); opacity: .55; }
      .bar.final { background: var(--primary-text-color); opacity: .8; }
      .bar.good { background: var(--success-color, #43a047); }
      .bar.bad { background: var(--warning-color, #fb8c00); }
      .labels { display: grid; column-gap: 6px; margin-top: 6px; }
      .lbl { text-align: center; font-size: max(11px, 0.75em); line-height: 1.2; color: var(--secondary-text-color);
             overflow-wrap: anywhere; }
      .short { display: none; }
      .none { color: var(--secondary-text-color); font-size: 0.9em; }
      .caption { color: var(--secondary-text-color); font-size: 0.85em; margin-top: 8px; }
      @container (max-width: 520px) {
        .full { display: none; }
        .short { display: inline; }
        .plot, .labels { column-gap: 3px; }
        .conn { left: calc(-15% - 3px); width: calc(30% + 3px); }
        .v, .lbl { font-size: 11px; }
      }
    `;
  }
}

followPeriod(PowerEngineWaterfallCard.prototype);

if (typeof customElements !== "undefined" && !customElements.get("powerengine-waterfall-card")) {
  customElements.define("powerengine-waterfall-card", PowerEngineWaterfallCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-waterfall-card", name: "PowerEngine savings waterfall", description: "Where the Costs page's savings came from, period by period." });
}


/* ------------------------------------------------------------ the Costs page's period picker and day-by-day card
 *   type: custom:powerengine-costs-period-card      (entity: sensor.pe_cost_waterfall)
 *   type: custom:powerengine-costs-days-card        (entity: sensor.pe_cost_waterfall)
 * The picker sets the page's period and says in words what it came to; the days card follows it.
 */
class PowerEngineCostsPeriodCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = Object.assign({ entity: "sensor.pe_cost_waterfall" }, config || {});
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }

  set hass(hass) {
    this._hass = hass;
    const ids = [this._config.entity, "sensor.pe_cost_today", "sensor.pe_event_last", ...COSTS_HISTORY_SENSORS];
    const sig = ids.map((id) => (hass.states[id] ? hass.states[id].last_updated : "")).join("|");
    if (sig !== this._sig) { this._sig = sig; this._render(); }
  }

  getCardSize() { return 3; }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  connectedCallback() {
    this._onPeriod = () => { this._sig = null; if (this._hass) this._render(); };
    window.addEventListener(COSTS_PERIOD_EVENT, this._onPeriod);
  }

  disconnectedCallback() { window.removeEventListener(COSTS_PERIOD_EVENT, this._onPeriod); }

  _pick(key) {
    const sel = { key };
    if (key === "custom") {
      const prev = costsPeriodLoad();
      const r = costsRange({ key: "week" }, this._daily());
      Object.assign(sel, { from: prev.from || r.from, to: prev.to || r.to });
    }
    costsPeriodSet(sel);
  }

  _daily() {
    return costsDaily(this._hass && this._hass.states, this._config.entity);
  }

  _setDate(which, value) {
    if (!value) return;
    const sel = Object.assign({}, costsPeriodLoad(), { key: "custom" });
    if (!sel.from || !sel.to) Object.assign(sel, costsRange({ key: "week" }, this._daily()));
    sel[which] = value;
    if (sel.from > sel.to) { if (which === "from") sel.to = value; else sel.from = value; }
    costsPeriodSet({ key: "custom", from: sel.from, to: sel.to });
  }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    const st = this._hass.states[this._config.entity];
    const daily = this._daily();
    const sel = costsPeriodLoad();
    const range = costsRange(sel, daily);
    const names = st && st.attributes && st.attributes.names;
    const lines = costsSummary(range, names, costsTodayInfo(this._hass.states));
    const buttons = WATERFALL_PERIODS.map((w) => `<button data-period="${w.key}" class="${w.key === range.key ? "on" : ""}">${escHtml(w.label)}</button>`).join("");
    const picker = range.key === "custom" && daily.length
      ? `<div class="range"><label>From <input type="date" data-range="from" value="${escHtml(range.from || sel.from || "")}" min="${escHtml(daily[0].date)}" max="${escHtml(daily[daily.length - 1].date)}"></label>
           <label>To <input type="date" data-range="to" value="${escHtml(range.to || sel.to || "")}" min="${escHtml(daily[0].date)}" max="${escHtml(daily[daily.length - 1].date)}"></label></div>`
      : "";
    const md = (s) => escHtml(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        .top { display: grid; grid-template-columns: repeat(auto-fit, minmax(5.5em, 1fr)); gap: 6px; margin-bottom: 8px; }
        button { font: inherit; font-size: 0.9em; min-height: 44px; padding: 4px 6px; white-space: nowrap; border-radius: 6px; cursor: pointer;
                 border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); }
        button.on { background: var(--primary-color); color: var(--text-primary-color, #fff); }
        .range { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; font-size: 0.9em; }
        .range input { font: inherit; color: var(--primary-text-color); background: none; border: 1px solid var(--divider-color); border-radius: 6px; padding: 2px 6px; }
        p { margin: 6px 0; line-height: 1.4; }
        .hint { color: var(--secondary-text-color); font-size: 0.8em; }
      </style>
      <div class="top">${buttons}</div>${picker}
      ${lines.map((l) => `<p>${md(l)}</p>`).join("")}
      ${daily.length ? "" : '<p class="hint">Choosing a period needs the app to have published its daily figures (0.9.183 or later).</p>'}`;
    this.shadowRoot.querySelectorAll("button[data-period]").forEach((b) => b.addEventListener("click", () => this._pick(b.dataset.period)));
    this.shadowRoot.querySelectorAll("input[data-range]").forEach((i) => i.addEventListener("change", () => this._setDate(i.dataset.range, i.value)));
  }
}

const COSTS_BAR_COLOURS = { none: "#8d6e63", solar: "#fdd835", tariff: "#26a69a", pe: "#ec407a", net: "#7e57c2" };

class PowerEngineCostsDaysCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = Object.assign({ entity: "sensor.pe_cost_waterfall", shared: true }, config || {});
    this._split = false;
    this._by = null;                       // the person's choice of grouping; null: by the period's length
    this._open = new Set();                // weeks or months opened to their days
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }

  set hass(hass) {
    this._hass = hass;
    const sig = [this._config.entity, COSTS_EVENTS_SENSOR, ...COSTS_HISTORY_SENSORS].map((id) => (hass.states[id] ? hass.states[id].last_updated : "")).join("|");
    if (sig !== this._sig) { this._sig = sig; this._render(); }
  }

  getCardSize() { return 8; }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    const st = this._hass.states[this._config.entity];
    const daily = costsDaily(this._hass.states, this._config.entity);
    const names = Object.assign({ tariff: "tariff", event: "Event" }, st && st.attributes && st.attributes.names);
    const range = costsRange(costsPeriodLoad(), daily);
    if (!range.rows.length) {
      this.shadowRoot.innerHTML = `<style>:host{display:block}.none{color:var(--secondary-text-color)}</style><p class="none">${escHtml(range.key === "today" ? "Nothing recorded yet today." : "No days to show for this period yet.")}</p>`;
      return;
    }
    const n = costsDayCount(range.rows);
    const mode = costsGrouping(n, this._by);
    const groups = costsGroups(range.rows, mode);
    const m = groups.length;
    const sel = this._selDay;
    const bars = groups.map((g) => costsGroupBars(g.rows));
    const vals = bars.flat().map((b) => b.value);
    const scale = waterfallScale([{ from: Math.min(0, ...vals), to: Math.max(0, ...vals) }]);
    const zero = pct(0, scale);
    const group = (g, i) => {
      const inner = bars[i].map((b, k) => {
        const lo = pct(Math.min(0, b.value), scale);
        const hi = pct(Math.max(0, b.value), scale);
        return `<div class="b" style="left:${k * 20}%; bottom:${lo}%; height:${Math.max(0.6, hi - lo)}%; background:${COSTS_BAR_COLOURS[b.key]}" title="${escHtml(g.label)}, ${escHtml(b.label)}: ${gbp(b.value)}"></div>`;
      }).join("");
      return `<div class="g${sel === g.key ? " sel" : ""}" data-day="${g.key}" tabindex="0" role="button" aria-label="${escHtml(g.short)}">${inner}</div>`;
    };
    const picked = groups.findIndex((g) => g.key === sel);
    const word = mode === "day" ? "day" : mode;
    const info = picked >= 0
      ? `<b>${escHtml(groups[picked].label)}:</b> ` + bars[picked].map((b) => `${escHtml(b.label)} ${gbp(b.value)}`).join(" · ")
      : `Tap a ${word} to see its five figures.`;
    const by = n > 14 ? `<div class="by">${COSTS_GROUPINGS.map((x) => `<button type="button" data-by="${x.key}" class="${x.key === mode ? "on" : ""}">${x.label}</button>`).join("")}</div>` : "";
    const legend = ["none", "solar", "tariff", "pe", "net"].map((k) => {
      const label = { none: "No solar or battery", solar: "Solar", tariff: `+ ${names.tariff}`, pe: "PowerEngine", net: "Net cost (below 0 = paid to you)" }[k];
      return `<span><i style="background:${COSTS_BAR_COLOURS[k]}"></i>${escHtml(label)}</span>`;
    }).join("");
    const cell = (v) => `<td class="num">${gbp(v)}</td>`;
    const paidCell = (v) => `<td class="num"><b>${v < -0.005 ? `paid you ${gbp(-v)}` : gbp(v)}</b></td>`;
    const stepsOf = (rows) => waterfallSteps(rows, names).steps;
    const rowCells = (steps) => {
      const ev = steps.length === 6 ? steps[4].value : 0;
      const parts = [steps[0].value, steps[1].value, steps[2].value, steps[3].value, ev];
      return parts.map(cell).join("") + paidCell(steps[steps.length - 1].value);
    };
    const split = this._split;
    const splitCells = (rows) => {
      const sum = rows.reduce((a, r) => { const p = peParts(r); return { carried: a.carried + p.carried, plain: a.plain + p.plain, timing: a.timing + p.timing, bin: a.bin + (r.bin || 0), bout: a.bout + (r.bout || 0) }; }, { carried: 0, plain: 0, timing: 0, bin: 0, bout: 0 });
      return `${cell(sum.carried)}${cell(sum.plain)}${cell(sum.timing)}<td class="num">${sum.bin.toFixed(1)} / ${sum.bout.toFixed(1)}</td>`;
    };
    const events = costsEventDays((this._hass.states[COSTS_EVENTS_SENSOR] || {}).attributes);
    const showEvents = range.rows.some((r) => events.byDate[r.date]);
    const eventCell = (rows) => {
      if (!showEvents) return "";
      const e = costsEventsOf(rows, events);
      if (!e) return '<td class="num" title="Days with events are listed for the last three months only">–</td>';
      return `<td class="num">${e.n ? `${e.kwh.toFixed(1)}${rows.length > 1 ? ` <small>(${e.n})</small>` : ""}` : ""}</td>`;
    };
    const dataRow = (cls, head, rows, attrs) => `<tr class="${cls}"${attrs || ""}><th scope="row">${head}</th>${rowCells(stepsOf(rows))}${eventCell(rows)}${split ? splitCells(rows) : ""}</tr>`;
    const dayRow = (r, cls) => dataRow(cls, `${escHtml(costsRowLabel(r))}${r.done ? "" : " (so far)"}`, [r]);
    const body = groups.slice().reverse().map((g) => {
      if (mode === "day") return dayRow(g.rows[0], "");
      const open = this._open.has(g.key);
      const soFar = g.rows.some((r) => !r.done) ? " (so far)" : "";
      const head = `<span class="tw">${open ? "▾" : "▸"}</span>${escHtml(g.label)}${soFar} <small>${costsDayCount(g.rows)} day${costsDayCount(g.rows) === 1 ? "" : "s"}</small>`;
      return dataRow("grp", head, g.rows, ` data-group="${g.key}" tabindex="0" aria-expanded="${open}"`)
        + (open ? g.rows.slice().reverse().map((r) => dayRow(r, "sub")).join("") : "");
    }).join("");
    const total = dataRow("tot", `${n} day${n === 1 ? "" : "s"}`, range.rows);
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        .legend { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 0.8em; color: var(--secondary-text-color); margin-bottom: 6px; }
        .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 4px; }
        .info { min-height: 1.3em; font-size: 0.85em; margin: 2px 0 6px; }
        .scroll { overflow-x: auto; }
        .plot { position: relative; height: 200px; display: flex; gap: ${m > 14 ? 3 : 8}px; min-width: ${Math.max(0, m * (m > 14 ? 26 : 44))}px; margin-top: 8px; }
        .by { display: flex; gap: 6px; margin: 0 0 8px; }
        .by button { font: inherit; font-size: max(11px, 0.8em); min-height: 36px; padding: 3px 12px; border-radius: 18px; cursor: pointer; border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); }
        .by button.on { background: var(--primary-color); color: var(--text-primary-color, #fff); }
        tr.grp { cursor: pointer; }
        tr.sub th { padding-left: 24px; font-weight: 400; }
        tr.sub th, tr.sub td { color: var(--secondary-text-color); }
        .tw { display: inline-block; width: 1.2em; }
        th small, td small { color: var(--secondary-text-color); font-weight: 400; }
        .g { position: relative; flex: 1; cursor: pointer; }
        .g.sel { outline: 2px solid var(--primary-color); outline-offset: 1px; }
        .b { position: absolute; width: 18%; border-radius: 2px 2px 0 0; }
        .zero { position: absolute; left: 0; right: 0; height: 0; border-top: 1px solid var(--divider-color); bottom: ${zero}%; }
        .days { display: flex; gap: ${m > 14 ? 3 : 8}px; min-width: ${Math.max(0, m * (m > 14 ? 26 : 44))}px; font-size: max(11px, 0.7em); color: var(--secondary-text-color); margin-top: 4px; }
        .days span { flex: 1; text-align: center; overflow: hidden; }
        label.split { display: inline-flex; align-items: center; min-height: 32px; gap: 6px; font-size: 0.85em; margin: 10px 0 4px; cursor: pointer; }
        table { border-collapse: collapse; width: 100%; font-size: 0.85em; }
        th, td { padding: 5px 8px; text-align: right; white-space: nowrap; border-bottom: 1px solid var(--divider-color); }
        th:first-child { text-align: left; font-weight: 500; }
        thead th { font-size: max(11px, 0.8em); font-weight: 500; color: var(--secondary-text-color); white-space: normal; vertical-align: bottom; }
        tr.tot th, tr.tot td { border-top: 2px solid var(--divider-color); font-weight: 600; }
        .small { color: var(--secondary-text-color); font-size: max(11px, 0.8em); margin: 6px 0; }
        @media (max-width: 520px) { th, td { padding: 5px 4px; } table { font-size: max(11px, 0.78em); } }
      </style>
      ${by}<div class="legend">${legend}</div>
      <div class="info">${info}</div>
      <div class="scroll"><div class="plot"><div class="zero"></div>${groups.map(group).join("")}</div><div class="days">${groups.map((g) => `<span>${escHtml(g.short)}</span>`).join("")}</div></div>
      <label class="split"><input type="checkbox" ${split ? "checked" : ""}> Show how the PowerEngine step splits</label>
      <div class="scroll"><table>
        <thead><tr><th>${mode === "day" ? "Day" : mode === "week" ? "Week" : "Month"}</th><th>No solar or battery</th><th>Solar</th><th>${escHtml(names.tariff)}</th><th>PowerEngine</th><th>${escHtml(names.event)} &amp; free power</th><th>You paid (or were paid)</th>${showEvents ? `<th>${escHtml(names.event)} export, kWh</th>` : ""}${split ? "<th>Energy carried in</th><th>The battery itself</th><th>PowerEngine's timing</th><th>Battery in / out (kWh)</th>" : ""}</tr></thead>
        <tbody>${body}${total}</tbody></table></div>
      <p class="small">The same steps as the waterfall, one row per ${word} (a negative step saved money).${mode === "day" ? "" : ` Select a ${word} to see its days.`}${showEvents ? ` Export in grid events is listed for the last three months only (in brackets: days with an event).` : ""} Each part is rounded, so a row can differ from its total by a penny.${split ? " The split: carried in is battery energy bought on an earlier day and used in this one; the battery itself is what a plain self-use battery would have saved; PowerEngine's timing is what its choices added on top (negative means it did worse than plain self-use that day)." : ""}</p>`;
    this.shadowRoot.querySelector("label.split input").addEventListener("change", (ev) => { this._split = ev.target.checked; this._render(); });
    this.shadowRoot.querySelectorAll("button[data-by]").forEach((b) => b.addEventListener("click", () => {
      this._by = b.dataset.by;
      this._selDay = null;
      this._open.clear();
      this._render();
    }));
    this.shadowRoot.querySelectorAll("tr[data-group]").forEach((row) => {
      const flip = () => { const k = row.dataset.group; if (this._open.has(k)) this._open.delete(k); else this._open.add(k); this._render(); };
      row.addEventListener("click", flip);
      row.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); flip(); } });
    });
    this.shadowRoot.querySelectorAll(".g").forEach((g) => g.addEventListener("click", () => {
      this._selDay = this._selDay === g.dataset.day ? null : g.dataset.day;
      this._render();
    }));
    this.shadowRoot.querySelectorAll(".g").forEach((g) => g.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      const day = g.dataset.day;
      g.click();
      this.shadowRoot.querySelector(`.g[data-day="${day}"]`)?.focus();
    }));
  }

  connectedCallback() {
    this._onPeriod = () => { this._selDay = null; this._by = null; if (this._open) this._open.clear(); this._sig = null; if (this._hass) this._render(); };
    window.addEventListener(COSTS_PERIOD_EVENT, this._onPeriod);
  }

  disconnectedCallback() { window.removeEventListener(COSTS_PERIOD_EVENT, this._onPeriod); }
}

if (typeof customElements !== "undefined") {
  if (!customElements.get("powerengine-costs-period-card")) customElements.define("powerengine-costs-period-card", PowerEngineCostsPeriodCard);
  if (!customElements.get("powerengine-costs-days-card")) customElements.define("powerengine-costs-days-card", PowerEngineCostsDaysCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-costs-period-card", name: "PowerEngine costs period", description: "The Costs page's period picker and a summary of the chosen period." });
  window.customCards.push({ type: "powerengine-costs-days-card", name: "PowerEngine costs by day", description: "The chosen period day by day: a chart and a table." });
}

// --- Collapsible sections -------------------------------------------------------------------------------------
// A titled, foldable group of other cards, so a long page can be shortened. Open or closed is remembered per browser
// (localStorage, tried and caught) and the cards inside are only built when the section is first opened (a chart in a
// hidden section would draw at zero width).
//   type: custom:powerengine-section-card
//   title: Reference
//   key: costs-reference      (optional, defaults to the title; names the section in the remembered state)
//   open: false               (open or closed until the person chooses, default closed)
//   cards: [ ...any cards... ]
// custom:powerengine-section-tools is a pair of "Expand all" / "Collapse all" links for every section on the page.
const SECTIONS_KEY = "powerengine-sections-open";
const SECTIONS_EVENT = "powerengine-sections";

function sectionsLoad() {
  try {
    const raw = typeof localStorage !== "undefined" ? JSON.parse(localStorage.getItem(SECTIONS_KEY) || "{}") : {};
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch (e) { return {}; }
}
function sectionsSave(state) {
  try { localStorage.setItem(SECTIONS_KEY, JSON.stringify(state)); } catch (e) { /* private mode: it still works for now */ }
}
/** Open or closed: what the person chose if they did, else the card's own default. Pure. */
function sectionOpen(state, key, dflt) {
  const v = state && state[key];
  return typeof v === "boolean" ? v : !!dflt;
}

class PowerEngineSectionCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    if (!config || !Array.isArray(config.cards) || !config.cards.length) throw new Error("cards is required");
    if (!config.title) throw new Error("title is required");
    this._config = config;
    this._key = String(config.key || config.title);
    this._built = false;
    this._build();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._inner) this._inner.hass = hass;
  }

  getCardSize() {
    const inner = this._inner && this._inner.getCardSize ? this._inner.getCardSize() : 4;
    return 1 + (this._details && this._details.open ? (typeof inner === "number" ? inner : 4) : 0);
  }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  connectedCallback() {
    this._listen = (ev) => this._set(!!(ev.detail && ev.detail.open));
    window.addEventListener(SECTIONS_EVENT, this._listen);
  }

  disconnectedCallback() {
    if (this._listen) window.removeEventListener(SECTIONS_EVENT, this._listen);
  }

  _build() {
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        .sec { border-bottom: 1px solid var(--divider-color); }
        summary { display: flex; align-items: center; gap: 8px; cursor: pointer; list-style: none; padding: 10px 4px;
                  font-size: 1.15em; font-weight: 500; color: var(--primary-text-color); }
        summary::-webkit-details-marker { display: none; }
        summary::before { content: "▸"; display: inline-block; width: 1em; color: var(--secondary-text-color);
                          transition: transform .15s; }
        details[open] > summary::before { transform: rotate(90deg); }
        .hint { margin-left: auto; font-size: 0.75em; font-weight: 400; color: var(--secondary-text-color); }
        .body { padding: 4px 0 12px; }
      </style>
      <div class="sec"><details><summary><span class="t"></span><span class="hint"></span></summary><div class="body"></div></details></div>`;
    if (this._config.boxed) {          // the new dashboard: the folded row is a card of its own, as its neighbours are
      const sec = this.shadowRoot.querySelector(".sec"), box = document.createElement("ha-card");
      sec.style.borderBottom = "none";
      sec.style.padding = "0 12px";
      sec.replaceWith(box);
      box.append(sec);
    }
    this._details = this.shadowRoot.querySelector("details");
    this._body = this.shadowRoot.querySelector(".body");
    this.shadowRoot.querySelector(".t").textContent = this._config.title;
    this.shadowRoot.querySelector(".hint").textContent = this._config.hint || "";
    this._details.open = sectionOpen(sectionsLoad(), this._key, this._config.open);
    this._details.addEventListener("toggle", () => {
      this._remember(this._details.open);
      if (this._details.open) this._fill();
    });
    if (this._details.open) this._fill();
  }

  _remember(open) {
    const state = sectionsLoad();
    state[this._key] = open;
    sectionsSave(state);
  }

  _set(open) {
    if (this._details && this._details.open !== open) this._details.open = open;     // the toggle event remembers and fills
  }

  async _fill() {
    if (this._built || !this._config) return;
    this._built = true;
    try {
      const helpers = await window.loadCardHelpers();
      const inner = helpers.createCardElement({ type: "vertical-stack", cards: this._config.cards });
      if (this._hass) inner.hass = this._hass;
      this._inner = inner;
      this._body.replaceChildren(inner);
    } catch (e) {
      this._built = false;
      this._body.textContent = "This section could not be drawn.";
    }
  }
}

class PowerEngineSectionTools extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig() {
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        .tools { display: flex; gap: 14px; justify-content: flex-end; font-size: 0.85em; }
        button { font: inherit; background: none; border: 0; padding: 0 4px; min-height: 44px; cursor: pointer; color: var(--primary-color); }
      </style>
      <div class="tools"><button data-open="1">Expand all</button><button data-open="0">Collapse all</button></div>`;
    this.shadowRoot.querySelectorAll("button").forEach((b) => b.addEventListener("click", () =>
      window.dispatchEvent(new CustomEvent(SECTIONS_EVENT, { detail: { open: b.dataset.open === "1" } }))));
  }

  getCardSize() { return 1; }

  getGridOptions() { return { columns: "full", rows: 1 }; }
}

if (typeof customElements !== "undefined") {
  if (!customElements.get("powerengine-section-card")) customElements.define("powerengine-section-card", PowerEngineSectionCard);
  if (!customElements.get("powerengine-section-tools")) customElements.define("powerengine-section-tools", PowerEngineSectionTools);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-section-card", name: "PowerEngine section", description: "A titled group of cards that folds away; open or closed is remembered per browser." });
}

// --- Diagnostics export (Health tab) --------------------------------------------------------------------------
// Admin only (HA only lets admins fire and subscribe to events). Asks the app for its file-backed parts (config,
// write journal, plan, recent log), adds live entity states and 24 h of history, and saves one JSON file in the
// browser, to upload when there's no shell to pull files.
const DIAG_REQUEST = "pe_diag_request";
const DIAG_BUNDLE = "pe_diag_bundle";
const DIAG_HISTORY = ["sensor.pe_state_battery_soc", "sensor.pe_state_battery_power", "sensor.pe_state_grid_power",
  "sensor.pe_state_solar_power", "sensor.pe_state_house_power", "sensor.pe_state_decision",
  "sensor.pe_state_operation_mode", "sensor.pe_diag_writes_today", "switch.pe_ctl_pause"];
// raw readings behind the PowerEngine figures (when mapped), for cross-checks such as the grid meter comparison
const DIAG_HISTORY_ROLES = ["grid_power", "grid_power_reference", "battery_power", "house_load_power", "ev_charge_power"];

function diagHistoryIds(cfg) {
  const ids = new Set(DIAG_HISTORY);
  ids.add("sensor.pe_diag_grid_check");
  const inputs = (cfg && cfg.inputs) || {};
  for (const role of DIAG_HISTORY_ROLES) {
    const spec = inputs[role];
    if (spec && typeof spec.entity === "string") ids.add(spec.entity);
  }
  return [...ids];
}

function configEntities(cfg) {
  const out = new Set();
  const walk = (v) => {
    if (!v || typeof v !== "object") return;
    if (typeof v.entity === "string") out.add(v.entity);
    for (const x of Object.values(v)) walk(x);
  };
  walk(cfg && cfg.inputs);
  walk(cfg && cfg.solar_plants);
  return out;
}

const DIAG_PRIVATE = /account|mpan|mprn|serial|meter_point|email|token|password|secret|api_?key|latitude|longitude|address/i;

function diagStates(states, extra) {
  const out = {};
  const control = controlEntities(states);
  const controlIds = new Set([...Object.values(control.remote), ...control.windows]);
  for (const [id, st] of Object.entries(states || {}).sort()) {
    if (/^[a-z_]+\.pe_/.test(id) || (extra && extra.has(id)) || controlIds.has(id)) {
      const attributes = {};
      for (const [k, v] of Object.entries(st.attributes || {})) attributes[k] = DIAG_PRIVATE.test(k) ? "(removed)" : v;
      out[id] = { state: st.state, attributes, last_changed: st.last_changed };
    }
  }
  return out;
}

function diagFileName(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `powerengine-diagnostics-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
}

// --- Report a problem (Health tab, in the diagnostics card) --------------------------------------------------
// The report is the diagnostics file with identifying text scrubbed, plus a pre-filled new-issue link. GitHub takes no
// attachments from a link, so the user drags the downloaded file onto the issue; the link carries only the title and a
// short description (a link is practically limited to about 8 KB).
const REPORT_ISSUES = "https://github.com/durkimat/ha-powerengine-controller/issues/new";
const REPORT_TEMPLATE = "report-a-problem.yml";
const REPORT_DESCRIPTION_MAX = 4000;

/** Scrub identifying text from a serialised export. Account, meter and serial numbers (digit runs of 7 or more),
 *  hex site and device ids, emails and postcodes are replaced; the same value always gets the same placeholder
 *  (<n1>, <id2>), so entity names stay distinguishable. Returns the text and how many values were replaced. */
function scrubReport(text) {
  const seen = new Map();
  let count = 0;
  const swap = (tag) => (m) => {
    const key = tag + ":" + m;
    if (!seen.has(key)) seen.set(key, `<${tag}${seen.size + 1}>`);
    count += 1;
    return seen.get(key);
  };
  const out = String(text)
    .replace(/[^\s@"\\]+@[^\s@"\\]+\.[^\s@"\\]+/g, swap("email"))
    .replace(/\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/gi, (m) => (/\d/.test(m) ? swap("postcode")(m) : m))
    .replace(/(?<![0-9a-z])(?=[0-9a-f_-]*\d)[0-9a-f]{4,8}(?:[_-][0-9a-f]{4,12}){2,}(?![0-9a-z])/gi, swap("id"))
    .replace(/(?<![0-9a-z])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}(?![0-9a-z])/gi, swap("id"))
    .replace(/\d{7,}/g, swap("n"));
  return { text: out, count };
}

function reportFileName(d) {
  return diagFileName(d).replace("diagnostics", "report");
}

/** The new-issue link: the general issue form with the title and description filled in. */
function reportIssueUrl(opts) {
  const o = opts || {};
  const q = new URLSearchParams();
  q.set("template", REPORT_TEMPLATE);
  if (o.title) q.set("title", String(o.title).trim().slice(0, 200));
  q.set("description", String(o.description || "").trim().slice(0, REPORT_DESCRIPTION_MAX));
  const versions = [o.appVersion && `app ${o.appVersion}`, o.cardVersion && `card ${o.cardVersion}`].filter(Boolean).join(", ");
  if (versions) q.set("versions", versions);
  return `${REPORT_ISSUES}?${q.toString()}`;
}

class PowerEngineDiagnosticsCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._built) this._render();
  }

  getCardSize() { return 2; }

  async _askApp(id) {
    let unsub = null;
    try {
      const answer = new Promise((resolve) => {
        this._hass.connection.subscribeEvents((ev) => {
          if (ev && ev.data && ev.data.id === id) resolve(ev.data);
        }, DIAG_BUNDLE).then((u) => { unsub = u; });
        setTimeout(() => resolve(null), 20000);
      });
      await new Promise((r) => setTimeout(r, 300));          // let the subscription land first
      await this._hass.callWS({ type: "fire_event", event_type: DIAG_REQUEST, event_data: { id } });
      return (await answer) || { bundle: { error: "PowerEngine didn't answer within 20 s (is the engine running?)" } };
    } catch (err) {
      return { bundle: { error: "Could not ask PowerEngine: " + ((err && err.message) || err) + " (admin users only)" } };
    } finally {
      if (unsub) { try { unsub(); } catch (e) { /* already gone */ } }
    }
  }

  async _history(ids) {
    const end = new Date();
    const start = new Date(end.getTime() - 24 * 3600 * 1000);
    try {
      return await this._hass.callWS({ type: "history/history_during_period", start_time: start.toISOString(),
        end_time: end.toISOString(), entity_ids: ids || DIAG_HISTORY, minimal_response: true, no_attributes: true,
        significant_changes_only: false });
    } catch (err) {
      return { error: String((err && err.message) || err) };
    }
  }

  /** Ask the app, add entity states and history; returns the bundle's text and the app's answer. */
  async _collect() {
    const now = new Date();
    const id = Math.random().toString(36).slice(2) + now.getTime().toString(36);
    const app = await this._askApp(id);
    this._status("Adding entity states and 24 h of history…");
    const history = await this._history(diagHistoryIds(app.bundle && app.bundle.config));
    const cfg = app.bundle && app.bundle.config;
    const bundle = {
      generated: now.toISOString(), card_version: CARD_VERSION,
      browser: typeof navigator !== "undefined" ? navigator.userAgent : "",
      app: app.bundle, app_copy: app.saved || null,
      states: diagStates(this._hass.states, configEntities(cfg)),
      history,
    };
    return { now, app, text: JSON.stringify(bundle, null, 1) };
  }

  async _export() {
    if (!this._hass || this._busy) return;
    this._busy = true;
    this._file = null;
    this._where = "msg";
    this._status("Collecting from PowerEngine…");
    const { now, app, text } = await this._collect();
    this._name = diagFileName(now);
    this._file = new Blob([text], { type: "application/json" });
    this._busy = false;
    this._download();
    this._status(`Ready: ${this._name} (${Math.round(text.length / 1024)} KB). If nothing downloaded, use Share or ` +
      `Copy.${app.saved ? " A copy of PowerEngine's part is also in " + app.saved.replace(/^.*\/powerengine\//, "/homeassistant/powerengine/") + "." : ""}`);
  }

  /** Report a problem, step 1: collect, scrub, and show what would be sent. */
  async _prepareReport() {
    if (!this._hass || this._busy) return;
    this._busy = true;
    this._report = null;
    this._where = "rmsg";
    this._status("Collecting from PowerEngine…");
    const { now, text } = await this._collect();
    const scrubbed = scrubReport(text);
    this._report = { name: reportFileName(now), text: scrubbed.text, count: scrubbed.count,
      blob: new Blob([scrubbed.text], { type: "application/json" }) };
    this._busy = false;
    this._status(`Report ready (${Math.round(scrubbed.text.length / 1024)} KB, ${scrubbed.count} identifying value(s) replaced). ` +
      "Read it below, then download it and open the issue.");
  }

  _downloadReport() {
    if (!this._report) return;
    const url = URL.createObjectURL(this._report.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = this._report.name;
    this.shadowRoot.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  /** Step 2: the file downloads, and the issue opens in a new tab with the title and description filled in. */
  _openIssue() {
    if (!this._report) return;
    this._where = "rmsg";
    this._downloadReport();
    const q = (sel) => this.shadowRoot.querySelector(sel);
    const url = reportIssueUrl({ title: q(".rtitle").value, description: q(".rdesc").value,
      appVersion: ((this._hass.states[VERSION_SENSOR] || {}).state) || "", cardVersion: CARD_VERSION });
    window.open(url, "_blank", "noopener");
    this._status(`Downloaded ${this._report.name}. In the issue that opened, drag that file onto the "Diagnostics" box, then submit.`);
  }

  _download() {
    if (!this._file) return;
    const url = URL.createObjectURL(this._file);
    const a = document.createElement("a");
    a.href = url;
    a.download = this._name;
    this.shadowRoot.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async _share() {
    if (!this._file) return;
    this._where = "msg";
    try {
      const file = new File([this._file], this._name, { type: "application/json" });
      await navigator.share({ files: [file], title: "PowerEngine diagnostics" });
    } catch (err) {
      this._status("Share didn't work here: " + ((err && err.message) || err));
    }
  }

  async _copy() {
    if (!this._file) return;
    this._where = "msg";
    try {
      await navigator.clipboard.writeText(await this._file.text());
      this._status("Copied to the clipboard.");
    } catch (err) {
      this._status("Copy didn't work here: " + ((err && err.message) || err));
    }
  }

  _status(text) {
    this._msgs = Object.assign(this._msgs || {}, { [this._where || "msg"]: text });
    this._render();
  }

  _render() {
    if (!this.shadowRoot) return;
    if (!this._built) {
      this.shadowRoot.innerHTML = `
        <style>
          ha-card { padding: 16px; }
          h2 { margin: 0 0 6px; font-size: 1.2em; font-weight: 500; }
          p { margin: 4px 0 8px; color: var(--secondary-text-color); }
          .row { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
          button { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid var(--divider-color);
                   background: var(--primary-color); color: var(--text-primary-color, #fff); cursor: pointer; }
          button.second { background: none; color: var(--primary-text-color); }
          button:disabled { opacity: .5; cursor: default; }
          .msg { color: var(--primary-text-color); }
          h3 { margin: 16px 0 6px; font-size: 1.05em; font-weight: 500; }
          input, textarea { font: inherit; width: 100%; box-sizing: border-box; padding: 6px 8px; margin: 4px 0;
                            border: 1px solid var(--divider-color); border-radius: 6px;
                            background: var(--card-background-color); color: var(--primary-text-color); }
          pre { max-height: 240px; overflow: auto; font-size: .75em; white-space: pre-wrap; word-break: break-all; }
        </style>
        <ha-card>
          <h2>Diagnostics export</h2>
          <p>One file with PowerEngine's settings, the inverter write log (48 h), the plan, recent log lines, the
             current state of its entities and the inverter controls, and 24 h of battery, grid and mode history.
             Upload it to Claude when you can't pull files from the shell. Account numbers, serials and similar attributes are left out; no passwords or tokens are included.</p>
          <div class="row">
            <button class="go">Export diagnostics</button>
            <button class="second again">Download again</button>
            <button class="second share">Share</button>
            <button class="second copy">Copy</button>
          </div>
          <p class="msg"></p>
          <h3>Report a problem</h3>
          <p>Opens a GitHub issue with your description. The diagnostics are downloaded as a file with account and meter
             numbers, serials, ids and emails replaced, for you to read first and then drag onto the issue.
             You need a GitHub account.</p>
          <input class="rtitle" placeholder="Short title" maxlength="200" aria-label="Title">
          <textarea class="rdesc" rows="4" placeholder="What happened, and what did you expect? (no personal details)" aria-label="Description"></textarea>
          <div class="row">
            <button class="rprep">Prepare report</button>
            <button class="second ropen">Download and open GitHub issue</button>
          </div>
          <details class="rprev"><summary>What the file contains</summary><pre></pre></details>
          <p class="rmsg"></p>
        </ha-card>`;
      const q = (sel) => this.shadowRoot.querySelector(sel);
      q(".rprep").addEventListener("click", () => this._prepareReport());
      q(".ropen").addEventListener("click", () => this._openIssue());
      q(".go").addEventListener("click", () => this._export());
      q(".again").addEventListener("click", () => this._download());
      q(".share").addEventListener("click", () => this._share());
      q(".copy").addEventListener("click", () => this._copy());
      this._built = true;
    }
    const q = (sel) => this.shadowRoot.querySelector(sel);
    const have = !!this._file;
    q(".go").disabled = !!this._busy;
    q(".again").disabled = !have;
    q(".copy").disabled = !have;
    q(".share").disabled = !have;
    q(".share").style.display = typeof navigator !== "undefined" && navigator.share ? "" : "none";
    q(".msg").textContent = (this._msgs && this._msgs.msg) || "";
    q(".rmsg").textContent = (this._msgs && this._msgs.rmsg) || "";
    q(".rprep").disabled = !!this._busy;
    q(".ropen").disabled = !this._report || !!this._busy;
    q(".rprev").style.display = this._report ? "" : "none";
    if (this._report) q(".rprev pre").textContent = this._report.text.slice(0, 20000) + (this._report.text.length > 20000 ? "\n… (shortened here; the file has it all)" : "");
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-diagnostics-card")) {
  customElements.define("powerengine-diagnostics-card", PowerEngineDiagnosticsCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-diagnostics-card", name: "PowerEngine diagnostics export",
    description: "Download one diagnostics file for troubleshooting." });
}

// --- Simulator card: history import (automatic) and heat-pump settings ---------------------------------------
// HA only lets admins read long-term statistics and fire events, so this runs in an admin's browser. When the app
// asks for months of history, the card reads them (hourly energy per sensor) one month at a time and hands each to
// the app. The heat-pump form saves its settings to the app, which uses them in the next overnight run.
const SIM_ENTITY = "sensor.pe_cost_simulator";
const HP_FIELDS = [
  ["gas_kwh_year", "Gas used in a year", "kWh", "From your gas bills (all gas, heating + hot water). Used to work out how much heat the house needs."],
  ["boiler_efficiency", "Boiler efficiency", "%", "About 85% for a modern condensing boiler, 70-75% for an older one."],
  ["heat_loss_kw", "Heat loss (survey)", "kW", "Optional: the heat-loss figure from a survey (at -3 °C). Replaces the gas estimate when set."],
  ["hot_water_kwh_day", "Hot water heat per day", "kWh", "About 5-8 kWh for a family."],
  ["tank_litres", "Hot water tank", "litres", "For the notes; hot water is heated in the day's cheapest hours."],
  ["cop_cold", "Efficiency (COP) at -3 °C", "", "From the pump's datasheet at 45 °C flow; about 2.5 if unknown."],
  ["cop_mild", "Efficiency (COP) at 12 °C", "", "About 4.5 if unknown."],
  ["max_kw", "Pump size", "kW heat", "Heat output; anything beyond it is counted as an electric immersion (COP 1)."],
  ["preheat_h", "Pre-heating allowed", "hours", "How far ahead heating may run in cheaper hours (0-6)."],
  ["gas_price_p", "Gas unit price", "p/kWh", "For the keep-gas comparison."],
  ["gas_standing_p", "Gas standing charge", "p/day", "Saved if the gas supply is removed."],
  ["install_cost", "Installed cost after grants", "£", "For payback in years (shown once there's a year of history)."],
];

const EQ_GROUPS = [
  ["battery_enabled", "Bigger battery (replacing yours)", [
    ["battery_kwh", "Usable capacity", "kWh"], ["battery_kw", "Charge/discharge power", "kW"], ["battery_cost", "Cost", "£"]]],
  ["solar_enabled", "More solar (same roof direction)", [
    ["solar_current_kwp", "Your solar now", "kWp"], ["solar_extra_kwp", "Extra panels", "kWp"], ["solar_cost", "Cost", "£"]]],
  ["ev2_enabled", "A second car", [
    ["ev2_miles_year", "Miles a year", ""], ["ev2_kwh_per_mile", "kWh per mile", ""], ["ev2_charger_kw", "Charger", "kW"]]],
];
const EQ_DEFAULTS = { ev2_kwh_per_mile: 0.3, ev2_charger_kw: 7.4 };

function simHistoryPlan(state) {
  const a = (state && state.attributes) || {};
  const req = a.history_request || {};
  return { months: req.months || [], entities: req.entities || {}, imported: req.imported || [] };
}

function monthRange(month) {
  const [y, m] = month.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1) - 86400000);
  const end = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) + 86400000);
  return { start: start.toISOString(), end: end.toISOString() };
}

class PowerEngineSimCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._build();
    this._render();
    this._maybeImport();
  }

  getCardSize() { return 6; }

  _admin() { return !!(this._hass && this._hass.user && this._hass.user.is_admin); }

  async _maybeImport() {
    if (this._importing || !this._admin()) return;
    const plan = simHistoryPlan(this._hass.states[SIM_ENTITY]);
    const month = plan.months.find((m) => !(this._tried || new Set()).has(m));
    if (!month) return;
    const ids = [...new Set(Object.values(plan.entities).flat())];
    if (!ids.length) return;
    this._importing = true;
    this._tried = this._tried || new Set();
    this._tried.add(month);
    this._status = `Reading ${month} from Home Assistant's statistics…`;
    this._render();
    try {
      const { start, end } = monthRange(month);
      const stats = await this._hass.callWS({ type: "recorder/statistics_during_period", start_time: start, end_time: end,
        statistic_ids: ids, period: "hour", types: ["change"] });
      const compact = {};                                  // [start, change] pairs keep the event small
      Object.entries(stats || {}).forEach(([id, rows]) => { compact[id] = rows.map((r) => [r.start, r.change]); });
      await this._hass.callWS({ type: "fire_event", event_type: "pe_sim_history", event_data: { month, stats: compact } });
      this._status = `Imported ${month}.`;
    } catch (err) {
      this._status = `Couldn't import ${month}: ${(err && err.message) || err}`;
    }
    this._importing = false;
    this._render();
    setTimeout(() => this._maybeImport(), 1500);            // next month, once the app has recorded this one
  }

  _build() {
    this.shadowRoot.innerHTML = `
      <style>
        ha-card { padding: 16px; }
        h2 { margin: 0 0 6px; font-size: 1.2em; font-weight: 500; }
        h3 { margin: 16px 0 6px; font-size: 1.05em; font-weight: 500; }
        p, .muted { color: var(--secondary-text-color); margin: 4px 0; }
        .grid { display: grid; grid-template-columns: minmax(160px, 1fr) 120px; gap: 6px 12px; align-items: center; }
        .grid .help { grid-column: 1 / -1; font-size: .85em; color: var(--secondary-text-color); margin-top: -4px; }
        input[type=number] { font: inherit; padding: 4px 6px; width: 100%; box-sizing: border-box; }
        button { font: inherit; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--divider-color);
                 background: var(--primary-color); color: var(--text-primary-color, #fff); cursor: pointer; margin-top: 10px; }
        button:disabled { opacity: .5; cursor: default; }
        .msg { margin-left: 8px; }
        label { display: flex; align-items: center; gap: 6px; min-height: 32px; }
        .ok { color: var(--success-color, #43a047); } .bad { color: var(--error-color, #db4437); }
      </style>
      <ha-card>
        <h2>Simulator set-up</h2>
        <h3>A year of history</h3>
        <p class="hist"></p>
        <h3>Heat pump</h3>
        <p>Adds a heat pump to your tariff, the heat-pump tariffs and the five best others, and compares each with keeping gas. Saved settings are used in the next overnight run.</p>
        <label><input type="checkbox" class="hp_on"> Include a heat pump</label>
        <div class="grid">${HP_FIELDS.map(([k, label, unit, help]) => `
          <label for="f_${k}">${label}${unit ? ` (${unit})` : ""}</label><input type="number" step="any" id="f_${k}" data-k="${k}">
          <div class="help">${help}</div>`).join("")}
        </div>
        <h3>Equipment</h3>
        <p>Each ticked item (and all of them together) is run on your tariff and the best other tariff, and compared with the same tariff without it. Payback appears once there's a year of history.</p>
        ${EQ_GROUPS.map(([flag, title, fields]) => `
          <label><input type="checkbox" data-e="${flag}"> ${title}</label>
          <div class="grid">${fields.map(([k, label, unit]) => `
            <label for="e_${k}">${label}${unit ? ` (${unit})` : ""}</label><input type="number" step="any" id="e_${k}" data-e="${k}">`).join("")}
          </div>`).join("")}
        <button class="save">Save simulator settings</button><span class="msg"></span>
      </ha-card>`;
    this.shadowRoot.querySelector(".save").addEventListener("click", () => this._save());
    this._fill();
  }

  _fill() {
    const a = ((this._hass.states[SIM_ENTITY] || {}).attributes || {});
    const s = (a.settings || {}).heat_pump || {};
    const defaults = { boiler_efficiency: 85, hot_water_kwh_day: 6, tank_litres: 200, cop_cold: 2.5, cop_mild: 4.5, max_kw: 8, preheat_h: 2, gas_price_p: 6, gas_standing_p: 30 };
    this.shadowRoot.querySelector(".hp_on").checked = !!s.enabled;
    const e = (a.settings || {}).equipment || {};
    this.shadowRoot.querySelectorAll("[data-e]").forEach((inp) => {
      const k = inp.dataset.e;
      if (inp.type === "checkbox") inp.checked = !!e[k];
      else { const v = e[k] ? e[k] : EQ_DEFAULTS[k]; inp.value = v === undefined ? "" : v; }
    });
    this.shadowRoot.querySelectorAll("input[data-k]").forEach((inp) => {
      const k = inp.dataset.k;
      const v = s[k] !== undefined && s[k] !== 0 ? s[k] : defaults[k];
      inp.value = v === undefined ? "" : v;
    });
    this._filled = !!a.settings;
  }

  async _save() {
    const hp = { enabled: this.shadowRoot.querySelector(".hp_on").checked };
    this.shadowRoot.querySelectorAll("input[data-k]").forEach((inp) => { hp[inp.dataset.k] = inp.value === "" ? 0 : Number(inp.value); });
    const equipment = {};
    this.shadowRoot.querySelectorAll("[data-e]").forEach((inp) => {
      equipment[inp.dataset.e] = inp.type === "checkbox" ? inp.checked : (inp.value === "" ? 0 : Number(inp.value));
    });
    const msg = this.shadowRoot.querySelector(".msg");
    try {
      const unsub = await this._hass.connection.subscribeEvents((ev) => {
        msg.textContent = ev.data.message; msg.className = "msg " + (ev.data.ok ? "ok" : "bad"); unsub();
      }, "pe_sim_result");
      await this._hass.callWS({ type: "fire_event", event_type: "pe_sim_settings", event_data: { heat_pump: hp, equipment } });
      msg.textContent = "Saving…"; msg.className = "msg";
    } catch (err) {
      msg.textContent = "Couldn't save: " + ((err && err.message) || err) + " (admin users only)"; msg.className = "msg bad";
    }
  }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    const st = this._hass.states[SIM_ENTITY];
    if (!this._filled && st && st.attributes && st.attributes.settings) this._fill();
    const plan = simHistoryPlan(st);
    const el = this.shadowRoot.querySelector(".hist");
    let text;
    if (!st) text = "Waiting for PowerEngine.";
    else if (!plan.months.length) text = plan.imported.length ? `Imported ${plan.imported.length} month${plan.imported.length === 1 ? "" : "s"} of history from Home Assistant's statistics (hourly energy). The Simulator uses them from the next overnight run.` : "Nothing to import.";
    else if (!this._admin()) text = `${plan.months.length} month(s) of history can be imported from Home Assistant's statistics. Open this page as an admin user and it happens automatically.`;
    else text = `Importing ${plan.months.length} month(s) of hourly energy from Home Assistant's statistics while this page is open (each month takes a few seconds).`;
    el.textContent = text + (this._status ? " " + this._status : "");
    this.shadowRoot.querySelector(".save").disabled = !this._admin();
  }
}

// ---- Optimisation tests (sensor.pe_diag_opt_tests): the nightly replays of changes being tried, added up ----
const TESTS_TALLY_ENTITY = "sensor.pe_diag_opt_tests";

/** What the tally says, ready to show. Money is against PowerEngine as it runs (the first variant). Pure. */
function optTally(st) {
  const a = (st && st.attributes) || {};
  const variants = Array.isArray(a.variants) ? a.variants : [];
  const totals = Array.isArray(a.totals) ? a.totals : [];
  const counted = Number(st && st.state) || 0;
  const money = (v) => (Math.abs(v) < 0.005 ? "level" : `${gbp(Math.abs(v))} ${v > 0 ? "better" : "worse"}`);
  const rows = variants.map((v, i) => {
    const t = totals.find((x) => x.key === v.key) || {};
    return { label: v.label, note: v.note, base: i === 0, money: i === 0 ? "benchmark" : money(t.better || 0),
             better: t.better || 0, days: i === 0 ? "" : `${t.days_better || 0} / ${t.days_worse || 0}`,
             changes: t.changes || 0, flips: t.flips || 0 };
  });
  const days = (Array.isArray(a.days) ? a.days : []).map((d) => ({
    date: d.day, reason: d.v ? "" : d.reason || d.status,
    cells: d.v ? d.v.slice(1).map((x) => ({ money: money(x[0]), better: x[0], changes: x[1], flips: x[2] })) : [],
    base: d.v ? { changes: d.v[0][1], flips: d.v[0][2] } : null }));
  let status = "";
  if (!st) status = "Waiting for PowerEngine.";
  else if (!a.on) status = "Switched off. Turn on “Optimisation tests each night” on the Config page (Costs page extras).";
  else if (!counted) status = "On. The first result comes the morning after the first whole day it has recorded.";
  else status = `${counted} day${counted === 1 ? "" : "s"} counted, since ${costsDayLabel(a.since)}.`;
  return { status, counted, rows: counted ? rows : [], days, names: rows.slice(1).map((r) => r.label) };
}

class PowerEngineTestsCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) { this._config = config || {}; if (!this.shadowRoot) this.attachShadow({ mode: "open" }); }
  getCardSize() { return 6; }

  set hass(hass) {
    this._hass = hass;
    const st = hass.states[TESTS_TALLY_ENTITY];
    const sig = st ? `${st.state}|${st.last_updated}` : "none";
    if (sig === this._sig) return;
    this._sig = sig;
    this._render(optTally(st));
  }

  _render(t) {
    const cls = (v) => (v > 0.005 ? "ok" : v < -0.005 ? "bad" : "");
    const totals = t.rows.length ? `<div class="scroll"><table><tr><th>Being tried</th><th>Money</th><th>Days better / worse</th><th>Changes of mode</th><th>Quick back-and-forth</th></tr>${t.rows.map((r) =>
      `<tr><td>${escHtml(r.label)}<small>${escHtml(r.note || "")}</small></td><td class="${cls(r.better)}">${escHtml(r.money)}</td><td>${escHtml(r.days)}</td><td>${r.changes}</td><td>${r.flips}</td></tr>`).join("")}</table></div>` : "";
    const days = t.days.length ? `<details${this._open ? " open" : ""}><summary>Day by day</summary><div class="scroll"><table><tr><th>Day</th>${t.names.map((n) => `<th>${escHtml(n)}</th>`).join("")}</tr>${t.days.map((d) =>
      `<tr><td>${escHtml(costsDayLabel(d.date))}</td>${d.cells.length ? d.cells.map((c) => `<td class="${cls(c.better)}">${escHtml(c.money)}<small>${c.changes - d.base.changes >= 0 ? "+" : ""}${c.changes - d.base.changes} changes</small></td>`).join("") : `<td colspan="${Math.max(1, t.names.length)}"><small>Not counted: ${escHtml(d.reason)}</small></td>`}</tr>`).join("")}</table></div></details>` : "";
    this.shadowRoot.innerHTML = `<style>.pad{padding:0 16px 16px}p{margin:0 0 10px;color:var(--secondary-text-color)}.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:7px 8px 7px 0;border-top:1px solid var(--divider-color);vertical-align:top}th{color:var(--secondary-text-color);font-weight:500}small{display:block;color:var(--secondary-text-color)}.ok{color:var(--success-color,#2e7d32)}.bad{color:var(--error-color,#c62828)}details{margin-top:12px}summary{cursor:pointer}</style>
      <ha-card header="Optimisation tests"><div class="pad"><p>${escHtml(t.status)} Each night yesterday is replayed with changes being tried; nothing here controls your system.</p>${totals}${days}</div></ha-card>`;
    const det = this.shadowRoot.querySelector("details");
    if (det) det.addEventListener("toggle", () => { this._open = det.open; });
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-tests-tally-card")) {
  customElements.define("powerengine-tests-tally-card", PowerEngineTestsCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-tests-tally-card", name: "PowerEngine optimisation tests", description: "The running tally of the changes being tried each night." });
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-sim-card")) {
  customElements.define("powerengine-sim-card", PowerEngineSimCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-sim-card", name: "PowerEngine simulator set-up", description: "Imports a year of history for the Simulator and holds its heat-pump settings." });
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-config-card")) {
  customElements.define("powerengine-config-card", PowerEngineConfigCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "powerengine-config-card",
    name: "PowerEngine configuration",
    description: "Configure the PowerEngine app (inputs, features, settings, mode).",
  });
  console.info(`%c POWERENGINE-CARD %c v${CARD_VERSION} `, "background:#1f6feb;color:#fff", "");
}

/* ------------------------------------------------------------ finding devices, and the candidate export
 * Used by the "Your system" card. It searches Home Assistant for each part (the entity registry's platform, the device's
 * manufacturer and model, entity ids), suggests each part's inputs from that device's entities only, and checks signs
 * against what the user sees. What to look for comes from the app (sensor.pe_diag_version attribute `wizard`,
 * pe_core/wizard.py); the card holds none of it, so a new inverter definition shows up here by itself. The same search feeds
 * the candidate export (docs/WIZARD.md): a scrubbed list of a device's entities for whoever writes the definition of an
 * unsupported one. The helpers keep their `wizard` names. Pure helpers first (exported for tests). */
const EXPORT_FORMAT = "powerengine-candidates";
const EXPORT_VERSION = 1;
const EXPORT_STATE_MAX = 60;
const WIZARD_ISSUES = "https://github.com/durkimat/ha-powerengine-controller/issues/new";
const WIZARD_PART_ORDER = ["inverter", "tariff", "ev_charger", "forecast", "events"];
// the main solar plant is not a role: its power and today's energy are picked with the inverter's inputs
const WIZARD_PLANT = [["power", "Solar power", "Live solar generation (W).", /pv.*power|solar.*power|power.*pv|pv_?total/i, ["W", "kW"]],
  ["energy_today", "Solar energy today", "Energy generated today (kWh).", /(pv|solar|generation|yield).*(today|daily)|(today|daily).*(pv|solar|generation|yield)/i, ["kWh", "Wh"]]];

/** What the wizard works from, or null when the app doesn't publish `wizard` (the card stays hidden: too old an app). */
function wizardInfo(attrs) {
  const a = attrs || {};
  const w = a.wizard;
  if (!w || typeof w !== "object" || w.v !== 1 || !Array.isArray(w.parts) || !w.parts.length) return null;
  const parts = WIZARD_PART_ORDER.map((k) => w.parts.find((p) => p.part === k)).filter(Boolean);
  w.parts.forEach((p) => { if (!parts.includes(p)) parts.push(p); });
  return { parts, options: a.site_options || {}, site: a.site || {}, setup: a.setup || "configured", detected: a.firmware_detected || null };
}

/** Home Assistant's registries as the wizard uses them: each entity with its integration (platform) and device, and
 *  each device with its manufacturer, model, firmware and entities. `registry` is false when the frontend gives no
 *  registry (then only entity ids can be searched). */
function wizardFacts(hass) {
  const states = (hass && hass.states) || {};
  const regE = (hass && hass.entities) || {};
  const regD = (hass && hass.devices) || {};
  const entities = Object.keys(states).map((id) => {
    const r = regE[id] || {};
    return { id, domain: id.split(".")[0], platform: r.platform || "", device: r.device_id || null };
  });
  const by = {};
  entities.forEach((e) => { if (e.device) (by[e.device] = by[e.device] || []).push(e); });
  const devices = {};
  Object.keys(by).forEach((did) => {
    const d = regD[did] || {};
    devices[did] = { id: did, name: d.name_by_user || d.name || did, manufacturer: d.manufacturer || "", model: d.model || "",
      sw_version: d.sw_version || "", entities: by[did].map((e) => e.id), platforms: [...new Set(by[did].map((e) => e.platform).filter(Boolean))] };
  });
  return { entities, devices, ids: entities.map((e) => e.id), registry: Object.keys(regE).length > 0 };
}

function wizardRegex(list, flags) {
  return (list || []).map((p) => { try { return new RegExp(p, flags); } catch (e) { return null; } }).filter(Boolean);
}

/** What in Home Assistant matches an option's search data: devices (by integration, manufacturer or model), entities
 *  that match by name and belong to no matched device, and whether the integration is present at all. */
function wizardMatch(option, facts) {
  const doms = option.domains || [];
  const man = wizardRegex(option.manufacturers, "i");
  const mod = wizardRegex(option.models, "i");
  const ent = wizardRegex(option.entities, "");
  const devices = [];
  Object.values(facts.devices).forEach((d) => {
    const reason = d.platforms.some((p) => doms.includes(p)) ? "integration"
      : d.manufacturer && man.some((r) => r.test(d.manufacturer)) ? "manufacturer"
      : d.model && mod.some((r) => r.test(d.model)) ? "model" : "";
    if (reason) devices.push(Object.assign({ reason }, d));
  });
  const taken = new Set(devices.map((d) => d.id));
  const entities = facts.entities.filter((e) => !taken.has(e.device) && (ent.some((r) => r.test(e.id)) || (!e.device && doms.includes(e.platform))));
  const present = devices.length > 0 || entities.length > 0 || facts.entities.some((e) => doms.includes(e.platform));
  return { devices, entities, found: present };
}

/** The things the user can pick for a part: each matching device, and the entities found by name. Two options that
 *  find the same device (the Octopus Energy integration serves EDF and Octopus alike) give one candidate: the option
 *  whose entity-name patterns match it, else the first. `nameOf(optionId)` is the adapter's display name ("EDF"). */
function wizardCandidates(part, facts, nameOf) {
  const found = [];
  (part.options || []).forEach((o) => {
    const m = wizardMatch(o, facts);
    const name = (nameOf && nameOf(o.id)) || (o.integration && o.integration.name) || o.id;
    const pats = wizardRegex(o.entities, "");
    const named = (ids) => ids.some((id) => pats.some((r) => r.test(id)));
    m.devices.forEach((d) => found.push({ ident: d.id, option: o.id, named: named(d.entities), device: d, entityIds: d.entities,
      label: `${d.name}${d.model && !d.name.includes(d.model) ? ` (${d.model})` : ""} · ${name}` }));
    if (m.entities.length) {
      const ids = m.entities.map((e) => e.id);
      found.push({ ident: ids.join(","), option: o.id, named: named(ids), device: null, entityIds: ids, label: `${name} entities (found by name)` });
    }
  });
  const out = [];
  found.forEach((c) => {
    const i = out.findIndex((x) => x.ident === c.ident);
    if (i < 0) out.push(c);
    else if (c.named && !out[i].named) out[i] = c;
  });
  return out.map((c) => Object.assign({ key: `${c.option}:${c.device ? c.device.id : "names"}` }, c));
}

/** Which candidate PowerEngine already uses for a part: the one holding an entity mapped in the saved config, else
 *  the one the saved site names (the tariff's "auto" and "none" name none). null when nothing is set up. */
function wizardInUse(part, cands, savedInputs, savedSite) {
  const mapped = new Set();
  (part.roles || []).forEach((k) => { const sp = (savedInputs || {})[k]; if (sp && sp.entity) mapped.add(sp.entity); });
  const byEntity = cands.find((c) => c.entityIds.some((id) => mapped.has(id)));
  if (byEntity) return byEntity;
  const named = savedSite && savedSite[part.part];
  return named && named !== "none" && named !== "auto" ? cands.find((c) => c.option === named) || null : null;
}

/** Every entity a config already uses: mapped inputs and the solar plants' power and energy. */
function wizardUsedEntities(cfg) {
  const used = new Set();
  Object.values((cfg || {}).inputs || {}).forEach((sp) => { if (sp && sp.entity) used.add(sp.entity); });
  ((cfg || {}).solar_plants || []).forEach((pl) => ["power", "energy_today"].forEach((k) => { if (pl && pl[k] && pl[k].entity) used.add(pl[k].entity); }));
  ((cfg || {}).devices || []).forEach((d) => Object.values((d && d.inputs) || {}).forEach((s) => { if (s && s.entity) used.add(s.entity); }));
  return used;
}

/** Energy equipment in Home Assistant that no adapter owns and the config doesn't use yet: a device with a power and an
 *  energy sensor that looks like an inverter, as {..device, kind: "battery" | "solar"}. "battery" has a battery
 *  percentage too (a hybrid inverter PowerEngine can't use yet); "solar" is named like a solar source (a solar-only
 *  inverter or plug-in panels: it can be added as a solar plant). A phone, a smart plug or a heat pump is neither. */
function wizardOthers(parts, facts, states, used) {
  const owned = new Set();
  parts.forEach((p) => wizardCandidates(p, facts).forEach((c) => { if (c.device) owned.add(c.device.id); }));
  const attr = (id) => ((states || {})[id] || {}).attributes || {};
  const solarName = /pv|solar|inverter|generation|yield|micro|balcony/i;
  const out = [];
  Object.values(facts.devices).forEach((d) => {
    if (owned.has(d.id) || d.entities.some((id) => used && used.has(id))) return;
    const power = d.entities.some((id) => ["W", "kW"].includes(attr(id).unit_of_measurement));
    const energy = d.entities.some((id) => ["kWh", "Wh"].includes(attr(id).unit_of_measurement));
    if (!power || !energy) return;
    const battery = d.entities.some((id) => id.startsWith("sensor.") && attr(id).device_class === "battery" && attr(id).unit_of_measurement === "%");
    if (battery) out.push(Object.assign({ kind: "battery" }, d));
    else if (solarName.test(`${d.name} ${d.model} ${d.entities.join(" ")}`)) out.push(Object.assign({ kind: "solar" }, d));
  });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** "Fox H1 (Fox ESS H1)": a device's name with its make and model. */
function wizardDeviceName(d) { return `${d.name}${d.manufacturer ? ` (${d.manufacturer}${d.model ? ` ${d.model}` : ""})` : ""}`; }

/** A solar plant for a device: its power and today's-energy entities guessed by name and unit (empty when unsure). */
function wizardPlantFromDevice(device, facts, states) {
  const cand = { entityIds: device.entities };
  const attr = (id) => ((states || {})[id] || {}).attributes || {};
  let power = wizardPlantGuess("power", cand, facts, states).entity;
  if (!power) {                                          // a single power sensor on the device is the one
    const only = device.entities.filter((id) => id.startsWith("sensor.") && ["W", "kW"].includes(attr(id).unit_of_measurement));
    if (only.length === 1) power = only[0];
  }
  let energy = wizardPlantGuess("energy_today", cand, facts, states).entity;
  if (!energy) {                                         // else the one energy sensor that resets daily
    const today = device.entities.filter((id) => id.startsWith("sensor.") && ["kWh", "Wh"].includes(attr(id).unit_of_measurement) && /today|daily/i.test(id));
    if (today.length === 1) energy = today[0];
  }
  return { id: "", name: device.name, forecast: "none", enabled: true, power: power ? { entity: power } : {}, energy_today: energy ? { entity: energy } : {} };
}

/** A plant id not in `taken` (letters, digits, underscore: the app's rule). */
function wizardPlantId(name, taken) { return slugify(name, taken); }

/** The role keys of a part the wizard shows, split into the ones that matter now and the rest, from the catalogue. */
function wizardRoles(part, catalogue) {
  const by = Object.fromEntries((catalogue || []).map((r) => [r.key, r]));
  return (part.roles || []).map((k) => by[k]).filter(Boolean);
}

/** A suggestion for a role: from the picked device's own entities first, else from anywhere (flagged "other"). */
function wizardSuggest(role, cand, facts) {
  const own = cand ? suggestEntity(role, cand.entityIds) : "";
  if (own) return { entity: own, from: "device" };
  const any = suggestEntity(role, facts.ids);
  return any ? { entity: any, from: "other" } : { entity: "", from: "" };
}

/** A guess at the main solar plant's power and today's energy among a device's entities (or all, flagged), by name and unit. */
function wizardPlantGuess(which, cand, facts, states) {
  const spec = WIZARD_PLANT.find((p) => p[0] === which);
  const pick = (ids) => ids.find((id) => id.startsWith("sensor.") && spec[3].test(id)
    && spec[4].includes(((states[id] || {}).attributes || {}).unit_of_measurement)) || "";
  const own = cand ? pick(cand.entityIds) : "";
  return own ? { entity: own, from: "device" } : { entity: "", from: "" };
}

/** Required inputs of the active parts that are still empty: [{part, role}] (battery pair and features respected). */
function wizardMissing(draft, parts, roles, active) {
  const pair = BATTERY_PAIR.every((k) => (draft.inputs[k] || {}).entity);
  const out = [];
  parts.filter((p) => active.includes(p.part)).forEach((p) => {
    wizardRoles(p, roles).forEach((r) => {
      if (roleNeed(r, draft, pair).level !== "req") return;
      const s = draft.inputs[r.key];
      if (!s || !(s.entity || (s.value !== undefined && s.value !== ""))) out.push({ part: p.part, role: r });
    });
    if (p.part === "inverter") WIZARD_PLANT.forEach((x) => {
      const pl = (draft.solar_plants || [])[0];
      if (!pl || !pl[x[0]] || !pl[x[0]].entity) out.push({ part: "inverter", role: { key: `plant_${x[0]}`, label: x[1] } });
    });
  });
  return out;
}

/* ---- live checks */
/** Watts from an entity state ("1.2" kW is 1200), or null. */
function wizardWatts(stateObj) {
  if (!stateObj) return null;
  const n = toNumber(stateObj.state);
  if (n === null) return null;
  return ((stateObj.attributes || {}).unit_of_measurement) === "kW" ? n * 1000 : n;
}

/** The user says what the signed input is doing now ("pos": the first word of its sign note, "neg": the second,
 *  "idle"); is the sign (after Invert) as PowerEngine expects? -> "ok" | "flip" | "idle" | "unknown". */
function wizardSignCheck(says, watts, invert) {
  if (says === "idle" || says === undefined || says === null) return "idle";
  if (watts === null || Math.abs(watts) < 50) return "unknown";
  const v = invert ? -watts : watts;
  return (says === "pos") === (v > 0) ? "ok" : "flip";
}

/** House load should equal grid (+ in) + solar + battery (+ discharging), roughly. {ok, diff, expected} or null if a figure is missing. */
function wizardBalance(v) {
  if (["battery", "solar", "grid", "house"].some((k) => v[k] === null || v[k] === undefined)) return null;
  const expected = v.grid + v.solar + v.battery;
  const diff = Math.round(v.house - expected);
  return { ok: Math.abs(diff) <= Math.max(400, 0.2 * Math.abs(v.house)), diff, expected: Math.round(expected) };
}

/* ---- candidate export (item 1): a scrubbed list of a device's entities for someone who writes the definition */
/** Long digit runs (account and meter numbers, serials) become <n>; text that looks like an email or a postcode is
 *  dropped. A device's manufacturer, model and firmware keep their digits (`keepDigits`): a firmware such as 420044 is
 *  what a definition needs. */
function scrubText(text, keepDigits) {
  const t = String(text === null || text === undefined ? "" : text);
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(t) || /\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/i.test(t)) return "";
  return keepDigits ? t : t.replace(/\d{6,}/g, "<n>");
}

const EXPORT_DOMAINS = ["sensor", "binary_sensor", "number", "select", "switch", "button", "text", "time", "event", "input_number", "input_boolean"];

/** The export object. `deviceIds` are the devices to list in full; `looseIds` are single entities (matched by name). */
function buildCandidateExport(opts) {
  const { hass, facts, deviceIds, looseIds, chosen, note, now, appVersion } = opts;
  const states = hass.states || {};
  const devs = [];
  const key = {};
  [...new Set(deviceIds || [])].forEach((did) => {
    const d = facts.devices[did];
    if (!d) return;
    key[did] = `d${devs.length + 1}`;
    devs.push({ key: key[did], integration: d.platforms[0] || "", manufacturer: scrubText(d.manufacturer, true), model: scrubText(d.model, true), sw_version: scrubText(d.sw_version, true) });
  });
  const byId = Object.fromEntries(facts.entities.map((e) => [e.id, e]));
  const ids = [...new Set([...(deviceIds || []).flatMap((did) => (facts.devices[did] || { entities: [] }).entities), ...(looseIds || [])])].sort();
  const entities = [];
  ids.forEach((id) => {
    const e = byId[id], st = states[id];
    if (!e || !st || !EXPORT_DOMAINS.includes(e.domain)) return;
    const a = st.attributes || {};
    const out = { id: scrubText(id), domain: e.domain, platform: e.platform || "", device: e.device && key[e.device] ? key[e.device] : null };
    if (a.unit_of_measurement) out.unit = scrubText(a.unit_of_measurement);
    if (a.device_class) out.device_class = String(a.device_class);
    if (a.state_class) out.state_class = String(a.state_class);
    out.state = scrubText(st.state).slice(0, EXPORT_STATE_MAX);
    if (Array.isArray(a.options)) out.options = a.options.map(scrubText);
    ["min", "max", "step"].forEach((k) => { if (typeof a[k] === "number") out[k] = a[k]; });
    out.attributes = Object.keys(a).filter((k) => !["friendly_name", "icon", "unit_of_measurement", "device_class", "state_class", "options", "min", "max", "step"].includes(k)).sort();
    entities.push(out);
  });
  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, generated: (now || new Date()).toISOString(), card_version: CARD_VERSION,
    app_version: appVersion || null, ha_version: (hass.config && hass.config.version) || null, chosen: chosen || {},
    note: scrubText(note || "").slice(0, 300), devices: devs, entities };
}

function candidateFileName(now) { return `powerengine-candidates-${(now || new Date()).toISOString().slice(0, 10)}.json`; }

/** Devices that look like energy equipment (a power, energy or battery sensor), for "my device isn't listed". */
function wizardEnergyDevices(facts, states) {
  return Object.values(facts.devices).filter((d) => d.entities.some((id) => {
    const a = ((states || {})[id] || {}).attributes || {};
    return ["power", "energy", "battery"].includes(a.device_class) || ["W", "kW", "kWh"].includes(a.unit_of_measurement);
  })).sort((a, b) => a.name.localeCompare(b.name));
}

/* ------------------------------------------------------------ "Your system": equipment changes (pure helpers)
 * The Your system card lists what is configured and, behind "Change your system", adds, edits, replaces and removes it
 * (docs/plans/equipment-manager.md in the app repo). A change is an *op* (set or remove one target). The ops are the draft:
 * "Save draft" keeps them in this browser, "Apply to System" applies them to the saved configuration and sends it.
 * targets: a part's name ("inverter", "tariff", "ev_charger", "forecast", "events"), "plant:<id>" or "device:<id>". */
const SYSTEM_DRAFT_KEY = "powerengine.system.draft";
const SYSTEM_GROUPS = ["inverter", "plant", "device", "ev_charger", "tariff", "forecast", "events"];
// features that only make sense with a part: removing the part switches them off (adding one never switches anything on)
const SYSTEM_LEFT_OUT_FEATURES = { ev_charger: ["smart_charge_optimisation", "smart_skip_full_car", "learn_car", "learn_car_min"], events: ["grid_events", "grid_event_plus_export", "grid_event_stop_car", "grid_event_heating_setback"] };
const SYSTEM_PLANT_NOTE = "Read only: PowerEngine counts its solar in the totals, but never controls it.";

/** What can be added, in the order shown: the app's parts (title and reason come from the app) plus the card's own two. */
function systemKinds(info, devicesOn) {
  const parts = (info && info.parts) || [];
  const byPart = (k) => parts.find((p) => p.part === k);
  const out = [];
  SYSTEM_GROUPS.forEach((k) => {
    if (k === "plant") out.push({ kind: "plant", title: "Solar-only inverter or panels", why: "Counted in total solar. Read only.", single: false, required: false });
    else if (k === "device") { if (devicesOn) out.push({ kind: "device", title: "Another inverter or battery", why: "Its battery and solar are measured and shown. Read only.", single: false, required: false }); }
    else { const p = byPart(k); if (p) out.push({ kind: k, part: k, title: p.title, why: p.why, single: true, required: !!p.required }); }
  });
  return out;
}

/** The equipment in a config (or draft): a row per configured part, extra solar plant and device. The main plant belongs to
 *  the inverter and has no row of its own. */
function systemItems(cfg, info, devicesOn) {
  const site = (cfg && cfg.site) || (info && info.site) || {};
  const options = (info && info.options) || {};
  const out = [];
  ((info && info.parts) || []).forEach((p) => {
    const id = site[p.part];
    if (!id || id === "none") return;
    const row = siteRow(options, p.part, id);
    out.push({ target: p.part, kind: p.part, part: p.part, title: p.title, option: id, required: !!p.required,
      name: row ? row.name : (id === "auto" ? "Detected from your sensors" : id), status: row ? row.status || "" : "" });
  });
  ((cfg && cfg.solar_plants) || []).slice(1).filter((pl) => pl && pl.enabled !== false).forEach((pl) =>
    out.push({ target: `plant:${pl.id}`, kind: "plant", title: "Solar plant", id: pl.id, name: pl.name || pl.id, status: "read only", required: false, plant: pl }));
  if (devicesOn) ((cfg && cfg.devices) || []).forEach((d) =>
    out.push({ target: `device:${d.id}`, kind: "device", title: "Other device", id: d.id, name: d.name || d.id, option: d.adapter, status: "read only", required: false, device: d }));
  return out.sort((a, b) => SYSTEM_GROUPS.indexOf(a.kind) - SYSTEM_GROUPS.indexOf(b.kind));
}

/** Required parts that are not set up, as the app's part objects. */
function systemMissingParts(items, info) {
  const have = new Set(items.map((i) => i.target));
  return ((info && info.parts) || []).filter((p) => p.required && !have.has(p.part));
}

/* ---- ops: one entry per target; a later change to a target replaces the earlier one */
/** Add or replace the change for a target. */
function opsSet(ops, op) {
  return ops.filter((o) => o.target !== op.target).concat([op]);
}

/** Mark a target for removal (undoable). A target that is new in this draft just disappears. `inBase`: it exists in the saved config. */
function opsRemove(ops, target, inBase, extra) {
  const prev = ops.find((o) => o.target === target);
  const rest = ops.filter((o) => o.target !== target);
  if (!inBase) return rest;
  return rest.concat([Object.assign({ target, op: "remove", was: prev && prev.op === "set" ? prev : undefined }, extra || {})]);
}

/** Take a removal back: the change that was there before it returns, if there was one. */
function opsUndoRemove(ops, target) {
  const rm = ops.find((o) => o.target === target && o.op === "remove");
  const rest = ops.filter((o) => o.target !== target);
  return rm && rm.was ? rest.concat([rm.was]) : rest;
}

/** "new" | "changed" | "removed" | null for a target. */
function opsTag(ops, target, inBase) {
  const o = ops.find((x) => x.target === target);
  if (!o) return null;
  return o.op === "remove" ? "removed" : inBase ? "changed" : "new";
}

/** The rows of a summary: [{tag: "add" | "change" | "remove", name, what}] in list order. */
function opsSummary(ops, baseItems, info, devicesOn, workItems) {
  const inBase = new Set(baseItems.map((i) => i.target));
  const byTarget = Object.fromEntries(baseItems.concat(workItems || []).map((i) => [i.target, i]));
  return ops.map((o) => {
    const it = byTarget[o.target] || {};
    const name = it.name || o.label || o.target;
    const what = it.title || o.title || o.target;
    return { tag: o.op === "remove" ? "remove" : inBase.has(o.target) ? "change" : "add", name, what, target: o.target };
  });
}

/** The features switched on in `features` that go off with a part (a list of keys). */
function featuresLeftOut(features, part) {
  return (SYSTEM_LEFT_OUT_FEATURES[part] || []).filter((k) => (features || {})[k]);
}

/** A copy of `draft` with the ops applied. Removing a part switches off the features that need it; nothing else in the features changes. */
function applyOps(draft0, ops, info) {
  const d = JSON.parse(JSON.stringify(draft0));
  d.site = Object.assign({}, d.site || (info && info.site) || {});
  d.inputs = d.inputs || {};
  d.solar_plants = d.solar_plants || [];
  const main = () => {
    if (!d.solar_plants.length) d.solar_plants.push({ id: "main", name: "Main", forecast: "none", enabled: true, power: {}, energy_today: {} });
    return d.solar_plants[0];
  };
  ops.forEach((o) => {
    if (o.kind === "plant") {
      const id = o.target.slice("plant:".length);
      d.solar_plants = d.solar_plants.filter((p, i) => i === 0 || p.id !== id);
      if (o.op === "set") d.solar_plants.push(JSON.parse(JSON.stringify(o.plant)));
    } else if (o.kind === "device") {
      const id = o.target.slice("device:".length);
      d.devices = (Array.isArray(d.devices) ? d.devices : []).filter((x) => x.id !== id);
      if (o.op === "set") d.devices.push(JSON.parse(JSON.stringify(o.device)));
    } else if (o.op === "remove") {
      d.site[o.part] = "none";
      featuresLeftOut(d.features, o.part).forEach((k) => { d.features[k] = false; });
      (o.clear || []).forEach((k) => { delete d.inputs[k]; });
      if (o.part === "forecast") main().forecast = "none";
    } else {
      d.site[o.part] = o.part === "tariff" ? "auto" : o.option;
      if (o.part === "inverter" && o.firmware !== undefined) d.site.inverter_firmware = o.firmware || null;
      Object.entries(o.inputs || {}).forEach(([k, v]) => { if (v) d.inputs[k] = JSON.parse(JSON.stringify(v)); else delete d.inputs[k]; });
      if (o.plant) { const p = main(); p.power = Object.assign({}, o.plant.power || {}); p.energy_today = Object.assign({}, o.plant.energy_today || {}); }
      if (o.part === "forecast") { const p = main(); if (!p.forecast || p.forecast === "none") p.forecast = "service"; }
    }
  });
  return d;
}

/** The configuration Apply sends: the saved one with the ops applied. Everything else in it (settings, features, mode,
 *  notifications) is carried over as the config page would. */
function buildApplyConfig(saved, roles, settings, ops, info, devicesOn) {
  const base = initialDraft(saved, roles, [], settings).draft;
  base.site = siteFromSelection((saved && saved.site) || (info && info.site) || {}, null);
  if (devicesOn) base.devices = deviceDraft((saved || {}).devices); else delete base.devices;
  // an optional part that was never set up is left out ("none"), as the setup wizard did, so its inputs are not asked for
  const touched = new Set(ops.map((o) => o.target));
  const leftOut = ((info && info.parts) || []).filter((p) => !p.required && !touched.has(p.part) && !base.site[p.part])
    .map((p) => ({ target: p.part, op: "remove", kind: p.part, part: p.part, clear: [] }));
  return buildConfig(applyOps(base, leftOut.concat(ops), info));
}

/** The equipment part of a config, for a fingerprint: the site, the plants, the devices and the inputs of the parts' roles. */
function equipmentOf(cfg, info) {
  const keys = new Set(((info && info.parts) || []).flatMap((p) => p.roles || []));
  const inputs = {};
  Object.keys((cfg && cfg.inputs) || {}).sort().forEach((k) => { if (keys.has(k)) inputs[k] = cfg.inputs[k]; });
  return { site: (cfg && cfg.site) || null, solar_plants: (cfg && cfg.solar_plants) || [], devices: (cfg && cfg.devices) || [], inputs };
}

function systemFingerprint(cfg, info) {
  const s = JSON.stringify(equipmentOf(cfg, info));
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return String(h);
}

/** The config page's draft after the equipment changed underneath it (Apply to System): the saved plants, devices and any
 *  input that changed come from the new saved config; every other edit in the draft stays. */
function overlayEquipment(draft, oldSaved, newSaved, devicesOn) {
  const out = JSON.parse(JSON.stringify(draft));
  out.solar_plants = JSON.parse(JSON.stringify((newSaved || {}).solar_plants || []));
  if (devicesOn) out.devices = deviceDraft((newSaved || {}).devices);
  const a = (oldSaved || {}).inputs || {}, b = (newSaved || {}).inputs || {};
  out.inputs = out.inputs || {};
  new Set([...Object.keys(a), ...Object.keys(b)]).forEach((k) => {
    if (JSON.stringify(a[k] || null) === JSON.stringify(b[k] || null)) return;
    if (b[k]) out.inputs[k] = JSON.parse(JSON.stringify(b[k])); else delete out.inputs[k];
  });
  return out;
}

/** What removing something means, in words. `blocked`: a required part, which can only be replaced. */
function systemImpact(item, info, cfg, roles) {
  const part = item.part ? ((info && info.parts) || []).find((p) => p.part === item.part) : null;
  const label = (k) => { const r = (roles || []).find((x) => x.key === k); return r ? r.label : k; };
  const mapped = part ? (part.roles || []).filter((k) => { const s = ((cfg && cfg.inputs) || {})[k]; return s && (s.entity || s.value !== undefined); }) : [];
  const out = { blocked: !!item.required, level: "warn", lead: "", items: [], roles: mapped.map(label), roleKeys: mapped, features: [] };
  if (item.required) {
    out.lead = `${item.title} is required. Replace it with another one instead of removing it.`;
    return out;
  }
  const table = {
    ev_charger: ["Removing the car charger switches off:", ["Smart-charge slot requests", "Planning around the car's charging"], "bad"],
    forecast: ["Removing the solar forecast means:", ["Planning has no forecast to work from, so overnight charging cannot allow for tomorrow's sun"], "bad"],
    events: ["Removing grid events means:", ["Paid export windows are no longer planned for", "The battery is not held back for them"], "bad"],
    plant: ["Removing this solar source means:", ["Total solar and the energy-flow card drop by this plant", "The forecast comparison will read high"], "warn"],
    device: ["Removing this device means:", ["Its readings are no longer shown or counted"], "warn"],
  }[item.kind];
  if (table) { out.lead = table[0]; out.items = table[1]; out.level = table[2]; }
  if (item.part) {
    out.features = featuresLeftOut((cfg && cfg.features) || {}, item.part).map((k) => T((FEATURES.find((f) => f[0] === k) || [k, k])[1]));
  }
  return out;
}

/* ---- the draft in this browser (local storage; every access can fail, and then the draft lasts until the page closes) */
/** The saved ops, or {ops: [], dropped: true} when the saved config changed since (a draft from an old base is not applied). */
function systemDraftLoad(storage, fingerprint) {
  try {
    const raw = storage && storage.getItem(SYSTEM_DRAFT_KEY);
    if (!raw) return { ops: [], dropped: false };
    const d = JSON.parse(raw);
    if (!d || !Array.isArray(d.ops) || !d.ops.length) return { ops: [], dropped: false };
    return d.base === fingerprint ? { ops: d.ops, dropped: false, at: d.at || null } : { ops: [], dropped: true };
  } catch (e) { return { ops: [], dropped: false }; }
}

function systemDraftSave(storage, ops, fingerprint, now) {
  try {
    if (!storage) return false;
    if (!ops.length) { storage.removeItem(SYSTEM_DRAFT_KEY); return true; }
    storage.setItem(SYSTEM_DRAFT_KEY, JSON.stringify({ base: fingerprint, ops, at: (now || new Date()).toISOString() }));
    return true;
  } catch (e) { return false; }
}

/* ------------------------------------------------------------ "Your system" card
 * The list is read only. "Change your system" opens a panel (an overlay inside this card) where equipment is added, edited,
 * replaced and removed. The panel works on a list of ops (above); nothing is live until "Apply to System". */
const SYSTEM_GROUP_LABELS = { inverter: "Inverter and battery", plant: "Extra solar", device: "Other devices", ev_charger: "Car charger",
  tariff: "Tariff", forecast: "Solar forecast", events: "Grid events" };
const SYSTEM_STEPS = ["What is it?", "Find it", "Which entities?", "Review"];

class PowerEngineSystemCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._live = [];
    this._pickers = [];
  }

  getCardSize() { return 6; }

  getGridOptions() { return { columns: "full", rows: "auto" }; }

  set hass(hass) {
    this._hass = hass;
    setNames(hass);
    (this._pickers || []).forEach((p) => { p.hass = hass; });
    if (!this._started) this._start();
    else this._update();
  }

  async _start() {
    this._started = true;
    if (!this._read()) { this.style.display = "none"; this._started = false; return; }
    this.style.display = "";
    this._usePicker = await ensureEntityPicker();
    this._readOnly = !(this._hass.user && this._hass.user.is_admin);
    const loaded = systemDraftLoad(this._storage(), this._fp);
    this._ops = loaded.ops;
    this._opsFp = this._fp;
    this._notice = loaded.dropped ? "A draft from earlier was dropped because your system has changed since." : (loaded.ops.length ? "Draft from earlier, kept in this browser." : "");
    this._panel = null;
    this._renderAll();
    this._subscribe();
  }

  /** Read what the app publishes. False when it doesn't (an app too old for this card, or not running). */
  _read() {
    const s = this._hass.states;
    const ver = s[VERSION_SENSOR], cat = catalogueAttrs(s, CATALOGUE_SENSOR), map = s[MAPPING_SENSOR];
    const info = ver && ver.state !== "unavailable" ? wizardInfo(ver.attributes) : null;
    if (!info || !cat || !cat.roles) return false;
    this._verObj = ver; this._mapObj = map;
    this._info = info;
    this._roles = (cat.roles || []).map((r) => Object.assign({ required: "yes" }, r));
    this._settings = cat.settings || catalogueAttrs(s, SETTINGS_SENSOR) || {};
    this._saved = (((map || {}).attributes) || {}).config || {};
    this._retest = (ver.attributes || {}).retest_required === true;
    this._devicesOn = true;                                  // the engine always has them: card and engine ship together
    this._fp = systemFingerprint(Object.assign({}, this._saved, { site: this._info.site }), this._info);
    return true;
  }

  _update() {
    if (this._hass.states[VERSION_SENSOR] !== this._verObj || this._hass.states[MAPPING_SENSOR] !== this._mapObj) {
      if (!this._read()) return;
      if ((this._ops || []).length && this._opsFp !== this._fp && !this._applying) {   // the saved system moved: an old draft no longer fits
        this._ops = []; this._opsFp = this._fp; systemDraftSave(this._storage(), [], this._fp);
        this._notice = "Your system changed, so the draft was dropped.";
      }
      this._opsFp = this._opsFp === undefined ? this._fp : this._opsFp;
      this._renderPage();
    } else { this._tick(); this._tickFlow(); }
  }

  async _subscribe() {
    try {
      this._unsub = await this._hass.connection.subscribeEvents((ev) => {
        if (!this._applying) return;                       // a save from the configuration card is not ours
        const d = ev.data || {};
        this._applying = false;
        if (d.ok) {
          this._ops = []; this._opsFp = undefined; systemDraftSave(this._storage(), [], this._fp);
          this._result = { ok: true, text: `Applied to your system. PowerEngine is reloading. ${d.message || ""}`.trim() };
          this._panel = null; this._work = null; this._notice = "";
          window.dispatchEvent(new CustomEvent("powerengine-config-applied"));
        } else this._result = { ok: false, text: `Not applied: ${d.message}` };
        this._renderAll();
      }, RESULT_EVENT);
    } catch (e) { /* non-admin users can't subscribe; applying is admin-only anyway */ }
  }

  disconnectedCallback() { if (this._unsub) { this._unsub(); this._unsub = null; } }

  _storage() { try { return typeof localStorage !== "undefined" ? localStorage : null; } catch (e) { return null; } }

  // ---- state helpers
  _facts() { return wizardFacts(this._hass); }
  _part(k) { return this._info.parts.find((p) => p.part === k) || null; }
  _nameOf(part) { return (id) => { const r = siteRow(this._info.options, part, id); return r ? r.name : id; }; }
  _cands(part) { return wizardCandidates(part, this._facts(), this._nameOf(part.part)); }

  /** The saved configuration as a draft, with the site the app publishes. */
  _baseDraft() {
    const d = initialDraft(this._saved, [], [], this._settings).draft;
    d.site = siteFromSelection(this._info.site, null);
    if (this._devicesOn) d.devices = deviceDraft(this._saved.devices); else delete d.devices;
    return d;
  }

  _draftWith(ops) { return applyOps(this._baseDraft(), ops || [], this._info); }
  _baseItems() { return systemItems(this._baseDraft(), this._info, this._devicesOn); }

  /** The rows the panel shows: the equipment with the ops applied, plus what is marked for removal (struck through). */
  _panelItems() {
    const work = this._work || [];
    const base = this._baseItems();
    const inBase = new Set(base.map((i) => i.target));
    const items = systemItems(this._draftWith(work.filter((o) => o.op !== "remove")), this._info, this._devicesOn).filter((i) => !work.some((o) => o.op === "remove" && o.target === i.target));
    work.filter((o) => o.op === "remove").forEach((o) => { const b = base.find((i) => i.target === o.target); if (b) items.push(b); });
    items.forEach((i) => { i.tag = opsTag(work, i.target, inBase.has(i.target)); });
    return items.sort((a, b) => SYSTEM_GROUPS.indexOf(a.kind) - SYSTEM_GROUPS.indexOf(b.kind));
  }

  _dirty() { return JSON.stringify(this._work || []) !== this._work0; }

  // ---- drawing
  _style() {
    return el("style", {}, `
      :host { display: block; }
      .content { padding: 0 16px 16px; }
      h2 { margin: 0; font-size: 1.2em; font-weight: 600; } h3 { margin: 12px 0 4px; }
      .top { display: flex; justify-content: space-between; align-items: center; gap: 8px 12px; flex-wrap: wrap; padding: 16px 16px 4px; }
      .muted { color: var(--secondary-text-color); font-size: .9em; }
      .group { font-size: .78em; letter-spacing: .06em; text-transform: uppercase; color: var(--secondary-text-color); margin: 14px 0 2px; }
      .item { display: flex; gap: 8px 12px; align-items: center; flex-wrap: wrap; padding: 10px 0; border-top: 1px solid var(--divider-color); }
      .item .main { flex: 1 1 220px; min-width: 0; }
      .item .name { font-weight: 600; } .item .sub, .item .live { color: var(--secondary-text-color); font-size: .88em; overflow-wrap: anywhere; }
      .item.gone .name { text-decoration: line-through; color: var(--secondary-text-color); }
      .badge { font-size: .75em; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--divider-color); white-space: nowrap; }
      .badge.req { background: rgba(219,68,55,.14); border-color: transparent; }
      .badge.ok { color: var(--success-color, #43a047); border-color: var(--success-color, #43a047); }
      .badge.warn { background: rgba(255,160,0,.18); color: var(--warning-color, #b26a00); border-color: transparent; }
      .tag { font-size: .75em; font-weight: 600; padding: 1px 8px; border-radius: 4px; }
      .tag.new { background: rgba(67,160,71,.18); color: var(--success-color, #2e7d32); }
      .tag.changed { background: rgba(255,160,0,.2); color: var(--warning-color, #b26a00); }
      .tag.removed { background: rgba(219,68,55,.16); color: var(--error-color, #c62828); }
      .banner { padding: 8px 12px; border-radius: 6px; margin: 8px 16px; background: var(--secondary-background-color); display: flex; justify-content: space-between; gap: 8px 12px; align-items: center; flex-wrap: wrap; }
      .banner.ok { background: rgba(67,160,71,.15); } .banner.error { background: rgba(219,68,55,.15); } .banner.warn { background: rgba(255,160,0,.18); }
      .panel .banner { margin: 0; }
      .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; justify-content: flex-end; }
      button { min-height: 36px; padding: 0 14px; cursor: pointer; font: inherit; }
      button.primary { background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); border: none; border-radius: 6px; }
      button.primary:disabled { opacity: .5; cursor: default; }
      button.danger { color: var(--error-color, #db4437); border-color: var(--error-color, #db4437); }
      button.link { background: none; border: none; color: var(--primary-color); padding: 0; min-height: 0; text-decoration: underline; }
      a { color: var(--primary-color); }
      .shade { position: fixed; inset: 0; background: rgba(0,0,0,.5); z-index: 8; display: flex; justify-content: center; align-items: stretch; padding: 16px; box-sizing: border-box; }
      .panel { background: var(--card-background-color, #fff); color: var(--primary-text-color); border-radius: 12px; width: 100%; max-width: 860px; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
      .panel > header { padding: 14px 16px; border-bottom: 1px solid var(--divider-color); display: flex; justify-content: space-between; align-items: center; gap: 8px; }
      .panel > .body { padding: 16px; overflow: auto; flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; }
      .panel > footer { padding: 12px 16px; border-top: 1px solid var(--divider-color); display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; align-items: center; }
      .steps { display: flex; gap: 6px; flex-wrap: wrap; font-size: .88em; color: var(--secondary-text-color); }
      .steps span { padding: 2px 10px; border-radius: 99px; background: var(--secondary-background-color); }
      .steps span.now { background: var(--primary-color); color: var(--text-primary-color, #fff); } .steps span.done { color: var(--primary-text-color); }
      .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px; }
      .tile { text-align: left; padding: 12px; display: flex; flex-direction: column; gap: 4px; height: 100%; border: 1px solid var(--divider-color); border-radius: 8px; background: none; color: inherit; }
      .tile small { color: var(--secondary-text-color); }
      .cand { display: flex; gap: 8px 12px; align-items: center; border: 1px solid var(--divider-color); border-radius: 8px; padding: 10px 12px; cursor: pointer; flex-wrap: wrap; }
      .cand .main { flex: 1 1 200px; min-width: 0; } .cand.sel { border-color: var(--primary-color); box-shadow: 0 0 0 1px var(--primary-color); } .cand.used { opacity: .55; cursor: default; }
      .row { padding: 6px 0; border-top: 1px solid var(--divider-color); }
      .row .head { display: flex; gap: 6px 10px; align-items: center; flex-wrap: wrap; } .row .label { font-weight: 600; }
      .row .desc, .row .live { color: var(--secondary-text-color); font-size: .88em; } .row .problem { color: var(--error-color, #db4437); font-size: .88em; }
      .row.bad .label { color: var(--error-color, #db4437); }
      .ctl { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; margin-top: 4px; }
      .ctl select, .ctl input[type=text], .ctl input[type=number], input.search { min-height: 36px; box-sizing: border-box; }
      input.search { width: 100%; }
      ha-entity-picker { display: block; min-width: 260px; flex: 1; }
      .impact { border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 6px; background: rgba(255,160,0,.18); }
      .impact.bad { background: rgba(219,68,55,.14); } .impact ul { margin: 0; padding-left: 18px; }
      details { margin: 6px 0; } summary { cursor: pointer; } ul { margin: 4px 0; padding-left: 20px; } textarea { width: 100%; box-sizing: border-box; }
      .sumrow { display: flex; gap: 8px 12px; align-items: baseline; padding: 6px 0; border-top: 1px solid var(--divider-color); flex-wrap: wrap; }
    `);
  }

  _renderAll() {
    const root = this.shadowRoot;
    if (!root || !this._info) return;
    this._pageBox = el("ha-card", {});
    this._shadeBox = el("div", {});
    root.replaceChildren(this._style(), this._pageBox, this._shadeBox);
    this._renderPage();
    this._renderShade();
  }

  _renderPage() {
    if (!this._pageBox) return;
    this._live = [];
    const box = this._pageBox;
    const kids = [];
    const change = el("button", { class: "primary", disabled: this._readOnly, onclick: () => this._open() }, "Change your system");
    kids.push(el("div", { class: "top" }, el("h2", {}, "Your system"), change));
    if (this._readOnly) kids.push(el("div", { class: "banner" }, "View only: log in as an admin to change your system."));
    if (this._result) kids.push(el("div", { class: `banner ${this._result.ok ? "ok" : "error"}` }, this._result.text));
    if (this._retest) kids.push(el("div", { class: "banner error" }, SITE_RETEST));
    if (this._notice) kids.push(el("div", { class: "banner" }, this._notice));
    const ops = this._ops || [];
    if (ops.length) {
      const sum = opsSummary(ops, this._baseItems(), this._info, this._devicesOn, systemItems(this._draftWith(ops), this._info, this._devicesOn));
      const text = sum.map((r) => `${r.tag} ${r.name}`).join("; ");
      const actions = this._discardAsk
        ? [el("span", {}, "Discard the draft?"), el("button", { class: "danger", onclick: () => { this._ops = []; this._discardAsk = false; this._notice = ""; systemDraftSave(this._storage(), [], this._fp); this._renderPage(); } }, "Yes, discard"),
          el("button", { onclick: () => { this._discardAsk = false; this._renderPage(); } }, "Keep")]
        : [el("button", { onclick: () => this._open() }, "Edit draft"), el("button", { class: "danger", onclick: () => { this._discardAsk = true; this._renderPage(); } }, "Discard draft"),
          el("button", { class: "primary", disabled: this._readOnly, onclick: () => this._open("apply") }, "Apply to System")];
      kids.push(el("div", { class: "banner warn" }, el("span", {}, el("strong", {}, `Draft: ${ops.length} change${ops.length === 1 ? "" : "s"}, not applied to your system. `), text, "."), el("div", { class: "actions" }, actions)));
    }
    const items = this._baseItems();
    const facts = this._facts();
    const missing = systemMissingParts(items, this._info);
    if (missing.length) kids.push(el("div", { class: "banner warn" }, `Still to add: ${missing.map((p) => p.title).join(", ")}. PowerEngine needs ${missing.length === 1 ? "it" : "them"} to work.`));
    const list = el("div", { class: "content" });
    if (!items.length) list.append(el("div", { class: "muted", style: "padding: 12px 0" }, "Nothing is set up yet. Choose Change your system to add your inverter and tariff."));
    let last = "";
    items.forEach((it) => {
      if (it.kind !== last) { list.append(el("div", { class: "group" }, SYSTEM_GROUP_LABELS[it.kind] || it.title)); last = it.kind; }
      list.append(this._itemRow(it, null, facts, this._live));
    });
    kids.push(list);
    box.replaceChildren(...kids);
    this._tick();
  }

  /** One row of the list: name, status, a line about what it is, and a live value that updates without a redraw. */
  _itemRow(it, controls, facts, sink) {
    const cfg = this._saved;
    let sub = "", name = it.name;
    if (it.part) {
      const part = this._part(it.part);
      const cands = part ? wizardCandidates(part, facts, this._nameOf(it.part)) : [];
      const inUse = part ? wizardInUse(part, cands, cfg.inputs, this._info.site) : null;
      if (it.option === "auto" && inUse) name = this._nameOf(it.part)(inUse.option);
      sub = inUse && inUse.device ? wizardDeviceName(inUse.device) : "";
      if (it.kind === "inverter") {
        const fw = this._info.site.inverter_firmware;
        sub = [sub, fw ? `firmware ${fw}` : (this._info.detected ? `firmware ${this._info.detected} (detected)` : "")].filter(Boolean).join(", ");
      }
    } else if (it.plant) sub = `Power: ${(it.plant.power || {}).entity || "not set"}. ${SYSTEM_PLANT_NOTE}`;
    else if (it.device) sub = `${(siteRow(this._info.options, "inverter", it.device.adapter) || { name: it.device.adapter }).name}${it.device.firmware ? `, firmware ${it.device.firmware}` : ""}. Read only.`;
    const live = el("span", { class: "live" });
    sink.push(() => { live.textContent = this._liveText(it); });
    const badge = it.status ? el("span", { class: `badge ${it.status === "verified" ? "ok" : it.status === "read only" ? "" : "warn"}`,
      title: it.status === "verified" ? "Tested on real hardware" : it.status === "read only" ? "" : "Not fully tested: Active is refused until it is" }, it.status === "verified" ? "verified" : it.status) : null;
    return el("div", { class: `item${it.tag === "removed" ? " gone" : ""}` },
      el("div", { class: "main" }, el("div", { class: "name" }, name), sub ? el("div", { class: "sub" }, sub) : null), live, badge,
      it.tag ? el("span", { class: `tag ${it.tag}` }, it.tag === "removed" ? "will be removed" : it.tag) : null, controls);
  }

  _liveText(it) {
    const st = (id) => (id ? this._hass.states[id] : null);
    const show = (s) => (s ? `${s.state} ${((s.attributes || {}).unit_of_measurement) || ""}`.trim() : "");
    if (it.plant) return show(st((it.plant.power || {}).entity));
    if (it.device) { const r = deviceReadout(this._hass.states, it.device); return r.startsWith("No inputs") || r.startsWith("Waiting") ? "" : r; }
    const part = it.part ? this._part(it.part) : null;
    if (!part) return "";
    const keys = it.kind === "inverter" ? ["battery_soc"].concat(part.roles || []) : (part.roles || []);
    for (const k of keys) {
      const sp = (this._saved.inputs || {})[k];
      const s = sp && sp.entity ? st(sp.entity) : null;
      if (s && s.state !== "unavailable") { const r = this._roles.find((x) => x.key === k); return `${r ? r.label : k}: ${show(s)}`; }
    }
    return "";
  }

  _tick() { (this._live || []).forEach((f) => { try { f(); } catch (e) { /* a row that can't update is left as it was */ } }); }

  // ---- the panel
  _open(view) {
    this._work = (this._ops || []).slice();
    this._work0 = JSON.stringify(this._work);
    this._result = null;
    this._panel = { view: view || "list" };
    this._renderShade();
  }

  _closePanel() { this._panel = null; this._work = null; this._f = null; this._renderShade(); this._renderPage(); }

  _tryClose() { if (this._dirty()) { this._panel = { view: "close" }; this._renderShade(); } else this._closePanel(); }

  _saveDraft() {
    this._ops = (this._work || []).slice();
    this._opsFp = this._fp;
    this._notice = this._ops.length ? "Draft saved in this browser." : "";
    if (!systemDraftSave(this._storage(), this._ops, this._fp)) this._notice = this._ops.length ? "Draft kept until you close this page (this browser would not store it)." : "";
    this._closePanel();
  }

  _toList() { this._panel = { view: "list" }; this._f = null; this._renderShade(); }

  _renderShade() {
    const box = this._shadeBox;
    if (!box) return;
    this._pickers = [];
    this._flowLive = [];
    if (!this._panel) { box.replaceChildren(); return; }
    const p = this._panel;
    const body = { list: this._viewList, flow: this._viewFlow, remove: this._viewRemove, apply: this._viewApply, close: this._viewClose }[p.view].call(this);
    const panel = el("div", { class: "panel", role: "dialog", "aria-modal": "true", "aria-label": "Change your system" }, ...body);
    const shade = el("div", { class: "shade", tabindex: "-1", onclick: (ev) => { if (ev.target === shade && p.view === "list") this._tryClose(); },
      onkeydown: (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); if (p.view === "list") this._tryClose(); else this._toList(); } } }, panel);
    box.replaceChildren(shade);
    const first = panel.querySelector("button.primary:not(:disabled)") || panel.querySelector("button");
    if (first && !p.noFocus) first.focus();
    this._tickFlow();
  }

  _tickFlow() { (this._flowLive || []).forEach((f) => { try { f(); } catch (e) { /* leave as is */ } }); }

  _viewList() {
    const items = this._panelItems();
    const n = (this._work || []).length;
    const facts = this._facts();
    const body = el("div", { class: "body" }, el("div", { class: "top", style: "padding: 0" },
      el("span", { class: "muted" }, "Nothing is live until you choose Apply to System. Save draft keeps your changes for later."),
      el("button", { class: "primary", onclick: () => { this._f = this._newFlow(); this._panel = { view: "flow" }; this._renderShade(); } }, "+ Add")));
    let last = "";
    items.forEach((it) => {
      if (it.kind !== last) { body.append(el("div", { class: "group" }, SYSTEM_GROUP_LABELS[it.kind] || it.title)); last = it.kind; }
      const ctl = el("div", { class: "actions" });
      if (it.tag === "removed") ctl.append(el("button", { onclick: () => { this._work = opsUndoRemove(this._work, it.target); this._renderShade(); } }, "Undo"));
      else {
        ctl.append(el("button", { onclick: () => this._edit(it) }, "Edit"));
        if (it.required) ctl.append(el("button", { onclick: () => this._replace(it) }, "Replace"));
        else ctl.append(el("button", { class: "danger", onclick: () => { this._panel = { view: "remove", target: it.target }; this._renderShade(); } }, "Remove"));
      }
      body.append(this._itemRow(it, ctl, facts, this._flowLive));
    });
    if (!items.length) body.append(el("div", { class: "muted" }, "Nothing set up. Choose + Add to start with your inverter."));
    const missing = systemMissingParts(systemItems(this._draftWith(this._work), this._info, this._devicesOn), this._info);
    if (missing.length) body.append(el("div", { class: "banner warn" }, `Still to add: ${missing.map((m) => m.title).join(", ")}.`));
    return [el("header", {}, el("h2", {}, "Change your system"), el("button", { onclick: () => this._tryClose() }, "Close")), body,
      el("footer", {}, el("span", { class: "muted" }, n ? `${n} change${n === 1 ? "" : "s"} in this draft` : "No changes"),
        el("div", { class: "actions" }, el("button", { onclick: () => this._tryClose() }, this._dirty() ? "Cancel" : "Close"),
          el("button", { disabled: !this._dirty(), onclick: () => this._saveDraft() }, "Save draft"),
          el("button", { class: "primary", disabled: !n, onclick: () => { this._panel = { view: "apply" }; this._renderShade(); } }, "Apply to System")))];
  }

  _viewClose() {
    const n = (this._work || []).length;
    return [el("header", {}, el("h2", {}, "Close without applying?")),
      el("div", { class: "body" }, el("div", {}, `You have unsaved edits (${n} change${n === 1 ? "" : "s"} in the draft).`),
        el("div", { class: "muted" }, "Save draft keeps them in this browser so you can come back. Discard changes throws them away.")),
      el("footer", {}, el("button", { onclick: () => this._toList() }, "Keep editing"),
        el("div", { class: "actions" }, el("button", { class: "danger", onclick: () => this._closePanel() }, "Discard changes"),
          el("button", { class: "primary", onclick: () => this._saveDraft() }, "Save draft")))];
  }

  _viewRemove() {
    const it = this._panelItems().find((i) => i.target === this._panel.target);
    if (!it) return this._viewList();
    const im = systemImpact(it, this._info, this._draftWith(this._work), this._roles);
    const body = el("div", { class: "body" }, el("h3", { style: "margin: 0" }, `Remove ${it.name}?`),
      el("div", { class: `impact ${im.level}` }, el("div", {}, T(im.lead)), im.items.length ? el("ul", {}, im.items.map((x) => el("li", {}, T(x)))) : null,
        im.features.length ? el("div", {}, `Switched off with it: ${im.features.join(", ")}.`) : null,
        im.roles.length ? el("div", {}, `Inputs that will no longer be used: ${im.roles.join(", ")}.`) : null));
    let clearBox = null;
    if (it.part && im.roleKeys.length) {
      clearBox = el("input", { type: "checkbox", checked: true });
      body.append(el("label", { class: "ctl" }, clearBox, " Also clear the saved entity mappings for it"));
    }
    body.append(el("div", { class: "muted" }, "PowerEngine does not change Active, Passive or Pause itself. You can undo this until you apply to the system."));
    const confirm = el("button", { class: "danger", onclick: () => {
      const extra = { kind: it.kind, part: it.part, title: it.title, label: it.name, clear: it.part && clearBox && clearBox.checked ? im.roleKeys : [] };
      this._work = opsRemove(this._work, it.target, this._baseItems().some((b) => b.target === it.target), extra);
      this._toList();
    } }, "Mark for removal");
    return [el("header", {}, el("h2", {}, "Remove from your system"), el("button", { onclick: () => this._toList() }, "Cancel")), body,
      el("footer", {}, el("span", {}), el("div", { class: "actions" }, el("button", { class: "primary", onclick: () => this._toList() }, "Keep it"), im.blocked
        ? el("button", { onclick: () => this._replace(it) }, "Replace instead") : confirm))];
  }

  _viewApply() {
    const ops = this._work || [];
    const base = this._baseItems();
    const after = systemItems(this._draftWith(ops), this._info, this._devicesOn);
    const sum = opsSummary(ops, base, this._info, this._devicesOn, after);
    const body = el("div", { class: "body" }, el("h3", { style: "margin: 0" }, "Apply these changes to your system?"));
    sum.forEach((r) => body.append(el("div", { class: "sumrow" }, el("span", { class: `tag ${r.tag === "add" ? "new" : r.tag === "change" ? "changed" : "removed"}` }, r.tag), el("strong", {}, r.name), el("span", { class: "muted" }, r.what))));
    const next = this._draftWith(ops).site;
    if (this._info.site.inverter && siteNeedsWarning(this._info.options, siteFromSelection(this._info.site, null), next)) body.append(el("div", { class: "impact" }, SITE_WARNING));
    const missing = systemMissingParts(after, this._info);
    if (missing.length) body.append(el("div", { class: "impact" }, `Still missing after this: ${missing.map((m) => m.title).join(", ")}. PowerEngine will start but cannot work until ${missing.length === 1 ? "it is" : "they are"} added.`));
    body.append(el("div", { class: "muted" }, "This writes the configuration and PowerEngine reloads it. Your other settings are not touched. A backup of the old configuration is kept."));
    if (this._result && !this._result.ok) body.append(el("div", { class: "banner error" }, this._result.text));
    return [el("header", {}, el("h2", {}, "Apply to System")), body,
      el("footer", {}, el("button", { disabled: this._applying, onclick: () => this._toList() }, "Back"),
        el("div", { class: "actions" }, el("button", { disabled: this._applying, onclick: () => this._saveDraft() }, "Save draft instead"),
          el("button", { class: "primary", disabled: this._applying || this._readOnly || !ops.length, onclick: () => this._apply() }, this._applying ? "Applying…" : "Apply to System")))];
  }

  async _apply() {
    const cfg = buildApplyConfig(this._saved, this._roles, this._settings, this._work, this._info, this._devicesOn);
    this._applying = true;
    this._result = null;
    this._renderShade();
    try {
      await this._hass.callWS({ type: "fire_event", event_type: SAVE_EVENT, event_data: { config: cfg } });
      setTimeout(() => { if (this._applying) { this._applying = false; this._result = { ok: false, text: SAVE_NO_REPLY }; this._renderShade(); } }, SAVE_WAIT_MS);
    } catch (e) {
      this._applying = false;
      this._result = { ok: false, text: `Could not send: ${e.message || e}. Applying needs an admin user.` };
      this._renderShade();
    }
  }

  // ---- add, edit and replace
  _newFlow() { return { mode: "add", step: 1, kind: null, pick: null, inputs: {}, plant: null, device: null, firmware: undefined, says: {}, showAll: false, notice: "", note: "", auto: {}, open: false }; }

  /** The working draft's current inputs for a part's roles (a copy). */
  _partInputs(part) {
    const d = this._draftWith(this._work);
    const out = {};
    (part.roles || []).forEach((k) => { if (d.inputs[k]) out[k] = JSON.parse(JSON.stringify(d.inputs[k])); });
    return out;
  }

  _edit(it) {
    const f = this._newFlow();
    f.mode = "edit"; f.kind = it.kind; f.target = it.target; f.step = 3; f.showAll = false;
    const d = this._draftWith(this._work);
    if (it.part) {
      const part = this._part(it.part);
      f.inputs = this._partInputs(part);
      f.firmware = d.site.inverter_firmware || null;
      const cands = this._cands(part);
      const inUse = wizardInUse(part, cands, d.inputs, d.site);
      f.pick = inUse ? { cand: inUse.key, option: inUse.option } : { option: d.site[it.part] === "auto" ? (cands[0] || {}).option || "auto" : d.site[it.part] };
      if (!inUse) f.showAll = true;
      if (it.part === "inverter") { const pl = d.solar_plants[0] || {}; f.plant = { power: Object.assign({}, pl.power || {}), energy_today: Object.assign({}, pl.energy_today || {}) }; }
    } else if (it.plant) { f.plant = JSON.parse(JSON.stringify(it.plant)); f.plant.power = f.plant.power || {}; f.plant.energy_today = f.plant.energy_today || {}; f.showAll = true; }
    else if (it.device) { f.device = JSON.parse(JSON.stringify(it.device)); f.device.inputs = f.device.inputs || {}; f.showAll = true; }
    this._f = f;
    this._panel = { view: "flow" };
    this._renderShade();
  }

  _replace(it) {
    const f = this._newFlow();
    f.mode = "replace"; f.kind = it.kind; f.target = it.target; f.step = 2;
    this._f = f;
    this._panel = { view: "flow" };
    this._renderShade();
  }

  _chooseKind(kind) {
    const f = this._f;
    f.kind = kind.kind; f.step = 2;
    if (kind.part) {
      f.target = kind.part;
      if (this._panelItems().some((i) => i.target === kind.part && i.tag !== "removed")) f.mode = "replace";
    } else if (kind.kind === "plant") { f.plant = { id: "", name: "", forecast: "none", enabled: true, power: {}, energy_today: {} }; }
    else if (kind.kind === "device") { f.device = { id: "", adapter: (siteRows(this._info.options, "inverter")[0] || {}).id || "", name: "", firmware: "", control: "read_only", inputs: {} }; }
    this._renderShade();
  }

  _kindInfo(kind) { return systemKinds(this._info, this._devicesOn).find((k) => k.kind === kind) || { kind, title: kind }; }

  /** The op the flow would stage (also used to preview the draft it makes, for the "required" badges and checks). */
  _flowOp(f) {
    if (f.kind === "plant") {
      const id = f.target ? f.target.slice("plant:".length) : wizardPlantId(f.plant.name || "plant", this._draftWith(this._work).solar_plants.map((p) => p.id));
      return { target: `plant:${id}`, op: "set", kind: "plant", title: "Solar plant", label: f.plant.name || id, plant: Object.assign({}, f.plant, { id, name: f.plant.name || id, enabled: true }) };
    }
    if (f.kind === "device") {
      const id = f.target ? f.target.slice("device:".length) : deviceNewId(f.device.name || "device", (this._draftWith(this._work).devices || []).map((x) => x.id));
      return { target: `device:${id}`, op: "set", kind: "device", title: "Other device", label: f.device.name || id, device: Object.assign({}, f.device, { id, name: f.device.name || id, control: "read_only" }) };
    }
    const part = this._part(f.kind);
    const inputs = {};
    (part.roles || []).forEach((k) => { inputs[k] = f.inputs[k] || null; });
    const op = { target: f.kind, op: "set", kind: f.kind, part: f.kind, title: part.title, label: part.title, option: (f.pick || {}).option || (this._draftWith(this._work).site[f.kind]), inputs };
    if (f.kind === "inverter") { op.firmware = f.firmware === undefined ? this._draftWith(this._work).site.inverter_firmware || null : f.firmware; op.plant = { power: (f.plant || {}).power || {}, energy_today: (f.plant || {}).energy_today || {} }; }
    return op;
  }

  _eff(f) { return applyOps(this._draftWith(this._work), [this._flowOp(f)], this._info); }

  _cand(f) {
    if (!f.pick || !f.pick.cand) return null;
    const part = this._part(f.kind);
    return part ? this._cands(part).find((c) => c.key === f.pick.cand) || null : null;
  }

  /** Fill a part's empty inputs from the picked device (never over what the user chose). */
  _suggest(force) {
    const f = this._f;
    if (!f.kind || !this._part(f.kind)) return;
    const part = this._part(f.kind), cand = this._cand(f), facts = this._facts();
    wizardRoles(part, this._roles).forEach((r) => {
      const cur = f.inputs[r.key];
      const have = cur && (cur.entity || cur.value !== undefined);
      if (r.kind === "static" || (have && !(force || (cur.entity && f.auto[r.key] === cur.entity)))) return;
      const sg = wizardSuggest(r, cand, facts);
      if (sg.entity) { f.inputs[r.key] = { entity: sg.entity }; f.auto[r.key] = sg.entity; }
      else if (force && cur && cur.entity && f.auto[r.key] === cur.entity) delete f.inputs[r.key];
    });
    if (f.kind === "inverter") {
      f.plant = f.plant || { power: {}, energy_today: {} };
      WIZARD_PLANT.forEach(([which]) => {
        if ((f.plant[which] || {}).entity) return;
        const g = wizardPlantGuess(which, cand, facts, this._hass.states);
        if (g.entity) f.plant[which] = { entity: g.entity };
      });
    }
  }

  /** Why the user can't leave a step yet, in words, or "". */
  _blocked(step) {
    const f = this._f;
    if (step === 2) {
      if (f.kind === "plant" || f.kind === "device") return "";
      if (!f.pick || !f.pick.option) {
        const p = this._part(f.kind);
        return `Pick the ${p.title.toLowerCase()} to use, or choose its type by hand below.`;
      }
    }
    if (step === 3) {
      if (f.kind === "plant") {
        const p = f.plant;
        if (!(p.power && p.power.entity) || !(p.energy_today && p.energy_today.entity)) return "A solar plant needs both its power and its energy today.";
        return "";
      }
      if (f.kind === "device") {
        if (!f.device.adapter) return "Choose what kind of inverter or battery it is.";
        if (!Object.values(f.device.inputs || {}).some((s) => s && s.entity)) return "Choose at least one input.";
        return "";
      }
      const miss = wizardMissing(this._eff(f), this._info.parts, this._roles, [f.kind]);
      if (miss.length) return `${miss.length} required input${miss.length === 1 ? " is" : "s are"} still empty: ${miss.slice(0, 4).map((m) => m.role.label).join(", ")}${miss.length > 4 ? " and more" : ""}.`;
    }
    return "";
  }

  _go(step) {
    const f = this._f;
    if (step > f.step) {
      const why = this._blocked(f.step);
      if (why) { f.notice = why; this._renderShade(); return; }
    }
    f.notice = "";
    if (step === 3 && f.mode !== "edit") this._suggest(false);
    f.step = step;
    this._renderShade();
  }

  _viewFlow() {
    const f = this._f;
    const bar = el("div", { class: "steps" }, SYSTEM_STEPS.map((l, i) => el("span", { class: i + 1 === f.step ? "now" : i + 1 < f.step ? "done" : "" }, `${i + 1}. ${l}`)));
    const body = el("div", { class: "body" }, bar, [this._stepKind, this._stepFind, this._stepEntities, this._stepReview][f.step - 1].call(this));
    if (f.notice) body.append(el("div", { class: "banner warn" }, f.notice));
    const back = () => {
      if (f.step === 1 || (f.step === 2 && f.mode === "replace") || (f.step === 3 && f.mode === "edit")) this._toList();
      else if (f.step === 4 && f.mode === "edit") { f.step = 3; this._renderShade(); }
      else { f.notice = ""; f.step -= 1; this._renderShade(); }
    };
    const last = f.step === 4;
    const next = f.step === 1 ? null : el("button", { class: "primary", onclick: () => (last ? this._stage() : this._go(f.step + 1)) },
      last ? (f.mode === "add" ? "Add to list" : "Done") : "Next");
    const title = f.mode === "edit" ? "Edit" : f.mode === "replace" ? "Replace" : "Add to your system";
    return [el("header", {}, el("h2", {}, title), el("button", { onclick: () => this._toList() }, "Cancel")), body,
      el("footer", {}, el("button", { onclick: back }, "Back"), next || el("span", {}))];
  }

  _stepKind() {
    const f = this._f;
    const tiles = el("div", { class: "tiles" });
    systemKinds(this._info, this._devicesOn).forEach((k) => {
      const have = k.single && this._panelItems().some((i) => i.target === k.part && i.tag !== "removed");
      tiles.append(el("button", { class: "tile", onclick: () => this._chooseKind(k) }, el("strong", {}, k.title), el("small", {}, k.why),
        have ? el("small", { style: "color: var(--warning-color, #b26a00)" }, "You have one already: this replaces it") : null));
    });
    return el("div", { style: "display: flex; flex-direction: column; gap: 12px" }, el("div", {}, "What are you adding?"), tiles);
  }

  /** Cards for HA devices (a part's candidates, or energy devices for a plant or other device). */
  _stepFind() {
    const f = this._f;
    const kids = [];
    const facts = this._facts();
    if (f.kind === "plant" || f.kind === "device") return this._findDevice(f, facts);
    const part = this._part(f.kind);
    const cands = this._cands(part);
    const saved = this._baseDraft();
    const inUse = wizardInUse(part, cands, saved.inputs, saved.site);
    kids.push(el("div", {}, f.mode === "replace" ? `Replace your ${part.title.toLowerCase()} with:` : `Found in Home Assistant for ${part.title.toLowerCase()}:`));
    const search = el("input", { type: "search", class: "search", placeholder: "Search by name, brand or model", "aria-label": "Search", oninput: (ev) => {
      const q = ev.target.value;
      list.querySelectorAll(".cand").forEach((c) => { c.style.display = matchesSearch(c.dataset.text, q) ? "" : "none"; });
    } });
    const list = el("div", { style: "display: flex; flex-direction: column; gap: 8px" });
    if (cands.length > 6) kids.push(search);
    cands.forEach((c) => {
      const used = !!inUse && inUse.key === c.key && f.mode === "replace";
      const row = this._optionRowOf(f.kind, c.option);
      const card = el("div", { class: `cand${f.pick && f.pick.cand === c.key ? " sel" : ""}${used ? " used" : ""}`, role: "button", tabindex: used ? "-1" : "0", "data-text": c.label,
        onclick: () => { if (used) return; f.pick = { cand: c.key, option: c.option }; f.showAll = false; f.notice = ""; this._renderShade(); },
        onkeydown: (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); card.click(); } } },
        el("div", { class: "main" }, el("div", { class: "name" }, c.label), el("div", { class: "sub" }, c.device ? `${c.device.manufacturer} ${c.device.model}`.trim() : "Found by entity name")),
        row ? el("span", { class: `badge ${row.status === "verified" ? "ok" : "warn"}` }, row.status === "verified" ? "verified" : row.status) : null,
        inUse && inUse.key === c.key ? el("span", { class: "badge" }, "in use now") : null);
      list.append(card);
    });
    kids.push(list);
    if (!cands.length) kids.push(el("div", { class: "muted" }, "Nothing found in Home Assistant for this. Install and set up its integration first, or choose its type by hand below."));
    const opts = siteRows(this._info.options, f.kind).filter((r) => r.id !== "auto");
    if (opts.length) {
      const sel = el("select", { "aria-label": "Type, by hand", onchange: (ev) => { f.pick = ev.target.value ? { option: ev.target.value } : null; f.showAll = true; f.notice = ""; this._renderShade(); } },
        el("option", { value: "" }, "Choose its type by hand…"), opts.map((r) => el("option", { value: r.id }, siteOptionLabel(r))));
      sel.value = f.pick && !f.pick.cand ? f.pick.option : "";
      kids.push(el("div", { class: "ctl" }, sel));
    }
    if (f.pick && f.pick.option) {
      const row = this._optionRowOf(f.kind, f.pick.option);
      if (row && row.status !== "verified") kids.push(el("div", { class: "muted" }, "PowerEngine will only run Passive on this until it has been tested on real hardware."));
    }
    kids.push(el("div", { class: "muted" }, "Not in the list? ", el("button", { class: "link", onclick: () => { f.open = !f.open; this._renderShade(); } }, "Send us its entity list"), " so support can be added."));
    if (f.open) kids.push(this._exportBox(part, facts));
    return el("div", { style: "display: flex; flex-direction: column; gap: 10px" }, kids);
  }

  _optionRowOf(part, id) { return siteRow(this._info.options, part, id); }

  _usedEntities() { return wizardUsedEntities(this._draftWith(this._work)); }

  /** Devices to pick from for an extra solar plant or another device. */
  _findDevice(f, facts) {
    const kids = [el("div", {}, f.kind === "plant" ? "Which device is it? (Or skip this and choose the entities by hand in the next step.)" : "Which device is it? (Optional: it only narrows the entity lists in the next step.)")];
    const used = this._usedEntities();
    const owned = new Set();
    this._info.parts.forEach((p) => wizardCandidates(p, facts).forEach((c) => { if (c.device) owned.add(c.device.id); }));
    const found = wizardOthers(this._info.parts, facts, this._hass.states, used);
    const foundIds = new Set(found.map((x) => x.id));
    const rest = wizardEnergyDevices(facts, this._hass.states).filter((x) => !foundIds.has(x.id) && !owned.has(x.id) && !x.entities.some((id) => used.has(id)));
    const list = el("div", { style: "display: flex; flex-direction: column; gap: 8px" });
    const card = (d, hint) => {
      const c = el("div", { class: `cand${f.hadev === d.id ? " sel" : ""}`, role: "button", tabindex: "0", "data-text": wizardDeviceName(d),
        onclick: () => {
          f.hadev = d.id;
          if (f.kind === "plant") { const g = wizardPlantFromDevice(d, facts, this._hass.states); f.plant.name = f.plant.name || g.name; f.plant.power = g.power; f.plant.energy_today = g.energy_today; }
          else { f.device.name = f.device.name || d.name; f.device.firmware = f.device.firmware || d.sw_version || ""; }
          this._renderShade();
        }, onkeydown: (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); c.click(); } } },
        el("div", { class: "main" }, el("div", { class: "name" }, wizardDeviceName(d)), el("div", { class: "sub" }, hint)));
      return c;
    };
    found.forEach((d) => list.append(card(d, d.kind === "solar" ? "Looks like a solar source" : "Has a battery")));
    rest.forEach((d) => list.append(card(d, "Reports power and energy")));
    if (!found.length && !rest.length) list.append(el("div", { class: "muted" }, "No unused energy devices found in Home Assistant."));
    kids.push(list);
    if (f.kind === "device") {
      const adapters = siteRows(this._info.options, "inverter");
      const sel = el("select", { "aria-label": "Kind of inverter or battery", onchange: (ev) => { f.device.adapter = ev.target.value; this._renderShade(); } },
        adapters.map((r) => el("option", { value: r.id }, siteOptionLabel(r))));
      sel.value = f.device.adapter;
      kids.push(el("div", { class: "ctl" }, el("span", {}, "What kind is it?"), sel));
      kids.push(el("div", { class: "muted" }, "Not supported yet? ", el("button", { class: "link", onclick: () => { f.open = !f.open; this._renderShade(); } }, "Send us its entity list"), "."));
      if (f.open) kids.push(this._exportBox(this._part("inverter"), facts));
    }
    return el("div", { style: "display: flex; flex-direction: column; gap: 10px" }, kids);
  }

  /** The export for an unsupported device: a scrubbed entity list, downloaded or copied, and a link to a new issue. */
  _exportBox(part, facts) {
    const f = this._f;
    const box = el("div", { class: "exportbox", style: "display: flex; flex-direction: column; gap: 8px" });
    box.append(el("div", { class: "banner warn" }, "Send us a list of the device's entities and we can write support for it. The list holds entity names, units and current values only; long numbers (meter and account numbers, serials) are removed first, and you can read the file before you send it."));
    const cand = this._cand(f);
    const devs = wizardEnergyDevices(facts, this._hass.states);
    const sel = el("select", { "aria-label": "Device", onchange: (ev) => { f.exportDevice = ev.target.value; } },
      el("option", { value: "" }, "Choose the device…"), devs.map((d) => el("option", { value: d.id }, wizardDeviceName(d))));
    f.exportDevice = f.exportDevice || f.hadev || (cand && cand.device ? cand.device.id : "");
    sel.value = f.exportDevice || "";
    const note = el("textarea", { rows: 2, placeholder: "Anything we should know? (make, model, firmware: no personal details)" });
    note.value = f.note || "";
    note.addEventListener("input", () => { f.note = note.value; });
    const flash = (text) => { let n = box.querySelector(".flash"); if (!n) { n = el("div", { class: "banner ok flash" }); box.append(n); } n.textContent = text; };
    const go = (how) => {
      const did = sel.value;
      const looseIds = cand && !cand.device ? cand.entityIds : [];
      if (!did && !looseIds.length) { flash("Choose the device first."); return; }
      const data = buildCandidateExport({ hass: this._hass, facts, deviceIds: did ? [did] : [], looseIds, note: f.note, now: new Date(),
        appVersion: ((this._hass.states[VERSION_SENSOR] || {}).state) || null, chosen: { [f.kind]: f.pick && f.pick.option ? f.pick.option : "unlisted" } });
      const text = JSON.stringify(data, null, 1);
      if (how === "copy") {
        (navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(text) : Promise.reject(new Error("no clipboard")))
          .then(() => flash(`Copied ${data.entities.length} entities.`), () => flash("Could not copy: use Download."));
      } else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
        a.download = candidateFileName(new Date());
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        flash(`Downloaded ${data.entities.length} entities from ${data.devices.length} device(s).`);
      }
    };
    box.append(el("div", { class: "ctl" }, sel), note, el("div", { class: "ctl" },
      el("button", { class: "primary", onclick: () => go("download") }, "Download candidate entities"), el("button", { onclick: () => go("copy") }, "Copy"),
      el("a", { href: WIZARD_ISSUES, target: "_blank", rel: "noopener" }, "Open a GitHub issue and attach it")));
    return box;
  }

  /** An entity picker narrowed to `ids` (all when empty), or a text box with a list when the picker isn't available. */
  _picker(value, domains, ids, onChange, label) {
    if (this._usePicker) {
      const pk = document.createElement("ha-entity-picker");
      pk.hass = this._hass; pk.value = value || ""; pk.includeDomains = domains; pk.allowCustomEntity = true;
      if (ids && ids.length) pk.includeEntities = ids;
      pk.label = label;
      pk.addEventListener("value-changed", (ev) => onChange(ev.detail.value || ""));
      this._pickers.push(pk);
      return pk;
    }
    const listId = `pe-s-${Math.random().toString(36).slice(2)}`;
    const all = (ids && ids.length ? ids : this._facts().ids).filter((id) => domains.includes(id.split(".")[0])).sort();
    return el("span", { style: "display: contents" }, el("input", { type: "text", value: value || "", list: listId, placeholder: label, onchange: (ev) => onChange(ev.target.value.trim()) }),
      el("datalist", { id: listId }, all.map((id) => el("option", { value: id }))));
  }

  /** Entities to offer: the picked device's own, unless "show all" is on or there is none. */
  _idsFor(f) {
    if (f.showAll) return [];
    if (f.hadev) { const d = this._facts().devices[f.hadev]; return d ? d.entities : []; }
    const c = this._cand(f);
    return c ? c.entityIds : [];
  }

  _stepEntities() {
    const f = this._f;
    if (f.kind === "plant") return this._entitiesPlant(f);
    if (f.kind === "device") return this._entitiesDevice(f);
    const part = this._part(f.kind);
    const cand = this._cand(f);
    const kids = [el("div", { class: "muted" }, "Each input is filled from your chosen device's own entities where it can be. Check the live value beside each one. Inputs with no match are left empty, never guessed.")];
    const showAll = el("input", { type: "checkbox", onchange: (ev) => { f.showAll = ev.target.checked; this._renderShade(); } });
    showAll.checked = !!f.showAll;
    kids.push(el("div", { class: "ctl" }, el("label", {}, showAll, " Show all entities (for something on another device, like a separate CT clamp)"),
      el("button", { onclick: () => { this._suggest(true); this._renderShade(); } }, "Use suggestions again")));
    const eff = this._eff(f);
    const pair = BATTERY_PAIR.every((k) => (eff.inputs[k] || {}).entity);
    const roles = wizardRoles(part, this._roles);
    const main = [], later = [];
    roles.forEach((r) => (roleNeed(r, eff, pair).level === "req" ? main : later).push(r));
    if (f.kind === "inverter") WIZARD_PLANT.forEach(([which, label, desc]) => main.push({ key: `plant_${which}`, plant: which, label, description: desc, kind: "plant", domains: ["sensor"], required: "yes" }));
    if (!roles.length && f.kind !== "inverter") kids.push(el("div", { class: "muted" }, "Nothing to map for this one: PowerEngine reads it through its own integration."));
    main.forEach((r) => kids.push(this._roleRow(r, f, cand, eff)));
    if (later.length) {
      const d = el("details", {}, el("summary", {}, `Optional and later (${later.length}): useful extras, and the controls PowerEngine needs to go live`));
      d.open = !!f.openLater;
      d.addEventListener("toggle", () => { f.openLater = d.open; });
      later.forEach((r) => d.append(this._roleRow(r, f, cand, eff)));
      kids.push(d);
    }
    if (f.kind === "inverter") {
      kids.push(this._firmwareBox(f));
      kids.push(this._balanceBox(f));
    }
    return el("div", { style: "display: flex; flex-direction: column; gap: 6px" }, kids);
  }

  _firmwareBox(f) {
    const id = (f.pick || {}).option;
    const list = siteFirmwareOptions(this._info.options, id);
    if (!list.length) return el("span", {});
    const cur = f.firmware === undefined ? (this._draftWith(this._work).site.inverter_firmware || null) : f.firmware;
    f.firmware = cur;
    const sel = el("select", { "aria-label": "Firmware", onchange: (ev) => { f.firmware = ev.target.value || null; } },
      list.map((x) => el("option", { value: x }, x)), el("option", { value: "" }, SITE_UNKNOWN_FW));
    sel.value = cur || "";
    return el("div", { class: "ctl" }, el("span", {}, "Firmware"), sel, el("span", { class: "muted" }, siteDetectedLine(this._info.detected, cur)));
  }

  /** One input: an entity picker (or a number for a static one), its live value, and for a signed power its sign check. */
  _roleRow(role, f, cand, eff) {
    const getSpec = () => (role.plant ? (f.plant || {})[role.plant] : f.inputs[role.key]);
    const setSpec = (v) => {
      if (role.plant) { f.plant = f.plant || { power: {}, energy_today: {} }; f.plant[role.plant] = v ? { entity: v.entity } : {}; }
      else if (v) f.inputs[role.key] = v; else delete f.inputs[role.key];
      this._tickFlow();
    };
    const row = el("div", { class: "row" });
    const pair = BATTERY_PAIR.every((k) => (eff.inputs[k] || {}).entity);
    const need = role.plant ? { level: "req", badge: "Required" } : roleNeed(role, eff, pair);
    row.append(el("div", { class: "head" }, el("span", { class: "label" }, role.label), el("span", { class: `badge ${need.level === "req" ? "req" : ""}` }, need.badge)));
    row.append(el("div", { class: "desc" }, role.description));
    const ctl = el("div", { class: "ctl" });
    const cur = getSpec() || {};
    if (role.kind === "static") {
      ctl.append(el("input", { type: "number", step: "any", value: cur.value !== undefined ? cur.value : "", onchange: (ev) => setSpec(ev.target.value === "" ? null : { value: ev.target.value }) }),
        el("span", { class: "muted" }, role.static_unit || ""));
    } else {
      const ids = this._idsFor(f).filter((id) => (role.domains || ["sensor"]).includes(id.split(".")[0]));
      ctl.append(this._picker(cur.entity, role.domains || ["sensor"], ids, (v) => { setSpec(v ? Object.assign({}, role.plant ? {} : { invert: cur.invert }, { entity: v }) : null); f.auto[role.key] = ""; }, role.label));
      if (role.signed && !role.plant) {
        const cb = el("input", { type: "checkbox", onchange: (ev) => { const s = f.inputs[role.key]; if (!s) return; if (ev.target.checked) s.invert = true; else delete s.invert; this._tickFlow(); } });
        cb.checked = !!cur.invert;
        ctl.append(el("label", {}, cb, " Invert"));
      }
    }
    row.append(ctl);
    const live = el("div", { class: "live" }), problem = el("div", { class: "problem" });
    row.append(live, problem);
    if (role.signed && !role.plant && role.sign_note) row.append(this._signCheck(role, f));
    this._flowLive.push(() => {
      const s = getSpec() || {};
      const st = s.entity ? this._hass.states[s.entity] : null;
      const rr = role.plant ? { text: st ? `${st.state} ${((st.attributes || {}).unit_of_measurement) || ""}`.trim() : "", readsAs: "" } : readout(role, s, st, undefined, inUseFor(this._hass, role.key));
      live.textContent = rr.text ? `${nowText(rr)}${rr.readsAs ? ` (${rr.readsAs})` : ""}` : "";
      const spec = role.plant ? { entity: s.entity } : s;
      const rl = role.plant ? { key: role.key, kind: role.plant === "power" ? "power" : "energy", domains: ["sensor"], required: "yes" } : role;
      const p = (s.entity || s.value !== undefined) ? instantProblem(rl, spec, st) : "";
      problem.textContent = p;
      row.classList.toggle("bad", !!p);
    });
    return row;
  }

  /** "Right now my battery is…": the user says what the signed input is doing and the card says if the sign matches. */
  _signCheck(role, f) {
    const words = parseSignNote(role.sign_note);
    const wrap = el("div", { class: "ctl" });
    const result = el("span", {});
    const sel = el("select", { "aria-label": `What ${role.label} is doing now`, onchange: (ev) => { f.says[role.key] = ev.target.value; this._tickFlow(); } },
      el("option", { value: "" }, "Check the sign…"), el("option", { value: "pos" }, `Right now it is ${words.pos}`), el("option", { value: "neg" }, `Right now it is ${words.neg}`), el("option", { value: "idle" }, "Neither / not sure"));
    sel.value = f.says[role.key] || "";
    wrap.append(sel, result);
    this._flowLive.push(() => {
      const s = f.inputs[role.key] || {};
      const w = wizardWatts(this._hass.states[s.entity]);
      const v = wizardSignCheck(f.says[role.key], w, !!s.invert);
      result.className = "muted";
      result.textContent = !f.says[role.key] ? "" : v === "ok" ? "✓ That matches what PowerEngine expects."
        : v === "flip" ? "That reads the wrong way round: tick Invert." : v === "unknown" ? "Too close to zero to tell: try again when it is charging or discharging hard." : "";
    });
    return wrap;
  }

  _balanceBox(f) {
    const box = el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, "Does it add up?")),
      el("div", { class: "desc" }, "House load should be about grid + solar + battery output."));
    const text = el("div", {});
    box.append(text);
    this._flowLive.push(() => {
      const v = (k) => { const s = f.inputs[k]; if (!s || !s.entity) return null; const w = wizardWatts(this._hass.states[s.entity]); return w === null ? null : (s.invert ? -w : w); };
      const pe = f.plant && f.plant.power && f.plant.power.entity ? wizardWatts(this._hass.states[f.plant.power.entity]) : null;
      const r = wizardBalance({ battery: v("battery_power"), solar: pe, grid: v("grid_power"), house: v("house_load_power") });
      text.className = r ? `banner ${r.ok ? "ok" : "warn"}` : "muted";
      text.textContent = r ? (r.ok ? `✓ Close enough (house ${Math.round(v("house_load_power"))} W against ${r.expected} W from the others).`
        : `Off by ${Math.abs(r.diff)} W (house ${Math.round(v("house_load_power"))} W against ${r.expected} W). Check the signs and units above. A car charging, or a moment of change, can also cause a gap.`)
        : "Needs battery power, solar power, grid power and house load all mapped and reading.";
    });
    return box;
  }

  _entitiesPlant(f) {
    const p = f.plant;
    const kids = [];
    const ids = this._idsFor(f);
    kids.push(el("div", { class: "ctl" }, el("input", { type: "text", value: p.name || "", placeholder: "Name", "aria-label": "Name", onchange: (ev) => { p.name = ev.target.value; } }),
      (() => {
        const fc = el("select", { "aria-label": "Forecast", onchange: (ev) => { p.forecast = ev.target.value; } },
          el("option", { value: "none" }, "Forecast: none (actuals only)"), el("option", { value: "service" }, "Forecast: from the forecast service"), el("option", { value: "scaled" }, "Forecast: scaled from the main plant"));
        fc.value = p.forecast || "none";
        return fc;
      })()));
    const showAll = el("input", { type: "checkbox", onchange: (ev) => { f.showAll = ev.target.checked; this._renderShade(); } });
    showAll.checked = !!f.showAll || !ids.length;
    if (ids.length || f.showAll) kids.push(el("div", { class: "ctl" }, el("label", {}, showAll, " Show all entities")));
    [["power", "Solar power (W)", "Live solar power"], ["energy_today", "Solar energy today (kWh)", "Solar energy today"]].forEach(([k, label, desc]) => {
      const row = el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, desc), el("span", { class: "badge req" }, "Required")));
      row.append(el("div", { class: "ctl" }, this._picker((p[k] || {}).entity, ["sensor"], ids, (v) => { p[k] = v ? { entity: v } : {}; this._tickFlow(); }, label)));
      const live = el("div", { class: "live" });
      row.append(live);
      this._flowLive.push(() => { const s = (p[k] || {}).entity ? this._hass.states[p[k].entity] : null; live.textContent = s ? `Now: ${s.state} ${((s.attributes || {}).unit_of_measurement) || ""}`.trim() : ""; });
      kids.push(row);
    });
    kids.push(el("div", { class: "muted" }, SYSTEM_PLANT_NOTE));
    return el("div", { style: "display: flex; flex-direction: column; gap: 6px" }, kids);
  }

  _entitiesDevice(f) {
    const d = f.device;
    const kids = [];
    const ids = this._idsFor(f);
    const adapters = siteRows(this._info.options, "inverter");
    kids.push(el("div", { class: "ctl" }, el("input", { type: "text", value: d.name || "", placeholder: "Name", "aria-label": "Name", onchange: (ev) => { d.name = ev.target.value; } }),
      el("input", { type: "text", value: d.firmware || "", placeholder: "Firmware (optional)", "aria-label": "Firmware", onchange: (ev) => { d.firmware = ev.target.value.trim(); } })));
    if (!adapters.find((r) => r.id === d.adapter)) kids.push(el("div", { class: "banner warn" }, "Choose the kind of device in the previous step."));
    if (f.hadev || f.showAll) {
      const showAll = el("input", { type: "checkbox", onchange: (ev) => { f.showAll = ev.target.checked; this._renderShade(); } });
      showAll.checked = !!f.showAll;
      kids.push(el("div", { class: "ctl" }, el("label", {}, showAll, " Show all entities")));
    }
    DEVICE_INPUTS.forEach(([key, label, invertible]) => {
      d.inputs[key] = d.inputs[key] || {};
      const spec = d.inputs[key];
      const row = el("div", { class: "row" }, el("div", { class: "head" }, el("span", { class: "label" }, label)));
      const ctl = el("div", { class: "ctl" }, this._picker(spec.entity, ["sensor"], ids, (v) => { spec.entity = v; if (!v) delete spec.invert; this._tickFlow(); }, label));
      if (invertible) {
        const cb = el("input", { type: "checkbox", onchange: (ev) => { spec.invert = ev.target.checked; } });
        cb.checked = !!spec.invert;
        ctl.append(el("label", {}, cb, " Invert"));
      }
      row.append(ctl);
      const live = el("div", { class: "live" });
      row.append(live);
      this._flowLive.push(() => { const s = spec.entity ? this._hass.states[spec.entity] : null; live.textContent = s ? `Now: ${s.state} ${((s.attributes || {}).unit_of_measurement) || ""}`.trim() : ""; });
      kids.push(row);
    });
    kids.push(el("div", { class: "muted" }, "Read only: PowerEngine measures it and counts its solar, but only the inverter in Your system is controlled."));
    return el("div", { style: "display: flex; flex-direction: column; gap: 6px" }, kids);
  }

  _stepReview() {
    const f = this._f;
    const kids = [];
    const kind = this._kindInfo(f.kind);
    const lines = [];
    if (f.kind === "plant") {
      kids.push(el("div", {}, el("strong", {}, f.plant.name || "New solar plant")));
      lines.push("It is read only: its solar is counted in the totals and PowerEngine never controls it.");
    } else if (f.kind === "device") {
      kids.push(el("div", {}, el("strong", {}, f.device.name || "New device")));
      lines.push("It starts read only: its readings are shown and counted. PowerEngine does not control it.");
    } else {
      const part = this._part(f.kind);
      const row = this._optionRowOf(f.kind, (f.pick || {}).option);
      const n = Object.values(f.inputs).filter((s) => s && (s.entity || s.value !== undefined)).length;
      kids.push(el("div", {}, el("strong", {}, `${part.title}: ${row ? row.name : (f.pick || {}).option || ""}`), el("div", { class: "muted" }, `${n} input${n === 1 ? "" : "s"} mapped.`)));
      if (kind.required) lines.push(f.kind === "inverter" && f.mode !== "add" ? SITE_WARNING : "This is a required part.");
      if (f.kind === "inverter" && f.mode === "add") lines.push("PowerEngine starts in Passive: it watches and plans, and writes nothing to your inverter until you set it to Active.");
      if (f.kind === "ev_charger") lines.push("Smart-charge slot requests and planning around the car's charging turn on.");
      if (row && row.status !== "verified") lines.push("This hardware is not tested by the project, so Active is refused for it.");
    }
    if (lines.length) kids.push(el("div", { class: "impact" }, lines.map((l) => el("div", {}, T(l)))));
    kids.push(el("div", { class: "muted" }, "This goes into your draft. Nothing is live until you choose Apply to System."));
    return el("div", { style: "display: flex; flex-direction: column; gap: 10px" }, kids);
  }

  /** The flow is done: its change goes into the working list, and the panel returns to it. */
  _stage() {
    const f = this._f;
    const why = this._blocked(3);
    if (why) { f.notice = why; f.step = 3; this._renderShade(); return; }
    if (f.mode === "edit") {                               // nothing changed: leave the list as it was
      const same = JSON.stringify(buildConfig(this._eff(f))) === JSON.stringify(buildConfig(this._draftWith(this._work)));
      if (same) { this._toList(); return; }
    }
    this._work = opsSet(this._work, this._flowOp(f));
    this._toList();
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-system-card")) {
  customElements.define("powerengine-system-card", PowerEngineSystemCard);
  // the old name, for a dashboard written before this card existed (the app rewrites the dashboard at its next start)
  customElements.define("powerengine-wizard-card", class extends PowerEngineSystemCard {});
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "powerengine-system-card",
    name: "PowerEngine your system",
    description: "Lists your equipment and lets you add, change, replace and remove it, with a draft you can apply to the system when ready.",
  });
}

// --- Plan history day picker -------------------------------------------------------------------------------------
// Picks the day the Plan history tab shows: a date box with previous / next arrows either side. It fires the event
// pe_history_day {date: "YYYY-MM-DD"} (admins only: HA's fire_event needs admin). The app answers by showing that day
// on the tab. It hides itself when the app doesn't publish `earliest` / `latest` on the plan history sensor.
const HISTORY_DAY_EVENT = "pe_history_day";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The fire_event call for a picked day, or null if it isn't a date inside [earliest, latest] (all YYYY-MM-DD). */
function historyDayPayload(value, earliest, latest, eventType) {
  if (typeof value !== "string" || !ISO_DAY.test(value)) return null;
  if (ISO_DAY.test(earliest || "") && value < earliest) return null;
  if (ISO_DAY.test(latest || "") && value > latest) return null;
  return { type: "fire_event", event_type: eventType || HISTORY_DAY_EVENT, event_data: { date: value } };
}

/** The day `delta` days from `day` (YYYY-MM-DD), or null if that is outside [earliest, latest] or `day` isn't a date. */
function shiftHistoryDay(day, delta, earliest, latest) {
  if (typeof day !== "string" || !ISO_DAY.test(day)) return null;
  const d = new Date(`${day}T12:00:00Z`);                 // noon UTC: adding days never lands on a DST edge
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + delta);
  const out = d.toISOString().slice(0, 10);
  return historyDayPayload(out, earliest, latest) ? out : null;
}

class PowerEngineHistoryDateCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    this._config = { entity: "sensor.pe_plan_history", ...(config || {}) };
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._built = false;
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  getCardSize() { return 1; }

  getGridOptions() { return { columns: "full", rows: 1, min_rows: 1 }; }

  _admin() { return !!(this._hass && this._hass.user && this._hass.user.is_admin); }

  _attrs() {
    const st = this._hass && this._config && this._hass.states[this._config.entity];
    return (st && st.attributes) || {};
  }

  /** The day shown: one just asked for (until the app confirms it) so quick clicks add up, else the app's. */
  _day() {
    const a = this._attrs();
    if (this._pending && Date.now() - this._pending.at < 8000 && a.date !== this._pending.day) return this._pending.day;
    this._pending = null;
    return a.date;
  }

  async _pick(value) {
    const a = this._attrs();
    const payload = historyDayPayload(value, a.earliest, a.latest);
    const note = this.shadowRoot.querySelector(".note");
    if (!payload) { note.textContent = "That day isn't available."; return; }
    this._pending = { day: value, at: Date.now() };
    this._render();
    try {
      await this._hass.callWS(payload);
      note.textContent = "";
    } catch (err) {
      this._pending = null;
      note.textContent = `Couldn't change the day (${err && err.message ? err.message : err}).`;
      this._render();
    }
  }

  _step(delta) {
    const a = this._attrs();
    const next = shiftHistoryDay(this._day(), delta, a.earliest, a.latest);
    if (next) this._pick(next);
  }

  _render() {
    if (!this.shadowRoot || !this._config) return;
    const a = this._attrs();
    const usable = !!(a.earliest && a.latest);
    if (!this._built) {
      this.shadowRoot.innerHTML = `
        <style>
          :host { display: block; }
          .row { display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap;
                 color: var(--primary-text-color); }
          input, button { font: inherit; color: var(--primary-text-color); background: var(--card-background-color);
                          border: 1px solid var(--divider-color); border-radius: 6px; }
          input { padding: 6px 8px; }
          button { min-width: 44px; min-height: 44px; padding: 6px 10px; font-size: 1.2em; line-height: 1; cursor: pointer; }
          input { min-height: 44px; }
          button:disabled, input:disabled { opacity: .45; cursor: default; }
          .note { color: var(--secondary-text-color); font-size: .9em; }
        </style>
        <div class="row">
          <button class="prev" type="button" aria-label="Previous day">&#8249;</button>
          <input type="date" aria-label="Day">
          <button class="next" type="button" aria-label="Next day">&#8250;</button>
          <span class="note"></span>
        </div>`;
      const root = this.shadowRoot;
      root.querySelector("input").addEventListener("change", (ev) => this._pick(ev.target.value));
      root.querySelector(".prev").addEventListener("click", () => this._step(-1));
      root.querySelector(".next").addEventListener("click", () => this._step(1));
      this._built = true;
    }
    this.style.display = usable ? "block" : "none";
    const root = this.shadowRoot;
    const input = root.querySelector("input");
    const day = this._day();
    input.min = a.earliest || "";
    input.max = a.latest || "";
    if (day && root.activeElement !== input) input.value = day;
    const admin = this._admin();
    const why = admin ? "" : "Only an admin user can change the day here";
    input.disabled = !admin;
    input.title = why || "Show this day's plan and what happened";
    root.querySelector(".prev").disabled = !admin || !shiftHistoryDay(day, -1, a.earliest, a.latest);
    root.querySelector(".next").disabled = !admin || !shiftHistoryDay(day, 1, a.earliest, a.latest);
    root.querySelector(".prev").title = why || "Previous day";
    root.querySelector(".next").title = why || "Next day";
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-history-date-card")) {
  customElements.define("powerengine-history-date-card", PowerEngineHistoryDateCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: "powerengine-history-date-card", name: "PowerEngine history day",
    description: "Pick a day for the Plan history tab, with previous and next arrows." });
}

// --- Engine v2: Monitoring panel, plan (timeline and value map), health, and the config helpers ----------------------
// Engine v2 acts on conditions (a level reached, a price change) instead of a half-hour plan. The app publishes its state
// as sensor.pe_state_engine ("v1" or "v2") and sensor.pe_v2_* / sensor.pe_diag_v2* (docs/plans/engine-v2-build.md,
// "Published sensors"). Every piece here copes with a missing sensor by saying so in one plain line. Pure helpers first
// (exported for tests/engine_v2.test.cjs), then the cards, which draw SVG themselves.
const ENGINE_SENSOR = "sensor.pe_state_engine";
const V2_MODE = "sensor.pe_v2_mode";
const V2_VALUE = "sensor.pe_v2_value";
const V2_TIMELINE = "sensor.pe_v2_timeline";
const V2_CURVE = "sensor.pe_v2_value_curve";
const V2_RECENT = "sensor.pe_v2_recent";            // the last 18 hours as run (newer apps); the plan chart's scrollback
const V2_TRIGGERS = "sensor.pe_v2_triggers";
const V2_DIAG = "sensor.pe_diag_v2";
const V2_SETTINGS = "sensor.pe_diag_v2_settings";
const V2_PROFILES = "sensor.pe_diag_v2_profiles";      // the settings profiles (0.9.137+); the catalogue above is near HA's size limit
const V2_NOT_RUNNING = "Engine v2 is not running (engine v1 is).";
const V2_NO_DATA = "Engine v2 has not published anything yet.";
const V2_PREVIEW_LINE = "Preview: engine v1 is in control. Nothing is sent.";

const V2_MODES = {
  self_use: { name: "Self-use", colour: "--m-self", glyph: "⌂" },
  hold: { name: "Hold", colour: "--m-hold", glyph: "⏸" },
  charge: { name: "Charge", colour: "--m-charge", glyph: "⚡" },
  export: { name: "Export", colour: "--m-export", glyph: "⇧" },
  event: { name: "Grid event", colour: "--m-event", glyph: "★" },
  free: { name: "Free power", colour: "--m-free", glyph: "☀" },
  none: { name: "No mode yet", colour: "--m-hold", glyph: "–" },
};
function v2Mode(key) { return V2_MODES[key] || V2_MODES.none; }

function v2Attrs(states, id) {
  const s = (states || {})[id];
  if (!s || s.state === "unavailable" || s.state === "unknown") return null;
  return s.attributes && typeof s.attributes === "object" ? s.attributes : {};
}
function v2Clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }
function v2Ms(iso) { const t = Date.parse(iso); return Number.isNaN(t) ? null : t; }
function v2Hm(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function v2P(n, digits) { const v = toNumber(n); return v === null ? "" : `${(Math.round(v * Math.pow(10, digits === undefined ? 2 : digits)) / Math.pow(10, digits === undefined ? 2 : digits))}p`; }
function v2Pct(n) { const v = toNumber(n); return v === null ? "" : `${Math.round(v * 10) / 10}%`; }
function lowerFirst(s) { const t = String(s || ""); return t.charAt(0).toLowerCase() + t.slice(1); }

/** Which engine runs: "v1", "v2", or null when the app doesn't say. */
function v2Engine(states) {
  const s = (states || {})[ENGINE_SENSOR];
  return s && (s.state === "v1" || s.state === "v2") ? s.state : null;
}
/** Is engine v2 only previewing (engine v1 is in control and the app publishes v2's working anyway)? The app says so on
 *  sensor.pe_state_engine (v2_preview) and on sensor.pe_v2_mode (preview); the engine sensor wins when it exists, so a
 *  preview that was switched off does not linger. */
function v2Preview(states) {
  const e = (states || {})[ENGINE_SENSOR];
  const m = v2Attrs(states, V2_MODE);
  if (e && (e.state === "v1" || e.state === "v2")) {
    return e.state === "v1" && !!(e.attributes && e.attributes.v2_preview === true) && !!m;
  }
  return !!(m && m.preview === true);
}
/** The mode's name as a "would" while only previewing: "Charging from the grid" becomes "Would be charging from the grid". */
function previewLabel(label, preview) { return preview ? `Would be ${lowerFirst(label)}` : label; }
function previewBanner(preview) { return preview ? `<p class="preview-line" role="note">${escHtml(V2_PREVIEW_LINE)}</p>` : ""; }
/** Does the app publish the v2 settings catalogue (so the v2 keys may be sent and shown)? */
/** The settings catalogue with the profiles sensor's attributes as `profiles` (and `profile`, the one in use), when the app has them. */
function v2WithProfiles(states) {
  const cat = states[V2_SETTINGS].attributes, p = v2Attrs(states, V2_PROFILES);
  return p && Array.isArray(p.builtin) ? Object.assign({}, cat, { profile: p.profile, profiles: p }) : cat;
}
function v2Supported(states) {
  const a = v2Attrs(states, V2_SETTINGS);
  return !!(a && Array.isArray(a.settings) && a.settings.length);
}
/** What a v2 card says instead of its content: null when it can show content. */
function v2Gate(states, needIds) {
  if (v2Engine(states) === "v1" && !v2Preview(states)) return V2_NOT_RUNNING;
  const missing = (needIds || []).every((id) => !v2Attrs(states, id) && !((states || {})[id]));
  return missing ? V2_NO_DATA : null;
}

/** Positions for the value bar: the marker (value of a stored kWh at the level now) and the two real-price lines on one
 *  0 to `max` scale. Pure; the card turns the numbers into SVG. */
function valueBarGeometry(v, opts) {
  const o = opts || {};
  const width = o.width || 384, x0 = o.x0 === undefined ? 8 : o.x0;
  const max = toNumber((v || {}).scale_max_p) > 0 ? toNumber(v.scale_max_p) : (o.max || 40);
  const x = (p) => x0 + (v2Clamp(p, 0, max) / max) * width;
  const val = toNumber((v || {}).value_p), buy = toNumber((v || {}).buy_line_p), sell = toNumber((v || {}).sell_line_p);
  const anchor = (px) => (px > x0 + width * 0.7 ? "end" : "start");
  const step = max <= 60 ? 10 : max <= 150 ? 25 : 50;
  const ticks = [];
  for (let p = 0; p <= max + 1e-9; p += step) ticks.push({ p, x: x(p) });
  return {
    max, x0, x1: x0 + width, ticks,
    marker: val === null ? null : { x: x(val), p: val, off: val > max },
    buy: buy === null ? null : { x: x(buy), p: buy, anchor: anchor(x(buy)) },
    sell: sell === null ? null : { x: x(sell), p: sell, anchor: anchor(x(sell)) },
    sellFill: sell === null ? null : { x: x0, w: x(sell) - x0 },
    buyFill: buy === null ? null : { x: x(buy), w: x0 + width - x(buy) },
    markerAnchor: val === null ? "middle" : (x(val) < x0 + 50 ? "start" : x(val) > x0 + width - 50 ? "end" : "middle"),
  };
}

/** "until the battery reaches 88% · expected about 02:40 · since 23:30" */
function modeSubtitle(m) {
  const exits = Array.isArray(m.exits) ? m.exits : [];
  const first = exits.find((e) => e && e.first) || exits[0];
  const parts = [];
  if (first && first.text) {
    let t = `until ${lowerFirst(first.text.replace(/^The /, "the "))}`;
    if (first.expected_at && v2Hm(first.expected_at)) t += ` · expected about ${v2Hm(first.expected_at)}`;
    parts.push(t);
  }
  if (m.since && v2Hm(m.since)) parts.push(`since ${v2Hm(m.since)}`);
  return parts.join(" · ");
}

/** The rows of "This ends when": text, the time it is expected (or "any time"), the swatch colour variable. */
function exitRows(exits, modeKey) {
  return (Array.isArray(exits) ? exits : []).filter((e) => e && e.text).map((e) => {
    const t = e.expected_at ? v2Hm(e.expected_at) : "";
    const when = !t ? "any time" : e.kind === "level" ? `about ${t}` : t;
    const colour = e.kind === "level" ? v2Mode(modeKey).colour : e.kind === "price" || e.kind === "time" ? "--v2-price"
      : e.kind === "deadline" ? "--divider-color" : "--m-hold";
    return { text: e.text, when, first: !!e.first, colour };
  });
}

/** Everything the Monitoring panel shows, from the states. kind: "v1" | "none" | "ok". */
function engineCardView(states) {
  const gate = v2Gate(states, [V2_MODE, V2_VALUE]);
  if (gate) return { kind: v2Engine(states) === "v1" ? "v1" : "none", text: gate };
  const m = v2Attrs(states, V2_MODE);
  if (!m) return { kind: "none", text: V2_NO_DATA };
  const key = (states[V2_MODE] || {}).state;
  const mode = v2Mode(key);
  const val = v2Attrs(states, V2_VALUE);
  const power = toNumber(m.power_w);
  const figs = [
    { k: "Battery (reading)", v: toNumber(m.level_reported) === null ? "–" : v2Pct(m.level_reported) },
    { k: "Battery (filtered)", v: toNumber(m.level_filtered) === null ? "–" : v2Pct(m.level_filtered) },
    { k: key === "charge" || key === "free" ? "Charging at" : key === "export" || key === "event" ? "Exporting at" : "Power",
      v: power === null || power === 0 ? "–" : `${Math.round(Math.abs(power) / 100) / 10} kW` },
    { k: "Values worked out", v: m.values_at && v2Hm(m.values_at) ? v2Hm(m.values_at) : "–" },
  ];
  const preview = v2Preview(states);
  const notes = [];
  if (m.sending === false && !preview) notes.push(m.not_sending_reason ? `Not sending to the inverter: ${m.not_sending_reason}` : "Not sending to the inverter.");
  if (m.deadline && v2Hm(m.deadline)) notes.push(`Deadline to look again: ${v2Hm(m.deadline)}`);
  if (m.values_because) notes.push(`Values last worked out because: ${lowerFirst(m.values_because)}`);
  const sv = (states[V2_VALUE] || {}).state;
  const bar = val ? valueBarGeometry(Object.assign({}, val, { value_p: toNumber(val.value_p) !== null ? val.value_p : sv })) : null;
  const barText = bar && bar.marker ? valueBarSummary(bar) : "";
  return {
    kind: "ok", key, mode, preview, label: previewLabel(m.label || mode.name, preview), subtitle: modeSubtitle(m), why: m.why || "", figs, notes, bar, barText,
    exits: exitRows(m.exits, key), val: val || {},
    offScale: !!(bar && bar.marker && bar.marker.off),
  };
}
function valueBarSummary(g) {
  const bits = [`A stored kWh is worth ${v2P(g.marker.p, 1)}`];
  if (g.buy) bits.push(g.marker.p > g.buy.p ? `above the ${v2P(g.buy.p, 1)} buy line, so charging pays` : `below the ${v2P(g.buy.p, 1)} buy line, so charging does not pay`);
  if (g.sell) bits.push(g.marker.p < g.sell.p ? `below the ${v2P(g.sell.p, 1)} sell line, so selling pays` : `above the ${v2P(g.sell.p, 1)} sell line, so selling does not pay`);
  return bits.join("; ");
}

// ---- plan: timeline layout ----------------------------------------------------------------------------------------
const HOUR_MS = 3600000;
const HISTORY_HOURS = 18;          // how far back the plan chart scrolls
const VIEW_PAST_HOURS = 1;         // how much of that is in view before the person scrolls (now sits near the left edge)
const FORECAST_HOURS = 48 - HISTORY_HOURS;   // how far ahead the plan chart reaches (its layout is 48 hours, HISTORY_HOURS of them already run); the history chart reaches as far
const TIMELINE_MIN_W = 560;          // the least width, in pixels, the hours in view are spread over

/** The half-hours of sensor.pe_v2_recent that fall in the `hours` before `nowMs`, oldest first, as
 *  {a, b (ms), mode, level (at b), importP, exportP, sent, preview}. Empty when the app publishes none (an older app). */
function recentRows(recent, nowMs, hours) {
  const r = recent && typeof recent === "object" ? recent : null;
  if (!r || !Array.isArray(r.series)) return [];
  const stepMs = (toNumber(r.step_min) > 0 ? toNumber(r.step_min) : 30) * 60000;
  const from = nowMs - (hours || HISTORY_HOURS) * HOUR_MS;
  return r.series.filter((x) => x && v2Ms(x.t) !== null)
    .map((x) => ({ a: v2Ms(x.t), b: v2Ms(x.t) + stepMs, mode: x.mode || "none", level: toNumber(x.level), importP: toNumber(x.import_p),
      exportP: toNumber(x.export_p), valueP: toNumber(x.value_p), buyP: toNumber(x.buy_p), sellP: toNumber(x.sell_p), sent: x.sent !== false, preview: x.preview === true, slot: x.slot === true, free: x.free === true }))
    .filter((x) => x.b > from && x.a < nowMs).sort((p, q) => p.a - q.a);
}

/** The `runs` an app publishes (sensor.pe_v2_history, sensor.pe_v2_recent): the day as it ran, one row [at, mode, level at the start, 1 if only
 *  previewed] per mode change. As {a, b (ms), mode, level (at a), preview}, each ending where the next begins and the last at `untilMs`
 *  (null: leave the last one out, its end is not known). Empty when the app publishes none (an older app): the half-hours are then all there is. */
function runRows(runs, untilMs) {
  const rows = (Array.isArray(runs) ? runs : []).filter((r) => Array.isArray(r) && v2Ms(r[0]) !== null)
    .map((r) => ({ a: v2Ms(r[0]), mode: r[1] || "none", level: toNumber(r[2]), preview: r[3] === 1 })).sort((p, q) => p.a - q.a);
  rows.forEach((r, i) => { r.b = i + 1 < rows.length ? rows[i + 1].a : untilMs; });
  return rows.filter((r) => r.b !== null && r.b !== undefined && r.b > r.a);
}

/** Did the person move the chart? Read from the scroll box just before it is replaced. `box`: {placed, laidOut, scrollLeft}; `geom`: {t0, pph,
 *  defPx} of that box. Only a box whose opening position actually took (it was laid out when placed) says anything: a card built before it is
 *  on screen has no width, the browser ignores the position it is given, and that 0 must not be read back as the person scrolling to the start.
 *  Returns null (no information: keep what we had), {user: false} (still at the opening position, so keep following now) or {user: true, leftMs}. */
function scrollIntent(box, geom) {
  if (!box || !geom || !box.placed || !box.laidOut) return null;
  if (Math.abs(box.scrollLeft - geom.defPx) > 8) return { user: true, leftMs: geom.t0 + (box.scrollLeft / geom.pph) * HOUR_MS };
  return { user: false, leftMs: null };
}

/** Where everything goes on the time axis, in hours from the left edge (t0). Pure: no widths, no clock labels.
 *  `now`: opts.now (the card passes the browser's clock, so the line moves between the app's publishes), else the plan's own
 *  stamp, else the clock. `recent` (sensor.pe_v2_recent's attributes): the hours already run, drawn left of now instead of the plan's
 *  own past; the layout then reaches back HISTORY_HOURS and `viewH` is where the view opens (VIEW_PAST_HOURS before now). */
function timelineLayout(tl, opts) {
  const o = opts || {};
  const a = tl || {};
  const now = toNumber(o.now) !== null ? toNumber(o.now) : v2Ms(a.now) !== null ? v2Ms(a.now) : Date.now();
  const hist = o.recent ? recentRows(o.recent, now, o.historyHours) : [];
  const histStop = hist.length ? hist[hist.length - 1].b : null;
  const valid = (x) => x && v2Ms(x.start) !== null && v2Ms(x.end) !== null && v2Ms(x.end) > v2Ms(x.start);
  const items = (Array.isArray(a.items) ? a.items : []).filter(valid);
  const prices = (Array.isArray(a.prices) ? a.prices : []).filter(valid);
  const path = a.path && Array.isArray(a.path.mid) && v2Ms(a.path.start) !== null ? a.path : null;
  const stepMs = path ? (toNumber(path.step_min) > 0 ? toNumber(path.step_min) : 15) * 60000 : 0;
  const pathEnd = path ? v2Ms(path.start) + (path.mid.length - 1) * stepMs : null;
  const starts = items.map((x) => v2Ms(x.start)).concat(prices.map((x) => v2Ms(x.start)), path ? [v2Ms(path.start)] : [], hist.map((r) => r.a), [now]);
  const ends = items.map((x) => v2Ms(x.end)).concat(prices.map((x) => v2Ms(x.end)), pathEnd !== null ? [pathEnd] : [], [now + HOUR_MS]);
  const t0 = Math.max(Math.min(...starts), now - (hist.length ? (o.historyHours || HISTORY_HOURS) : (o.pastHours || 6)) * HOUR_MS);
  const t1 = Math.min(Math.max(...ends), t0 + (o.maxHours || 48) * HOUR_MS);
  const spanH = (t1 - t0) / HOUR_MS;
  const h = (t) => (t - t0) / HOUR_MS;
  // with the hours already run, the plan's own past (before the last recorded half-hour) gives way to them
  const lo = histStop === null ? 0 : Math.max(0, h(histStop));
  const clip = (x) => ({ a: Math.max(lo, h(v2Ms(x.start))), b: Math.min(spanH, h(v2Ms(x.end))) });
  const planBands = items.map((x) => {
    const c = clip(x);
    const s = v2Ms(x.start), e = v2Ms(x.end);
    const cut = c.a > h(s) + 1e-9;                          // its start was clipped: the level at that start is not the band's own
    return Object.assign(c, { mode: x.mode, until: x.until || "", reason: x.reason || "", levelStart: cut ? null : toNumber(x.level_start), levelEnd: toNumber(x.level_end),
      state: e <= now ? "past" : s < now ? "now" : "future", startMs: s, endMs: e });
  }).filter((b) => b.b > b.a);
  const histBands = [];
  // the hours already run as they ran (`runs`: each change where it happened), up to the last whole half-hour; the half-hours are the fallback
  const runs = histStop !== null && o.recent ? runRows(o.recent.runs, histStop).filter((r) => r.b > hist[0].a) : [];
  if (runs.length) {
    runs.forEach((r, i) => {
      const a = h(r.a), b = Math.min(h(r.b), h(histStop));
      if (b <= a) return;
      const next = runs[i + 1];
      histBands.push({ a: Math.max(0, a), b, mode: r.mode, until: "", reason: "", levelStart: a < 0 ? null : r.level, levelEnd: next ? next.level : hist[hist.length - 1].level,
        state: "past", startMs: r.a, endMs: Math.min(r.b, histStop), ran: true, preview: r.preview });
    });
  } else hist.forEach((r) => {
    const last = histBands[histBands.length - 1];
    const a = h(r.a), b = h(r.b);
    if (last && last.mode === r.mode && last.preview === !r.sent && Math.abs(last.b - a) < 1e-6) { last.b = b; last.endMs = r.b; last.levelEnd = r.level; return; }
    histBands.push({ a: Math.max(0, a), b, mode: r.mode, until: "", reason: "", levelStart: null, levelEnd: r.level, state: "past", startMs: r.a, endMs: r.b,
      ran: true, preview: !r.sent });
  });
  const bands = histBands.concat(planBands);
  const histSteps = hist.filter((r) => r.importP !== null).map((r) => ({ a: Math.max(0, h(r.a)), b: h(r.b), importP: r.importP, exportP: r.exportP,
    slot: r.slot === true, slotProb: null, event: false, free: r.free === true, estimated: false, ran: true }));
  const planSteps = prices.map((x) => {
    const c = clip(x);
    return Object.assign(c, { importP: toNumber(x.import_p), exportP: toNumber(x.export_p), slot: x.slot_prob !== null && x.slot_prob !== undefined,
      slotProb: toNumber(x.slot_prob), standardP: toNumber(x.standard_p), event: !!x.event, free: !!x.free, estimated: !!x.estimated });
  }).filter((p) => p.b > p.a && p.importP !== null);
  const steps = histSteps.concat(planSteps);
  const pts = (arr) => (Array.isArray(arr) ? arr : []).map((v, i) => ({ h: h(v2Ms(path.start) + i * stepMs), level: toNumber(v) }))
    .filter((p) => p.level !== null && p.h >= lo - 1e-9 && p.h <= spanH + 1e-9);
  const histLevel = hist.filter((r) => r.level !== null).map((r) => ({ h: h(r.b), level: r.level }))
    .concat(runs.filter((r) => r.level !== null && h(r.a) >= 0 && r.a < histStop).map((r) => ({ h: h(r.a), level: r.level }))).sort((p, q) => p.h - q.h);
  const pathValue = path && Array.isArray(path.value) ? path.value.map((v, i) => ({ h: h(v2Ms(path.start) + i * stepMs), value: toNumber(v) }))
    .filter((p) => p.value !== null && p.h >= lo - 1e-9 && p.h <= spanH + 1e-9) : [];
  const mid = histLevel.concat(path ? pts(path.mid) : []), low = path ? pts(path.low) : [], high = path ? pts(path.high) : [];
  const sun = sunLayout(a.sun, h, spanH);
  const ticks = [];
  const d = new Date(t0); d.setMinutes(0, 0, 0);
  while (d.getTime() < t0 || d.getHours() % 3 !== 0) d.setTime(d.getTime() + HOUR_MS);
  for (let t = d.getTime(); t <= t1; t += 3 * HOUR_MS) ticks.push({ h: h(t), ms: t });
  const nowH = h(now);
  const viewH = hist.length ? Math.max(0, nowH - (o.viewPastHours || VIEW_PAST_HOURS)) : 0;
  const histLines = hist.filter((r) => r.buyP !== null || r.sellP !== null).map((r) => ({ a: Math.max(0, h(r.a)), b: h(r.b), buy: r.buyP, sell: r.sellP }));
  const replans = (o.recent && Array.isArray(o.recent.replans) ? o.recent.replans : []).map(v2Ms).filter((m) => m !== null && m >= t0 && m <= t1).map(h);
  const histValue = hist.filter((r) => r.valueP !== null).map((r) => ({ h: h(r.b), value: r.valueP }));      // at each half-hour's end, as the history chart has it
  return { t0, t1, now, spanH, nowH, bands, steps, mid, low, high, sun, ticks, hist: hist.length, viewH, histValue, histLines, replans, pathValue,
    floor: toNumber(a.floor_soc), reserve: toNumber(a.reserve_soc), nowLevel: levelAtHour(mid, nowH) };
}
/** The sun and house forecast the plan used (`sun` on the timeline sensor: average kW per step_min from `start`), as points in
 *  hours from the left edge: {mid, low, high, house, max}. Null when the app publishes none (an older app) or the sun and the house are all 0. */
function sunLayout(sun, hourOf, spanH) {
  if (!sun || v2Ms(sun.start) === null || !Array.isArray(sun.mid)) return null;
  const step = (toNumber(sun.step_min) > 0 ? toNumber(sun.step_min) : 30) * 60000;
  const t0 = v2Ms(sun.start);
  // each value is the average over its step: a point at the step's start and another at its end draws it as a level
  const pts = (arr) => {
    const out = [];
    (Array.isArray(arr) ? arr : []).forEach((v, i) => {
      const kw = toNumber(v);
      if (kw === null) return;
      const a = hourOf(t0 + i * step), b = hourOf(t0 + (i + 1) * step);
      if (b <= 0 || a >= spanH) return;
      out.push({ h: Math.max(0, a), kw }, { h: Math.min(spanH, b), kw });
    });
    return out;
  };
  const r = { mid: pts(sun.mid), low: pts(sun.low), high: pts(sun.high), house: pts(sun.house) };
  const top = Math.max(0, ...r.mid.concat(r.high, r.house).map((p) => p.kw));
  // no sun in the window (an evening plan that ends before sunrise) still draws the house, so the strip does not vanish
  if (!r.mid.length || !(Math.max(0, ...r.mid.concat(r.high, r.house).map((p) => p.kw)) > 0)) return null;
  return Object.assign(r, { max: Math.max(1, Math.ceil(top * 2) / 2), peak: Math.max(...r.mid.map((p) => p.kw)) });
}
/** Battery level at `hour` along a list of {h, level} points (linear), or null outside it. */
function levelAtHour(points, hour) {
  if (!points || points.length === 0) return null;
  if (hour < points[0].h - 1e-9 || hour > points[points.length - 1].h + 1e-9) return null;
  for (let i = 1; i < points.length; i++) {
    if (hour <= points[i].h + 1e-9) {
      const p = points[i - 1], q = points[i];
      return q.h === p.h ? q.level : p.level + (q.level - p.level) * ((hour - p.h) / (q.h - p.h));
    }
  }
  return points[points.length - 1].level;
}
const TIMELINE_HINT = "Move over the chart, or tap it, to read the mode, battery level, price and sun at that time.";
/** What the timeline says at `hour` (hours from the left edge), for the hover text: a heading with the clock time and
 *  the lines for the mode band, battery (with its likely range), import price, sun and house under it. Pure; `clock(h)` -> "HH:MM". */
function timelineHover(L, hour, clock, TV, TLN) {
  const lines = [];
  const band = L.bands.find((b) => hour >= b.a && hour < b.b) || L.bands.find((b) => hour >= b.a && hour <= b.b);
  if (band) {
    const when = band.state === "past" ? "happened" : band.state === "now" ? "now" : "expected";
    lines.push(`${v2Mode(band.mode).name} (${when}, ${clock(band.a)} to ${clock(band.b)})`);
    if (band.until) lines.push(`Until: ${band.until}`);
    if (band.reason) lines.push(band.reason);
    if (band.levelStart !== null && band.levelEnd !== null) lines.push(`Battery over the band: ${v2Pct(band.levelStart)} to ${v2Pct(band.levelEnd)}`);
  }
  const lvl = levelAtHour(L.mid, hour);
  if (lvl !== null) {
    const lo = hour >= L.nowH ? levelAtHour(L.low, hour) : null, hi = hour >= L.nowH ? levelAtHour(L.high, hour) : null;
    lines.push(`Battery: ${v2Pct(lvl)}${lo !== null && hi !== null ? ` (likely ${v2Pct(lo)} to ${v2Pct(hi)})` : ""}`);
  }
  const step = L.steps.find((s) => hour >= s.a && hour < s.b);
  if (step) {
    const tag = step.event ? ", grid event" : step.free ? ", free power" : step.slot ? `, smart slot${step.slotProb !== null ? ` (${Math.round(step.slotProb * 100)}% likely to come)` : " that may not come"}` : step.estimated ? ", estimated" : "";
    lines.push(`Import price: ${v2P(step.importP, 2)}${tag}`);
  }
  if (TV) {
    const pts = hour < L.nowH ? TV.past : TV.future;
    const near = pts.length ? pts.reduce((m, p) => (Math.abs(p.h - hour) < Math.abs(m.h - hour) ? p : m)) : null;
    if (near && Math.abs(near.h - hour) <= 1) lines.push(`Value of a stored kWh: ${v2P(near.value, 1)}${hour < L.nowH ? "" : " (expected)"}`);
  }
  if (TLN) {
    const at = (steps) => { const s = steps.find((q) => hour >= q.a && hour < q.b); return s ? s.p : null; };
    const buy = at(TLN.buy), sell = at(TLN.sell);
    if (buy !== null || sell !== null) lines.push(`Buy line ${buy !== null ? v2P(buy, 1) : "–"}, sell line ${sell !== null ? v2P(sell, 1) : "–"}`);
  }
  if (L.sun) {
    const at = (pts) => { const p = pts.find((q) => q.h >= hour); return p ? p.kw : null; };
    const kw = (n) => `${Math.round(n * 100) / 100} kW`;
    const sun = at(L.sun.mid), house = at(L.sun.house), lo = at(L.sun.low), hi = at(L.sun.high);
    if (sun !== null) lines.push(`Sun forecast: ${kw(sun)}${lo !== null && hi !== null ? ` (${kw(lo)} to ${kw(hi)})` : ""}`);
    if (house !== null) lines.push(`House use expected: ${kw(house)}`);
  }
  return { title: clock(hour), lines };
}
/** The text on a mode band, by how wide it is on screen. */
function bandLabel(band, widthPx) {
  const name = v2Mode(band.mode).name;
  return widthPx > 120 ? name + (band.until ? ` · ${band.until}` : "") : widthPx > 50 ? name : "";
}

// ---- plan: value map ----------------------------------------------------------------------------------------------
/** Colour of a value cell: pale (worth little) to deep blue (worth a lot), grid-event values in the event colour. */
function heatColour(v, opts) {
  const o = opts || {};
  const max = o.max > 0 ? o.max : 40;
  const eventAbove = o.eventAbove > 0 ? o.eventAbove : max * 1.5;
  const n = toNumber(v);
  if (n === null) return { kind: "none", css: "transparent", t: 0 };
  if (n > eventAbove) return { kind: "event", css: "var(--m-event)", t: 1 };
  const t = v2Clamp(n / max, 0, 1);
  const from = o.dark ? [36, 40, 46] : [247, 244, 232], to = o.dark ? [100, 181, 246] : [13, 71, 161];
  const m = from.map((c, i) => Math.round(c + (to[i] - c) * Math.pow(t, 0.85)));
  return { kind: "scale", css: `rgb(${m.join(",")})`, t };
}

/** Why a map cell is off the scale (more than 1.5 times the scale): "event" where a grid event or free-power step covers it in time, else
 *  "floor": the plan prices the battery's lowest levels very high (running out means buying at the dear rate, and the reserve and floor
 *  are protected), which is not an event. Null when the value is on the scale. `steps` are the layout's price steps. */
function offScaleReason(cell, steps, scaleMax) {
  if (!cell || heatColour(cell.value, { max: scaleMax }).kind !== "event") return null;
  return (steps || []).some((s) => s.event && s.a < cell.b && s.b > cell.a) ? "event" : "floor";
}
/** The value curve as cells: one row per step_min from `start`, one column per level, in hours from t0 (clipped to the
 *  span). Each level covers half a step either side (0 and 100 only half). */
function valueMapGrid(curve, t0, spanH) {
  const c = curve || {};
  const levels = (Array.isArray(c.levels) ? c.levels : []).map(toNumber);
  const rows = Array.isArray(c.values) ? c.values : [];
  const startMs = v2Ms(c.start);
  if (startMs === null || !levels.length || !rows.length || levels.some((l) => l === null)) return null;
  const stepMs = (toNumber(c.step_min) > 0 ? toNumber(c.step_min) : 60) * 60000;
  const origin = t0 === undefined || t0 === null ? startMs : t0;
  const span = spanH === undefined ? (rows.length * stepMs) / HOUR_MS : spanH;
  const halfs = levels.map((l, i) => {
    const lo = i === 0 ? l : (levels[i - 1] + l) / 2, hi = i === levels.length - 1 ? l : (l + levels[i + 1]) / 2;
    return [lo, hi];
  });
  // a single level has no height; give it the whole axis
  const cells = [];
  rows.forEach((row, r) => {
    const a = (startMs + r * stepMs - origin) / HOUR_MS, b = a + stepMs / HOUR_MS;
    if (b <= 0 || a >= span || !Array.isArray(row)) return;
    levels.forEach((l, i) => {
      const v = toNumber(row[i]);
      if (v !== null) cells.push({ a: Math.max(0, a), b: Math.min(span, b), lo: levels.length === 1 ? 0 : halfs[i][0], hi: levels.length === 1 ? 100 : halfs[i][1], level: l, value: v, row: r });
    });
  });
  return { startMs, stepMs, levels, cells, rows: rows.length, unit: c.unit || "p/kWh" };
}
/** The cell under a point (hours from t0, battery %), or null. */
function mapCellAt(grid, hour, level) {
  if (!grid) return null;
  return grid.cells.find((c) => hour >= c.a && hour < c.b && level >= c.lo && level <= c.hi) || null;
}
/** Value of a stored kWh at `level` in one curve row (linear between the levels, flat beyond the ends). */
function interpValue(levels, row, level) {
  if (!Array.isArray(levels) || !Array.isArray(row) || !levels.length) return null;
  const vals = levels.map((_, i) => toNumber(row[i]));
  if (level <= levels[0]) return vals[0];
  for (let i = 1; i < levels.length; i++) {
    if (level <= levels[i]) {
      const a = vals[i - 1], b = vals[i];
      if (a === null || b === null) return a === null ? b : a;
      return a + (b - a) * ((level - levels[i - 1]) / (levels[i] - levels[i - 1]));
    }
  }
  return vals[levels.length - 1];
}
/** The value of a stored kWh along the expected battery path: [{h, value}] for each path point (hours from t0). */
function pathValueSeries(curve, layout) {
  const c = curve || {};
  const startMs = v2Ms(c.start), levels = c.levels, rows = c.values;
  if (startMs === null || !layout || !layout.mid.length || !Array.isArray(rows) || !rows.length) return [];
  const stepMs = (toNumber(c.step_min) > 0 ? toNumber(c.step_min) : 60) * 60000;
  const out = [];
  layout.mid.forEach((p) => {
    const t = layout.t0 + p.h * HOUR_MS;
    // between two rows in time as well as between levels: a row is one hour's value, so reading the row the time falls in made the line
    // fall within each hour and jump back on the hour (a sawtooth with a period of one hour, which the plan never meant)
    const x = Math.max(0, (t - startMs) / stepMs), r = v2Clamp(Math.floor(x), 0, rows.length - 1), f = Math.min(1, x - r);
    const v0 = interpValue(levels, rows[r], p.level), v1 = r + 1 < rows.length ? interpValue(levels, rows[r + 1], p.level) : null;
    const v = v0 !== null && v1 !== null ? v0 + (v1 - v0) * f : v0;
    if (v !== null) out.push({ h: p.h, value: v });
  });
  return out;
}
/** The value of a stored kWh for the timeline chart: what it was over the hours already run (the recorded value at each half-hour's end)
 *  and what the plan expects along the battery's expected path from now on. [{h, value}] each, hours from the chart's left edge. */
function timelineValue(curve, L) {
  // newer apps send the value at each point of the path (what the controller reads at that level); else it is read off the 10% curve
  const own = (L.pathValue || []).filter((p) => p.h >= L.nowH - 1e-9);
  const future = own.length ? own : pathValueSeries(curve, L).filter((p) => p.h >= L.nowH - 1e-9);
  return { past: (L.histValue || []).filter((p) => p.h <= L.nowH + 1e-9), future };
}
/** The buy and sell lines for the timeline chart as steps {a, b, p} in hours from its left edge: as recorded over the hours already
 *  run, and from now on the plan's prices scaled by the losses the value sensor reports now (pathLines). */
function timelineLines(L, val) {
  const ahead = pathLines({ steps: L.steps.filter((s) => !s.ran) }, val);
  const run = L.histLines || [];
  return {
    buy: run.filter((r) => r.buy !== null).map((r) => ({ a: r.a, b: r.b, p: r.buy })).concat(ahead.buy),
    sell: run.filter((r) => r.sell !== null).map((r) => ({ a: r.a, b: r.b, p: r.sell })).concat(ahead.sell),
  };
}
/** The real prices as lines in value terms: import and export steps scaled by what the value sensor says about losses
 *  now (buy_line_p / import_p, sell_line_p / export_p). With no figures the prices are drawn as they are (k = 1). */
function pathLines(layout, val) {
  const v = val || {};
  const ratio = (line, price) => (toNumber(line) !== null && toNumber(price) > 0 ? toNumber(line) / toNumber(price) : null);
  const kb = ratio(v.buy_line_p, v.import_p), ks = ratio(v.sell_line_p, v.export_p);
  const steps = (layout && layout.steps) || [];
  return {
    afterLosses: kb !== null || ks !== null,
    buy: steps.map((s) => ({ a: s.a, b: s.b, p: plannedImportP(s) * (kb === null ? 1 : kb), slot: s.slot, event: s.event })),
    sell: steps.filter((s) => s.exportP !== null).map((s) => ({ a: s.a, b: s.b, p: s.exportP * (ks === null ? 1 : ks), event: s.event })),
  };
}
/** Sentence for a point on the map. `buyLineAt` = the buy line (p) at that time, or null. */
function mapReadoutText(cell, clock, buyLineAt, offReason) {
  if (!cell) return "Point at the map: the value of one more kWh at that time and battery level.";
  const lo = Math.round(cell.lo), hi = Math.round(cell.hi);
  let t = `At ${clock} with the battery at ${lo === hi ? lo : `${lo}–${hi}`}%, one more kWh is worth ${v2P(cell.value, 1)}.`;
  if (buyLineAt !== null && buyLineAt !== undefined) {
    t += ` Buying then costs ${v2P(buyLineAt, 1)} per stored kWh: ${cell.value >= buyLineAt ? "worth it, so a charge would run" : "not worth it, so no charge"}.`;
  }
  if (offReason === "floor") t += " That is off the scale: this low the battery is near its floor, so running out is priced very high. It is not a grid event.";
  else if (offReason === "event") t += " That is off the scale: a grid event pays far more than the prices.";
  return t;
}
/** The price the plan worked with for a step. A smart slot that is only a chance is drawn at the offered price (app 0.9.134 and later),
 *  but the plan priced it as the chance of that price plus the rest at the standard rate (`standard_p` beside it), so a buy line that
 *  says "worth it" has to use that one. */
function plannedImportP(s) {
  if (s && s.slot && s.slotProb !== null && s.slotProb !== undefined && s.slotProb < 1 && s.standardP !== null && s.standardP !== undefined) {
    return s.slotProb * s.importP + (1 - s.slotProb) * s.standardP;
  }
  return s.importP;
}
/** The plan card's content: kind "v1" | "none" | "ok" (needs at least the timeline or the curve). */
function planCardView(states, now) {
  const gate = v2Gate(states, [V2_TIMELINE, V2_CURVE]);
  if (gate) return { kind: v2Engine(states) === "v1" ? "v1" : "none", text: gate };
  const tl = v2Attrs(states, V2_TIMELINE), curve = v2Attrs(states, V2_CURVE);
  const hasTl = !!(tl && Array.isArray(tl.items) && tl.items.length);
  const layout = hasTl ? timelineLayout(tl, { now }) : null;
  // the timeline chart also shows the hours already run (and scrolls back over them); the value map below keeps the plan's own extent
  const tlayout = hasTl ? timelineLayout(tl, { now, recent: v2Attrs(states, V2_RECENT) }) : null;
  const grid = curve ? valueMapGrid(curve, layout ? layout.t0 : null, layout ? layout.spanH : undefined) : null;
  if (!layout && !grid) return { kind: "none", text: V2_NO_DATA };
  const val = v2Attrs(states, V2_VALUE) || {};
  const worked = (states[V2_TIMELINE] || {}).state;
  const cost = tl && toNumber(tl.cost_expected) !== null && toNumber(tl.cost_selfuse) !== null
    ? `Expected cost £${toNumber(tl.cost_expected).toFixed(2)} against £${toNumber(tl.cost_selfuse).toFixed(2)} on Self-use`
 : "";
  return { kind: "ok", preview: v2Preview(states), tl, layout, tlayout, grid, curve, val, scaleMax: toNumber(val.scale_max_p) > 0 ? toNumber(val.scale_max_p) : 40,
    lines: layout ? pathLines(layout, val) : null, series: layout && curve ? pathValueSeries(curve, layout) : [],
    tvalue: tlayout ? timelineValue(curve, tlayout) : { past: [], future: [] },
    tlines: tlayout ? timelineLines(tlayout, val) : { buy: [], sell: [] },
    chip: [worked && v2Hm(worked) ? `values worked out ${v2Hm(worked)}` : "", tl && tl.because ? lowerFirst(tl.because) : ""].filter(Boolean).join(" · "),
    cost };
}

// ---- health -------------------------------------------------------------------------------------------------------
const TRIGGER_CAUSES = {
  drift: "Forecast drift", slots_changed: "Smart slots changed", slots: "Smart slots changed", car: "Car started or stopped",
  car_start: "Car started", car_stop: "Car stopped", price: "New prices", prices: "New prices", backstop: "Backstop (2 h)",
  forecast: "Forecast changed", deadline: "Deadline check", level: "Level reached", event: "Grid event changed",
  settings: "Settings changed", start: "App started",
};
function causeLabel(key) {
  return TRIGGER_CAUSES[key] || capFirst(String(key).replace(/_/g, " "));
}
/** Bars for "Values worked out N times, because": biggest first, backstop flagged, widths as a share of the largest. */
function causeBars(today) {
  const t = today || {};
  const causes = Object.assign({}, t.causes || {});
  if (causes.backstop === undefined && toNumber(t.backstop) > 0) causes.backstop = toNumber(t.backstop);
  const rows = Object.entries(causes).map(([k, n]) => ({ key: k, label: causeLabel(k), n: toNumber(n) || 0, warn: /^backstop/.test(k) }))
    .filter((r) => r.n > 0).sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  const max = Math.max(1, ...rows.map((r) => r.n));
  return rows.map((r) => Object.assign(r, { pct: Math.round((r.n / max) * 100) }));
}
const WEIGHT_PARTS = [["morning", "Morning"], ["midday", "Midday"], ["afternoon", "Afternoon"]];
function weightPct(arr) { return Array.isArray(arr) ? arr.map((x) => (toNumber(x) === null ? "–" : Math.round(toNumber(x) * 100))) : null; }
/** The everyday-range sentence from the newest entry of sensor.pe_diag_v2's `comfort` (hours above and below it). */
function comfortSummary(diag, values) {
  const list = diag && Array.isArray(diag.comfort) ? diag.comfort : [];
  const c = list[list.length - 1];
  if (!c) return null;
  const v = values || {};
  const lo = toNumber(v.range_low_soc), hi = toNumber(v.range_high_soc);
  const hrs = (n) => (toNumber(n) ? `${Math.round(toNumber(n) * 10) / 10} h` : "none");
  return {
    title: lo !== null && hi !== null ? `Everyday range (${lo} to ${hi}%)` : "Everyday range",
    text: `${hrs(c.hours_above)} above${hi !== null ? ` ${hi}%` : ""}, ${hrs(c.hours_below)} below${lo !== null ? ` ${lo}%` : ""}.`,
    date: c.date || "",
  };
}
/** What the health card shows, from the states. */
function healthCardView(states) {
  const gate = v2Gate(states, [V2_TRIGGERS, V2_DIAG]);
  if (gate) return { kind: v2Engine(states) === "v1" ? "v1" : "none", text: gate };
  const trig = v2Attrs(states, V2_TRIGGERS) || {}, diag = v2Attrs(states, V2_DIAG) || {};
  const today = trig.today || {};
  const settings = v2Attrs(states, V2_SETTINGS);
  const fig = (k, v, bad) => ({ k, v, bad: !!bad });
  const n = (x) => (toNumber(x) === null ? "–" : String(toNumber(x)));
  const w = diag.weights || {};
  const solar = w.solar || {};
  const weights = WEIGHT_PARTS.map(([key, label]) => ({ label, pct: weightPct(solar[key]) })).filter((r) => r.pct);
  const start = w.start && w.start.solar ? weightPct(w.start.solar) : null;
  const off = diag.soc_offset || {};
  const recent = (Array.isArray(trig.recent) ? trig.recent : []).filter((r) => r && v2Ms(r.at) !== null).sort((a, b) => v2Ms(b.at) - v2Ms(a.at)).slice(0, 30).map((r) => ({
    at: v2Hm(r.at), text: r.text || causeLabel(r.kind), effect: r.effect || "" }));
  const filter = [];
  [["charging", "while charging"], ["holding", "while holding"], ["discharging", "while discharging"]].forEach(([k, label]) => {
    const x = toNumber(off[k]);
    if (x !== null && Math.abs(x) >= 0.05) filter.push(`${Math.abs(Math.round(x * 10) / 10)} point${Math.abs(x) === 1 ? "" : "s"} ${x < 0 ? "low" : "high"} ${label}`);
  });
  return {
    kind: "ok", preview: v2Preview(states), learning: (states[V2_DIAG] || {}).state === "learning",
    revalues: toNumber(today.revalues) === null ? toNumber((states[V2_TRIGGERS] || {}).state) : toNumber(today.revalues),
    bars: causeBars(today),
    figs: [fig("Mode changes", n(today.mode_changes)), fig("Flip-flops", n(today.flip_flops), toNumber(today.flip_flops) > 0),
      fig("Deadlines missed", n(today.deadlines_missed), false), fig("Longest calculation", toNumber(today.longest_calc_s) === null ? "–" : `${toNumber(today.longest_calc_s)} s`)],
    comfort: comfortSummary(diag, settings && settings.values),
    weights, weightsStart: start, weightDays: toNumber(w.days),
    filterText: filter.length ? `Reading is ${filter.join(", ")} (learned).` : "",
    filterGap: toNumber(diag.filter_gap_max_today),
    recent,
  };
}

// ---- config: engine choice and groups ---------------------------------------------------------------------------
// The planning topics only engine v1 uses, as sections of their own under "Engine v1 settings". Everything else in the
// existing topics stays in the groups both engines use. The cheap threshold (and its automatic switch) and the grid-charge
// target stay there too: the car's smart-charge requests read them whichever engine runs. Only the sections' keys that the app lists are shown.
const V1_SECTIONS = [
  { key: "v1_planning", title: "Planning", features: ["optimised_plan", "fill_when_cheap"],
    settings: ["window_switch_cost_p", "overnight_switch_cost_p", "ram_switch_cost_p", "charge_hysteresis_soc"] },
  { key: "v1_selling", title: "Selling (arbitrage band)", features: ["arbitrage", "deep_overnight"],
    settings: ["battery_wear_p", "arbitrage_min_margin_p", "arbitrage_min_soc", "arbitrage_max_soc", "arbitrage_band_penalty_p"] },
  { key: "v1_events", title: "Grid events and reserve", features: [], settings: ["min_reserve_soc", "pre_grid_event_lookahead_h", "grid_event_margin_soc"] },
];
/** Which topics and keys go to which group. With `v2On` false nothing moves (house = the old topic plan). */
function engineGrouping(roleKeys, settingKeys, featureKeys, systemKeys, v2On) {
  if (!v2On) return { house: topicPlan(roleKeys, settingKeys, featureKeys, systemKeys), v1: [], grouped: false };
  const v1Settings = new Set(), v1Features = new Set();
  V1_SECTIONS.forEach((s) => { s.settings.forEach((k) => v1Settings.add(k)); s.features.forEach((k) => v1Features.add(k)); });
  const house = topicPlan(roleKeys, settingKeys.filter((k) => !v1Settings.has(k)), featureKeys.filter((k) => !v1Features.has(k)),
    systemKeys.filter((k) => k !== "engine"));
  const v1 = V1_SECTIONS.map((s) => Object.assign({}, s, { settings: s.settings.filter((k) => settingKeys.includes(k)),
    features: s.features.filter((k) => featureKeys.includes(k)) })).filter((s) => s.settings.length || s.features.length);
  return { house, v1, grouped: true };
}
/** The engine in use: what the app says is running, else the saved choice, else v1. */
function engineInUse(states, saved) {
  const e = (states || {})[ENGINE_SENSOR];
  const choice = e && e.attributes ? e.attributes.choice : null;
  if (v2Engine(states) === "v2" && choice === "v2_1") return "v2_1";     // engine 2.1 beta runs as engine v2 (the sensor says "v2")
  const savedChoice = ((saved || {}).system || {}).engine;
  return v2Engine(states) || (savedChoice === "v2" || savedChoice === "v2_1" ? savedChoice : "v1");
}
/** With profiles (an app that publishes `profiles`), engine 2.1 beta is a profile of engine v2, not an engine. */
function uiEngine(v2cat, eng) { return eng === "v2_1" && v2cat && v2cat.profiles ? "v2" : eng; }
/** The profile fields of a draft: the profile in use (what the app runs when the config names none) and your saved ones. */
function profileDraft(v2cat, saved) {
  const profiles = (v2cat || {}).profiles ? Object.assign({}, (saved || {}).v2_profiles || {}) : {};
  return { v2_profile: (saved || {}).v2_profile || (v2cat || {}).profile || "defaults", v2_profiles: profiles };
}
/** Every profile you can load: the built-in ones, then your saved ones. */
function profileList(v2cat, savedProfiles) {
  const p = (v2cat || {}).profiles || {};
  return [...(p.builtin || []).map((b) => ({ name: b.name, builtin: true, note: b.note })),
    ...Object.keys(savedProfiles || {}).sort().map((name) => ({ name, builtin: false, note: "" }))];
}
/** The values a profile gives (only those that differ from engine v2's defaults), or null when it is unknown. */
function profileBase(v2cat, savedProfiles, name) {
  const b = (((v2cat || {}).profiles || {}).builtin || []).find((x) => x.name === name);
  if (b) return Object.assign({}, b.values);
  return savedProfiles && savedProfiles[name] ? Object.assign({}, savedProfiles[name]) : null;
}
function isSiteKey(v2cat, key) { return (((v2cat || {}).profiles || {}).site_keys || []).includes(key); }
/** The settings in the changes block that a profile would hold (house settings are not part of a profile). */
function profileChanges(v2cat, block) {
  return Object.keys(block || {}).filter((k) => !isSiteKey(v2cat, k));
}
function withoutProfileKeys(v2cat, block) {
  const out = {};
  Object.entries(block || {}).forEach(([k, v]) => { if (isSiteKey(v2cat, k)) out[k] = v; });
  return out;
}
/** Loading a profile: it becomes the one in use and the changes made on top of the old one are dropped. */
function profileLoadFields(v2cat, savedProfiles, block, name) {
  if (!profileBase(v2cat, savedProfiles, name)) return { error: `No profile called “${name}”.` };
  return { v2_profile: name, v2_profiles: Object.assign({}, savedProfiles), engine_v2: withoutProfileKeys(v2cat, block) };
}
/** Saving: the profile in use plus your changes, under `name` (an existing saved name is replaced). */
function profileSaveFields(v2cat, savedProfiles, active, block, name) {
  const n = String(name || "").trim();
  const p = (v2cat || {}).profiles || {};
  if (!n) return { error: "Give the profile a name." };
  if (n.length > (p.max_name || 30)) return { error: `A profile name is at most ${p.max_name || 30} characters.` };
  if ((p.builtin || []).some((b) => b.name.toLowerCase() === n.toLowerCase())) return { error: `“${n}” is a built-in profile; pick another name.` };
  const exists = !!(savedProfiles || {})[n];
  if (!exists && Object.keys(savedProfiles || {}).length >= (p.max_saved || 10)) return { error: `Up to ${p.max_saved || 10} profiles can be saved; delete one first.` };
  const base = profileBase(v2cat, savedProfiles, active) || {};
  const changes = {};
  profileChanges(v2cat, block).forEach((k) => { changes[k] = block[k]; });
  const values = cleanV2Block(Object.assign({}, base, changes));
  return { v2_profile: n, v2_profiles: Object.assign({}, savedProfiles, { [n]: values }), engine_v2: withoutProfileKeys(v2cat, block) };
}
/** Deleting the profile in use: back to the built-in defaults profile, with your changes kept on top. */
function profileDeleteFields(v2cat, savedProfiles, active, block) {
  const rest = Object.assign({}, savedProfiles);
  delete rest[active];
  return { v2_profile: "defaults", v2_profiles: rest, engine_v2: Object.assign({}, block) };
}
/** The name of an engine choice, for messages. */
function engineName(id) { return id === "v2_1" ? "engine 2.1 beta" : `engine ${id}`; }
/** The text of the inline confirmation, the same in both directions. */
function engineConfirm(from, to) {
  const beta = to === "v2_1" ? " It is a beta: it follows its own plan and keeps the battery below about 95%; watch it for a few days." : "";
  return {
    title: `Switch to ${engineName(to)}?`,
    text: `It takes over within a few seconds. Active, Passive and Pause stay as they are; the inverter keeps its current command until ${engineName(to)} has decided. ${engineName(from)[0].toUpperCase()}${engineName(from).slice(1)}'s settings are kept, and you can switch back here at any time.${beta}`,
    confirm: `Switch to ${to === "v2_1" ? "2.1 beta" : to}`, cancel: `Keep ${from === "v2_1" ? "2.1 beta" : from}`,
  };
}
/** A v2 settings block ready to send: numbers as numbers, flags as booleans, nothing empty. */
function cleanV2Block(block) {
  const out = {};
  Object.entries(block || {}).forEach(([k, v]) => {
    if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "number") { if (Number.isFinite(v)) out[k] = v; }
    else if (typeof v === "string" && v.trim() !== "") out[k] = toNumber(v) !== null ? toNumber(v) : v.trim();
  });
  return out;
}
/** The extra keys a save carries for engine v2. Only when the app publishes the v2 settings (an older app rejects
 *  unknown keys): `system.engine` and the `engine_v2` block (left out while empty). */
function engineFields(supported, engine, block) {
  if (!supported) return {};
  const out = {};
  if (engine === "v1" || engine === "v2" || engine === "v2_1") out.system = { engine };
  const clean = cleanV2Block(block);
  if (Object.keys(clean).length) out.engine_v2 = clean;
  return out;
}
/** Are two setting values the same (numbers compared as numbers, "5" and 5 alike)? */
function v2Same(a, b) {
  if (typeof a === "boolean" || typeof b === "boolean") return asBool(a) === asBool(b);
  const x = toNumber(a), y = toNumber(b);
  return x !== null && y !== null ? x === y : String(a) === String(b);
}
/** Problem with one v2 setting's value, or "". Kinds: number, int, bool, choice. */
function v2Problem(st, value) {
  if (st.kind === "bool") return "";
  if (st.kind === "choice") return (st.options || []).includes(value) ? "" : "Choose one of the options";
  const n = toNumber(value);
  if (n === null) return "Enter a number";
  if (st.kind === "int" && !Number.isInteger(n)) return "Enter a whole number";
  if (n < st.min || n > st.max) return `Must be between ${st.min} and ${st.max}`;
  return "";
}
/** Settings that contradict each other: { key: message } (the app checks the same). */
function v2Contradictions(values) {
  const v = values || {}, out = {};
  const lo = toNumber(v.range_low_soc), hi = toNumber(v.range_high_soc);
  if (lo !== null && hi !== null && lo >= hi) out.range_low_soc = "The bottom must be below the top";
  return out;
}
/** The values to show in the v2 group: what the app uses now, overlaid with the draft's own block. */
function v2Values(catalogue, block) {
  return Object.assign({}, (catalogue && catalogue.values) || {}, block || {});
}
/** Readout under the battery's range, from sensor.pe_diag_v2. */
function comfortReadout(diag, values) {
  const c = comfortSummary(diag, values);
  return c ? `Latest day (${c.date || "today"}): ${c.text}` : null;
}
/** Readout under the forecast weights: what has been learned. */
function weightsReadout(diag) {
  const w = (diag && diag.weights) || {};
  const mid = w.solar && weightPct(w.solar.midday);
  if (!mid) return null;
  const days = toNumber(w.days);
  return `Learned now (midday): ${mid.join(" / ")}${days ? ` from ${days} day${days === 1 ? "" : "s"}` : ""}. Morning and afternoon are on the engine's Health page.`;
}
/** Readout under the floors: the shared hard floor and where a grid event stops. */
function floorsReadout(safety, values, inUse) {
  const typed = toNumber((safety || {}).battery_floor_soc);
  if (typed === null) return null;
  const used = inUse && inUse.used ? toNumber(String(inUse.used).replace("%", "")) : null;
  const f = used !== null ? used : typed;                          // the floor really in use (raised where the battery was seen to stop)
  const m = toNumber((values || {}).hard_floor_margin_pct);
  const why = f !== typed ? `raised from the ${typed}% you entered to where the battery was seen to stop` : "the battery's own limit, set under Your house";
  return `Hard floor ${f}% (${why}).${m !== null ? ` Grid events stop at ${f + m}%.` : ""}`;
}

// ---- the cards -------------------------------------------------------------------------------------------------
const V2_CSS = `
  :host { display: block; --m-self: #00897b; --m-hold: #78909c; --m-charge: #43a047; --m-export: #e53935; --m-event: #8e24aa; --m-free: #f9a825;
    --v2-battery: #1565c0; --v2-price: #fb8c00; --v2-sun: #f2a900; --v2-house: #78909c; --v2-good: #2e7d32; --v2-warn: #ef6c00; --v2-buy: #00838f; --v2-sell: #c2185b; }
  :host(.dark) { --m-self: #26a69a; --m-hold: #90a4ae; --m-charge: #66bb6a; --m-export: #ef5350; --m-event: #ba68c8; --m-free: #ffd54f;
    --v2-battery: #64a6f0; --v2-price: #ffa940; --v2-sun: #ffd54f; --v2-house: #b0bec5; --v2-good: #66bb6a; --v2-warn: #ffa726; --v2-buy: #26c6da; --v2-sell: #f06292; }
  ha-card { padding: 16px; display: flex; flex-direction: column; gap: 14px; min-width: 0; box-sizing: border-box; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .title { font-size: 16px; font-weight: 500; }
  .key { display: flex; flex-wrap: wrap; gap: 2px 12px; font-size: 12px; color: var(--secondary-text-color); flex: 1 1 auto; justify-content: flex-end; }
  .key label { display: inline-flex; align-items: center; min-height: 32px; gap: 4px; cursor: pointer; white-space: nowrap; }
  .key input { margin: 0; accent-color: var(--primary-color); cursor: pointer; }
  .chip { display: inline-flex; align-items: center; font-size: 12px; font-weight: 500; padding: 2px 10px; border-radius: 999px;
    background: rgba(3,169,244,.14); color: var(--primary-color); white-space: nowrap; }
  .chip.muted { background: var(--secondary-background-color); color: var(--secondary-text-color); }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; }
  .muted { color: var(--secondary-text-color); }
  .preview-line { margin: 0; padding: 8px 12px; border-radius: 8px; font-size: 13px; font-weight: 500;
    background: rgba(3,169,244,.14); color: var(--primary-text-color); }
  .small { font-size: 12px; }
  .num { font-family: var(--code-font-family, monospace); font-variant-numeric: tabular-nums; }
  h3 { font-size: 13px; font-weight: 500; margin: 0 0 6px; text-transform: uppercase; letter-spacing: .06em; color: var(--secondary-text-color); }
  p { margin: 0; }
  .line { padding: 4px 0; }
  .figs { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; }
  .fig { background: var(--secondary-background-color); border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 2px; }
  .fig .k { font-size: 12px; color: var(--secondary-text-color); }
  .fig .v { font-family: var(--code-font-family, monospace); font-size: 16px; font-variant-numeric: tabular-nums; }
  .fig .v.bad { color: var(--error-color, #db4437); }
  .fig .v.good { color: var(--v2-good); }
  .sw { width: 12px; height: 12px; border-radius: 3px; display: inline-block; flex: none; }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12px; color: var(--secondary-text-color); }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .chart { overflow-x: auto; }
  .chart svg { display: block; width: 100%; min-width: 620px; height: auto; }
  svg text { font-family: inherit; }
`;

const V2Base = typeof HTMLElement !== "undefined" ? HTMLElement : class {};
/** The key above a chart: a tick box per line that can be hidden. Which are hidden is kept in this browser only (localStorage, tried and caught). */
const CHART_KEYS = {
  value: ["--v2-good", "Value of a stored kWh"], buy: ["--v2-buy", "Buy line"], sell: ["--v2-sell", "Sell line"],
  replan: ["--primary-text-color", "Re-plans"], battery: ["--v2-battery", "Battery"], imp: ["--v2-price", "Import price"], exp: ["--m-export", "Export price"],
  energy: ["--v2-price", "Grid power"], car: ["--primary-text-color", "Car"], sun: ["--v2-sun", "Sun"], house: ["--v2-house", "House"],
};
/** The lines on the combined chart (engine v2's day and what is expected), in the order of their tick boxes. */
const COMBINED_KEYS = ["battery", "imp", "exp", "value", "buy", "sell", "energy", "car", "sun", "house", "replan"];
function chartHidden(id) {
  try { const raw = typeof localStorage !== "undefined" ? localStorage.getItem(`pe_chart_hide_${id}`) : null; return new Set(raw ? JSON.parse(raw) : []); } catch (e) { return new Set(); }
}
function chartHide(id, hidden) { try { localStorage.setItem(`pe_chart_hide_${id}`, JSON.stringify(Array.from(hidden))); } catch (e) { /* no storage: it still works for now */ } }
function chartKeyHtml(keys, hidden) {
  return `<span class="key" role="group" aria-label="Lines to show">${keys.map((k) => `<label><input type="checkbox" data-key="${k}" ${hidden.has(k) ? "" : "checked"}><i class="sw" style="background:var(${CHART_KEYS[k][0]})"></i>${escHtml(CHART_KEYS[k][1])}</label>`).join("")}</span>`;
}
class PowerEngineV2Card extends V2Base {
  /** The lines hidden on this chart, and the tick boxes that change it. `id` names the chart ("plan", "history"). */
  _hidden(id) { if (!this._hid) this._hid = {}; return this._hid[id] || (this._hid[id] = chartHidden(id)); }
  _wireKey(id) {
    const hidden = this._hidden(id);
    this.shadowRoot.querySelectorAll("input[data-key]").forEach((box) => box.addEventListener("change", () => {
      if (box.checked) hidden.delete(box.dataset.key); else hidden.add(box.dataset.key);
      chartHide(id, hidden);
      if (box.blur) box.blur();
      this._draw();
    }));
  }
  /** Run `draw` once the scroll box has a width. Inside Home Assistant `ha-card` is itself a custom element that renders its slot a
   *  moment after it is created, so a box built in the same breath has no width: the plot was sized for a made-up width and the scroll
   *  position was ignored, which is why the chart opened at the start of the history and went back there on every redraw (a plain
   *  `ha-card`, as in a test page, has a width at once and hid this). Waits up to ~1 s of frames, then draws anyway and stays stale. */
  _whenLaidOut(draw, boxId) {
    const token = (this._layoutToken = (this._layoutToken || 0) + 1);
    const box = () => this.shadowRoot && this.shadowRoot.getElementById(boxId || "tl-scroll");
    const ready = () => { const b = box(); return !b || b.clientWidth > 0; };
    if (ready() || typeof requestAnimationFrame === "undefined") { draw(); return; }
    this._stale = true;
    let frames = 0;
    const step = () => {
      if (token !== this._layoutToken) return;                // a newer render replaced this box
      if (ready() || ++frames > 60) { draw(); if (ready()) this._stale = false; return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  setConfig(config) {
    this._config = config || {};
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
  }
  getGridOptions() { return { columns: "full", rows: "auto" }; }
  /** "Re-plan now": ask the app to work the values out again from the live readings, then redraw. */
  async _replan(states) {
    this._replanAsk = { at: Date.now(), before: (states[V2_TIMELINE] || {}).state };
    this._draw();
    try {
      await this._hass.callWS({ type: "fire_event", event_type: REPLAN_EVENT, event_data: {} });
    } catch (err) {
      this._replanAsk = null;
      const el = this.shadowRoot.getElementById("replan-s");
      if (el) el.textContent = "Could not ask for a re-plan: only a Home Assistant administrator can.";
      const b = this.shadowRoot.getElementById("replan");
      if (b) b.disabled = false;
    }
  }
  /** Ids whose changes redraw the card. */
  _ids() { return []; }
  set hass(hass) {
    this._hass = hass;
    const dark = !!(hass && hass.themes && hass.themes.darkMode);
    if (this.classList) this.classList.toggle("dark", dark);
    const st = (hass && hass.states) || {};
    const sig = [ENGINE_SENSOR].concat(this._ids()).map((id) => (st[id] ? `${st[id].last_updated || ""}${st[id].state}` : "-")).join("|") + dark;
    if (sig === this._sig) return;
    this._sig = sig;
    this._draw();
  }
  _draw() {
    if (!this.shadowRoot || !this._hass) return;
    try { this._render(this._hass.states || {}); } catch (e) {
      this.shadowRoot.innerHTML = `<style>${V2_CSS}</style><ha-card><p class="muted">This card could not be drawn (${escHtml((e && e.message) || e)}).</p></ha-card>`;
    }
  }
  _message(title, text) {
    this.shadowRoot.innerHTML = `<style>${V2_CSS}</style><ha-card><div class="head"><span class="title">${escHtml(title)}</span></div><p class="muted">${escHtml(text)}</p></ha-card>`;
  }
}

function svgEl(tag, attrs, parent, text) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  const style = [];
  Object.entries(attrs || {}).forEach(([k, v]) => {
    if ((k === "fill" || k === "stroke") && String(v).startsWith("var(")) style.push(`${k}:${v}`);
    else e.setAttribute(k, v);
  });
  if (style.length) e.setAttribute("style", style.join(";"));
  if (text !== undefined) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

/* powerengine-engine-card: the Monitoring panel for engine v2 -------------------------------------------------------
 *   type: custom:powerengine-engine-card
 * Reads sensor.pe_v2_mode and sensor.pe_v2_value; says "Engine v2 is not running" while engine v1 runs. */
class PowerEngineEngineCard extends PowerEngineV2Card {
  getCardSize() { return 7; }
  _ids() { return [V2_MODE, V2_VALUE, MODE_SENSOR]; }
  _render(states) {
    const v = engineCardView(states);
    if (v.kind !== "ok") { this._message("PowerEngine", v.text); return; }
    const op = (states[MODE_SENSOR] || {}).state;
    const chips = (v.preview ? '<span class="chip muted">Preview</span>' : op === "active" || op === "passive" ? `<span class="chip${op === "active" ? "" : " muted"}">${op === "active" ? "Active" : "Passive"}</span>` : "") + '<span class="chip">Engine v2</span>';
    const exits = v.exits.length ? `<div><h3>This ends when</h3><dl class="exits">${v.exits.map((e) =>
      `<dt class="${e.first ? "first" : ""}"><span class="sw" style="background:var(${e.colour})"></span>${escHtml(e.text)}</dt><dd class="num">${escHtml(e.when)}</dd>`).join("")}</dl></div>` : "";
    this.shadowRoot.innerHTML = `<style>${V2_CSS}
      .mode-now { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 14px; align-items: center; }
      .badge { width: 56px; height: 56px; border-radius: 14px; display: grid; place-items: center; color: #fff; font-weight: 700; font-size: 22px; }
      .mode-name { font-size: 22px; font-weight: 500; }
      .why { background: var(--secondary-background-color); border-radius: 8px; padding: 10px 12px; }
      .exits { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px 12px; margin: 0; }
      .exits dt { display: flex; gap: 8px; align-items: baseline; min-width: 0; }
      .exits dd { margin: 0; color: var(--secondary-text-color); text-align: right; }
      .exits .first { font-weight: 500; }
      .bar svg { display: block; width: 100%; max-width: 560px; height: auto; }
      .offnote { font-size: 12px; color: var(--secondary-text-color); }
    </style>
    <ha-card>
      ${previewBanner(v.preview)}
      <div class="head"><span class="title">PowerEngine</span><span class="chips">${chips}</span></div>
      <div class="mode-now">
        <div class="badge" aria-hidden="true" style="background:var(${v.mode.colour})">${escHtml(v.mode.glyph)}</div>
        <div><div class="mode-name">${escHtml(v.label)}</div><div class="muted">${escHtml(v.subtitle)}</div></div>
      </div>
      ${v.why ? `<p class="why">${escHtml(v.why)}</p>` : ""}
      <div class="bar"><h3>What a stored kWh is worth now, against today's prices</h3><div id="bar"></div>
        <p class="muted small">The marker is the value at the battery's level now; it moves as the battery fills and when the values are worked out again.
        The lines are the real prices after charging and discharging losses: buy while a stored kWh is worth more than the buy line, sell when it is worth less than the sell line.
        ${v.offScale ? "The marker is off the scale: a grid event, or a battery so low that running out is priced very high." : "Grid-event values, and the battery's lowest levels, are off the scale."}</p></div>
      ${exits}
      <div class="figs">${v.figs.map((f) => `<div class="fig"><span class="k">${escHtml(f.k)}</span><span class="v">${escHtml(f.v)}</span></div>`).join("")}</div>
      ${v.notes.map((n) => `<p class="muted small">${escHtml(n)}</p>`).join("")}
    </ha-card>`;
    const host = this.shadowRoot.getElementById("bar");
    if (host && v.bar && v.bar.marker) this._drawBar(host, v);
    else if (host) host.textContent = "The value of a stored kWh is not published yet.";
  }
  _drawBar(host, v) {
    const g = v.bar;
    const svg = svgEl("svg", { viewBox: "0 0 400 70", role: "img", "aria-label": v.barText }, host);
    const track = { y: 24, h: 10 };
    svgEl("rect", { x: g.x0, y: track.y, width: g.x1 - g.x0, height: track.h, rx: 5, fill: "var(--secondary-background-color)" }, svg);
    if (g.sellFill) svgEl("rect", { x: g.sellFill.x, y: track.y, width: Math.max(0, g.sellFill.w), height: track.h, rx: 5, fill: "var(--m-export)", "fill-opacity": 0.25 }, svg);
    if (g.buyFill) svgEl("rect", { x: g.buyFill.x, y: track.y, width: Math.max(0, g.buyFill.w), height: 4, fill: "var(--m-charge)", "fill-opacity": 0.55 }, svg);
    [[g.buy, `buy above ${v2P(g.buy && g.buy.p, 1)}`, "var(--m-charge)", 50], [g.sell, `sell below ${v2P(g.sell && g.sell.p, 1)}`, "var(--m-export)", 64]].forEach(([l, t, c, y]) => {
      if (!l) return;
      svgEl("rect", { x: l.x - 1, y: 18, width: 2, height: 22, fill: c }, svg);
      svgEl("text", { x: l.anchor === "end" ? l.x - 4 : l.x + 4, y, "text-anchor": l.anchor, "font-size": 13.5, fill: "var(--secondary-text-color)" }, svg, t);
    });
    g.ticks.forEach((t, i) => { if (i === 0 || i === g.ticks.length - 1) svgEl("text", { x: t.x, y: 50, "text-anchor": i === 0 ? "start" : "end", "font-size": 13, fill: "var(--secondary-text-color)" }, svg, `${t.p}p`); });
    svgEl("circle", { cx: g.marker.x, cy: 29, r: 8, fill: "var(--v2-battery)", stroke: "var(--card-background-color, #fff)", "stroke-width": 2 }, svg);
    svgEl("text", { x: g.marker.x, y: 12, "text-anchor": g.markerAnchor, "font-size": 14, "font-weight": 500, fill: "var(--primary-text-color)" }, svg,
      `worth ${v2P(g.marker.p, 1)}${g.marker.off ? " (off the scale)" : ""}`);
  }
}

/* "Re-plan now" under the expected timeline: fires pe_v2_replan (admins only: HA's fire_event needs admin) and says what happened.
   The plan sensor's state is the time the values were worked out, so a new state is the proof that a new plan has been made. */
const REPLAN_EVENT = "pe_v2_replan";
const REPLAN_WAIT_MS = 20000;
/** What to say next to the button. `ask` is {at (ms), before (the sensor's state when asked)} or null; `worked` is its state now. */
function replanStatus(ask, worked, nowMs) {
  if (!ask) return { text: "", busy: false, done: false };
  if (worked !== undefined && worked !== null && String(worked) !== String(ask.before)) {
    const hm = v2Hm(worked);
    return { text: hm ? `Re-planned at ${hm}` : "Re-planned just now", busy: false, done: true };
  }
  if (nowMs - ask.at > REPLAN_WAIT_MS) {
    return { text: "No new plan yet. The app may be busy, not in Engine v2, or it did not get the request.", busy: false, done: false };
  }
  return { text: "Re-planning...", busy: true, done: false };
}

/* powerengine-v2-plan-card: the expected timeline, and the value map with a toggle to "along the expected path" ------ */
class PowerEngineV2PlanCard extends PowerEngineV2Card {
  getCardSize() { return 9; }
  _ids() { return [V2_TIMELINE, V2_CURVE, V2_VALUE, V2_RECENT]; }
  // "Now" comes from the browser's clock, not from when the app last published. The card only redraws when a sensor changes, so
  // without its own tick the line stood still between publishes. The tick redraws about once a minute while the card is on screen.
  connectedCallback() { this._startTick(); }
  disconnectedCallback() { this._stopTick(); }
  _startTick() {
    if (this._timer || typeof setInterval === "undefined") return;
    this._timer = setInterval(() => this._onTick(false), 30000);
    this._onVisible = () => { if (!document.hidden) this._onTick(true); };
    document.addEventListener("visibilitychange", this._onVisible);
    if (typeof ResizeObserver !== "undefined") {
      this._resize = new ResizeObserver(() => {
        const w = Math.round(this.clientWidth || 0);
        if (!w || (!this._stale && Math.abs(w - (this._drawnWidth || 0)) < 3)) return;
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => this._onTick(true), 150);
      });
      this._resize.observe(this);
    }
  }
  _stopTick() {
    clearInterval(this._timer); this._timer = null;
    clearTimeout(this._resizeTimer); clearTimeout(this._idleTimer);
    if (this._onVisible) document.removeEventListener("visibilitychange", this._onVisible);
    if (this._resize) { this._resize.disconnect(); this._resize = null; }
  }
  /** Redraw with the clock's "now". Not while the page is hidden or the card is not on screen (it redraws when it comes back), and
   *  `_draw` itself holds off while the person is touching or scrolling the chart. `force` redraws even when the minute has not
   *  changed (back on screen, resized). */
  _onTick(force) {
    if (!this._hass || !this.shadowRoot || (typeof document !== "undefined" && document.hidden)) return;
    if (!this.offsetWidth) { this._stale = true; return; }
    if (!force && Math.floor(Date.now() / 60000) === this._drawnMinute) return;
    this._draw();
  }
  /** Is the person's finger on the chart, or is it still scrolling? A redraw replaces the scroll box, which would cancel their
   *  gesture and put the view back, so a redraw that arrives meanwhile (a sensor update, the clock) waits until they let go. */
  _busy() { return (!!this._touching && Date.now() - (this._touchAt || 0) < 10000) || Date.now() - (this._lastScrollAt || 0) < 700; }
  _draw() {
    if (this._busy()) { this._pendingDraw = true; this._armIdle(); return; }
    this._pendingDraw = false;
    super._draw();
  }
  _armIdle() {
    clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      if (this._busy()) { this._armIdle(); return; }
      if (this._pendingDraw) this._draw();
    }, 800);
  }
  _render(states) {
    const v = planCardView(states, Date.now());
    if (v.kind !== "ok") { this._message("Engine v2 plan", v.text); return; }
    this._v = v;
    this._view = this._view || "map";
    const dark = !!(this._hass && this._hass.themes && this._hass.themes.darkMode);
    this._dark = dark;
    const legend = (items) => items.map(([c, t]) => `<span><i class="sw" style="background:${c}"></i>${escHtml(t)}</span>`).join("");
    const L = v.layout, T = this._config && this._config.timeline === false ? null : v.tlayout || v.layout;
    const keepRead = (this.shadowRoot.getElementById("treadout") || {}).innerHTML || null;
    // read where the person has the chart now, from the live box, before it is replaced (scroll events can lag behind a flick)
    const prevBox = this.shadowRoot.getElementById("tl-scroll");
    const intent = prevBox ? scrollIntent({ placed: prevBox._placed === true, laidOut: prevBox.clientWidth > 0, scrollLeft: prevBox.scrollLeft }, this._tlGeom) : null;
    if (intent) { this._tlUser = intent.user; this._tlLeftMs = intent.leftMs; }
    this._drawnMinute = Math.floor(Date.now() / 60000);
    this._stale = false;
    const rp = replanStatus(this._replanAsk, (states[V2_TIMELINE] || {}).state, Date.now());
    if (rp.busy) { clearTimeout(this._replanTimer); this._replanTimer = setTimeout(() => this._draw(), REPLAN_WAIT_MS + 500); }
    this.shadowRoot.innerHTML = `<style>${V2_CSS}
      .tlbox { display: grid; grid-template-columns: 40px minmax(0, 1fr) 46px; align-items: start; min-width: 0; }
      .tlbox svg { display: block; }
      .tlscroll { overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; min-width: 0; }
      .seg { display: inline-flex; background: var(--secondary-background-color); border-radius: 8px; padding: 3px; gap: 2px; }
      .seg button { font: inherit; font-size: 13px; font-weight: 500; border: 0; background: none; color: var(--secondary-text-color); min-height: 44px; padding: 5px 12px; border-radius: 6px; cursor: pointer; }
      .seg button[aria-pressed="true"] { background: var(--card-background-color); color: var(--primary-text-color); box-shadow: 0 1px 2px rgba(0,0,0,.2); }
      .readout { font-size: 13px; min-height: 2.6em; background: var(--secondary-background-color); border-radius: 8px; padding: 8px 12px; }
      .gap { display: flex; flex-direction: column; gap: 14px; }
      .readout.tl { min-height: 8.5em; line-height: 1.45; }
      .replan { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 4px 16px 12px; }
      .replan button { font: inherit; font-size: 13px; font-weight: 500; border: 1px solid var(--primary-color); background: none; color: var(--primary-color); padding: 6px 14px; border-radius: 8px; cursor: pointer; }
      .replan button[disabled] { opacity: .5; cursor: default; }
    </style>
    <div class="gap">
    ${T ? `<ha-card>
      ${previewBanner(v.preview)}
      <div class="head"><span class="title">Expected timeline · next ${Math.round(T.spanH - T.nowH)} hours</span>${chartKeyHtml(["value", "buy", "sell", "replan"], this._hidden("plan"))}${v.chip ? `<span class="chip muted">${escHtml(v.chip)}</span>` : ""}</div>
      <div class="tlbox"><svg id="tl-axl" aria-hidden="true"></svg><div class="tlscroll" id="tl-scroll"><div id="timeline"></div></div><svg id="tl-axr" aria-hidden="true"></svg></div>
      <p class="readout tl" id="treadout" aria-live="polite">${escHtml(TIMELINE_HINT)}</p>
      <div class="replan"><button id="replan" ${rp.busy ? "disabled" : ""}>Re-plan now</button><span class="muted small" id="replan-s" aria-live="polite">${escHtml(rp.text)}</span></div>
      <div class="legend">${legend(Object.keys(V2_MODES).filter((k) => k !== "none" && k !== "free").map((k) => [`var(${V2_MODES[k].colour})`, V2_MODES[k].name]))
        .concat(legend([["var(--v2-battery)", "Battery (shaded: likely range)"], ["var(--v2-price)", "Import price (dashed: smart slot that may not come)"]]))
        .concat(T.sun ? legend([["var(--v2-sun)", T.sun.peak > 0 ? `Sun forecast (shaded: low to high; peak ${T.sun.peak.toFixed(1)} kW)` : "Sun forecast (none expected in this window)"], ["var(--v2-house)", "House use expected (strip is 0 to " + T.sun.max + " kW)"]]) : "")}</div>
      <p class="muted small">Bands to the left of <b>now</b> are what happened${T.hist ? ` (scroll left for the last ${HISTORY_HOURS} hours)` : ""}. Bands to the right are expected: each says what ends it, and its edge moves when the condition is met earlier or later.${v.cost ? ` ${escHtml(v.cost)}.` : ""}</p>
    </ha-card>` : ""}
    ${v.grid ? `<ha-card>${T ? "" : previewBanner(v.preview)}
      <div class="head"><span class="title">What a stored kWh is worth</span>
        <div class="seg" role="group" aria-label="Value view"><button data-view="map" aria-pressed="${this._view === "map"}">Map</button><button data-view="path" aria-pressed="${this._view === "path"}">Along the expected path</button></div></div>
      <div class="chart" id="valuemap"></div>
      <div class="legend" id="vlegend"></div>
      <p class="readout" id="vreadout" aria-live="polite"></p>
    </ha-card>` : ""}
    </div>`;
    this.shadowRoot.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => { this._view = b.dataset.view; this._renderValue(); this.shadowRoot.querySelectorAll(".seg button").forEach((o) => o.setAttribute("aria-pressed", String(o === b))); }));
    const rb = this.shadowRoot.getElementById("replan");
    if (rb) rb.addEventListener("click", () => this._replan(states));
    this._wireKey("plan");
    if (T) this._whenLaidOut(() => this._drawTimeline(this.shadowRoot.getElementById("timeline"), v));
    if (keepRead) { const ro = this.shadowRoot.getElementById("treadout"); if (ro) ro.innerHTML = keepRead; }
    if (v.grid) this._renderValue();
  }
  _geom(extra) {
    return Object.assign({ W: 900, H: 300, L: 40, R: 46, T: 14, B: 34 }, extra || {});
  }
  /** The timeline in pixels: the plot is as wide as its hours need (VIEW hours fill the box, the hours already run lie to the left,
   *  reached by scrolling), with the percentage and price scales fixed either side so they stay in view while it scrolls. */
  _drawTimeline(host, v) {
    const L = v.tlayout || v.layout, bandH = 26;
    const root = this.shadowRoot, scroller = root.getElementById("tl-scroll"), axl = root.getElementById("tl-axl"), axr = root.getElementById("tl-axr");
    const G = { H: 300, T: 14, B: 34 };
    const boxW = Math.max(260, scroller.clientWidth || 620);
    const pph = Math.max(boxW, TIMELINE_MIN_W) / Math.max(1, L.spanH - L.viewH);   // pixels per hour; never so tight the hour labels collide (a phone scrolls)
    const plotW = Math.max(boxW, L.spanH * pph);
    this._drawnWidth = Math.round(this.clientWidth || 0);
    const svg = svgEl("svg", { width: plotW, height: G.H, viewBox: `0 0 ${plotW} ${G.H}`, role: "img", "aria-label": "Modes, battery level and import price over the last hours and the coming hours" }, host);
    const x = (hr) => hr * pph;
    const top = G.T + bandH + 10;
    const yL = (p) => top + (1 - p / 100) * (G.H - top - G.B);
    const hid = this._hidden("plan");
    const TV = v.tvalue || { past: [], future: [] }, TLN = v.tlines || { buy: [], sell: [] };
    const maxPrice = Math.max(10, Math.ceil(Math.max(0, ...L.steps.map((s) => s.importP), ...TV.past.map((p) => Math.min(p.value, 60)), ...TV.future.map((p) => Math.min(p.value, 60)), ...TLN.buy.map((s) => s.p), ...TLN.sell.map((s) => s.p)) / 5) * 5);
    const yP = (p) => top + (1 - Math.min(p, maxPrice) / maxPrice) * (G.H - top - G.B);
    const muted = "var(--secondary-text-color)";
    axl.setAttribute("width", 40); axl.setAttribute("height", G.H); axr.setAttribute("width", 46); axr.setAttribute("height", G.H);
    if (L.hist) svgEl("rect", { x: 0, y: top - 4, width: Math.max(0, x(L.nowH)), height: G.H - top - G.B + 8, fill: "var(--primary-text-color)", "fill-opacity": 0.04 }, svg);
    for (let p = 0; p <= 100; p += 25) {
      svgEl("line", { x1: 0, x2: plotW, y1: yL(p), y2: yL(p), stroke: "var(--divider-color)" }, svg);
      svgEl("text", { x: 34, y: yL(p) + 4, "text-anchor": "end", "font-size": 11, fill: muted }, axl, `${p}%`);
    }
    for (let p = 0; p <= maxPrice; p += maxPrice <= 20 ? 5 : 10) svgEl("text", { x: 6, y: yP(p) + 4, "font-size": 11, fill: "var(--v2-price)" }, axr, `${p}p`);
    L.ticks.forEach((t) => {
      const tx = x(t.h);
      if (tx > 24 && tx < plotW - 24) svgEl("text", { x: tx, y: G.H - 12, "text-anchor": "middle", "font-size": 11, fill: muted }, svg, v2Hm(new Date(t.ms).toISOString()));
    });
    L.bands.forEach((b) => {
      const col = `var(${v2Mode(b.mode).colour})`;
      const dim = b.preview ? 0.4 : 1;
      const draw = (s, e, op) => svgEl("rect", { x: x(s), y: G.T, width: Math.max(0, x(e) - x(s) - 1), height: bandH, rx: 4, fill: col, "fill-opacity": op }, svg);
      if (b.state === "now") { draw(b.a, L.nowH, 1); draw(L.nowH, b.b, 0.45); } else draw(b.a, b.b, b.state === "past" ? dim : 0.45);
      const label = bandLabel(b, x(b.b) - x(b.a));
      if (label) svgEl("text", { x: x(b.a) + 6, y: G.T + 17, "font-size": 11.5, "font-weight": 500, fill: b.state === "past" && !b.preview ? "#fff" : "var(--primary-text-color)" }, svg, label);
      if (b.state === "future") svgEl("rect", { x: x(b.a) - 1.5, y: G.T - 3, width: 3, height: bandH + 6, rx: 1, fill: col, "fill-opacity": 0.9 }, svg);
    });
    const future = (pts) => pts.filter((p) => p.h >= L.nowH - 1e-9);
    if (L.sun) {                                         // the sun and the house in a strip along the bottom, behind the battery
      const S = L.sun, stripH = Math.min(70, (G.H - top - G.B) * 0.32), base = G.H - G.B;
      const yS = (kw) => base - (Math.min(kw, S.max) / S.max) * stripH;
      const area = (pts) => pts.map((p) => `${x(p.h)},${yS(p.kw)}`).join(" ");
      if (S.high.length && S.low.length) svgEl("polygon", { points: S.high.map((p) => `${x(p.h)},${yS(p.kw)}`).concat(S.low.slice().reverse().map((p) => `${x(p.h)},${yS(p.kw)}`)).join(" "), fill: "var(--v2-sun)", "fill-opacity": 0.28 }, svg);
      svgEl("polygon", { points: `${x(S.mid[0].h)},${base} ${area(S.mid)} ${x(S.mid[S.mid.length - 1].h)},${base}`, fill: "var(--v2-sun)", "fill-opacity": 0.35 }, svg);
      svgEl("polyline", { points: area(S.mid), fill: "none", stroke: "var(--v2-sun)", "stroke-width": 1.5 }, svg);
      if (S.house.length) svgEl("polyline", { points: area(S.house), fill: "none", stroke: "var(--v2-house)", "stroke-width": 1.5, "stroke-dasharray": "3 3" }, svg);
    }
    if (L.low.length && L.high.length) {
      const hi = future(L.high), lo = future(L.low).slice().reverse();
      if (hi.length && lo.length) svgEl("polygon", { points: hi.concat(lo).map((p) => `${x(p.h)},${yL(p.level)}`).join(" "), fill: "var(--v2-battery)", "fill-opacity": 0.13 }, svg);
    }
    L.steps.forEach((s) => svgEl("line", { x1: x(s.a), x2: x(s.b), y1: yP(s.importP), y2: yP(s.importP), stroke: "var(--v2-price)", "stroke-width": 2, "stroke-dasharray": s.slot ? "5 4" : "none" }, svg));
    for (let i = 1; i < L.steps.length; i++) {
      if (Math.abs(L.steps[i].a - L.steps[i - 1].b) < 1e-6) svgEl("line", { x1: x(L.steps[i].a), x2: x(L.steps[i].a), y1: yP(L.steps[i - 1].importP), y2: yP(L.steps[i].importP), stroke: "var(--v2-price)", "stroke-opacity": 0.5 }, svg);
    }
    const stepLines = (steps, col) => steps.forEach((s) => svgEl("line", { x1: x(s.a), x2: x(s.b), y1: yP(s.p), y2: yP(s.p), stroke: col, "stroke-width": 1.3, "stroke-opacity": 0.7, "stroke-dasharray": "2 3" }, svg));
    if (!hid.has("buy")) stepLines(TLN.buy, "var(--v2-buy)");              // where it charges (value above) and sells (value below)
    if (!hid.has("sell")) stepLines(TLN.sell, "var(--v2-sell)");
    const vline = (pts, dash) => { if (pts.length > 1) svgEl("polyline", { points: pts.map((p) => `${x(p.h)},${yP(p.value)}`).join(" "), fill: "none", stroke: "var(--v2-good)", "stroke-width": 2.2, "stroke-dasharray": dash }, svg); };
    if (!hid.has("value")) {                                                // the value of a stored kWh, on the price axis (pence)
      vline(TV.past, "none");
      vline(TV.past.slice(-1).concat(TV.future), "6 4");
    }
    const poly = (pts) => pts.map((p) => `${x(p.h)},${yL(p.level)}`).join(" ");
    const past = L.mid.filter((p) => p.h <= L.nowH + 1e-9), fut = future(L.mid);
    if (past.length > 1) svgEl("polyline", { points: poly(past), fill: "none", stroke: "var(--v2-battery)", "stroke-width": 2.5 }, svg);
    if (fut.length > 1) svgEl("polyline", { points: poly(fut), fill: "none", stroke: "var(--v2-battery)", "stroke-width": 2, "stroke-dasharray": "6 4" }, svg);
    if (L.floor !== null) {
      svgEl("line", { x1: 0, x2: plotW, y1: yL(L.floor), y2: yL(L.floor), stroke: "var(--m-export)", "stroke-dasharray": "2 4" }, svg);
      svgEl("text", { x: plotW - 4, y: yL(L.floor) - 4, "text-anchor": "end", "font-size": 11, fill: "var(--m-export)" }, svg, `hard floor ${L.floor}%`);
    }
    (hid.has("replan") ? [] : (L.replans || [])).forEach((rh) => svgEl("line", { x1: x(rh), x2: x(rh), y1: G.H - G.B, y2: G.H - G.B + 9, stroke: "var(--primary-text-color)", "stroke-width": 1.5, "stroke-opacity": 0.7 }, svg));
    const nowX = x(L.nowH), nowLabel = `now ${v2Hm(new Date(L.now).toISOString())}`;
    svgEl("line", { x1: nowX, x2: nowX, y1: G.T - 4, y2: G.H - G.B + 4, stroke: "var(--primary-text-color)", "stroke-width": 1.4 }, svg);
    svgEl("text", { x: nowX + 4, y: G.H - G.B - 4, "font-size": 11, "font-weight": 500, fill: "var(--primary-text-color)" }, svg, nowLabel);
    if (L.nowLevel !== null) svgEl("circle", { cx: nowX, cy: yL(L.nowLevel), r: 4.5, fill: "var(--v2-battery)" }, svg);
    this._placeScroll(scroller, L, pph, plotW, boxW);
    this._hoverTimeline(host, svg, v, { H: G.H, T: G.T, B: G.B, pph, plotW });
  }
  /** Where the scroll box opens: on the default view (VIEW_PAST_HOURS before now) until the person scrolls; after that where they left
   *  it, kept by the time at its left edge so a redraw (new data, the clock) does not move it. Back at the default, it follows now again. */
  _placeScroll(scroller, L, pph, plotW, boxW) {
    const maxPx = Math.max(0, plotW - boxW), defPx = Math.min(maxPx, L.viewH * pph);
    let px = defPx;
    if (this._tlUser && this._tlLeftMs !== null && this._tlLeftMs !== undefined) px = Math.min(maxPx, Math.max(0, ((this._tlLeftMs - L.t0) / HOUR_MS) * pph));
    this._tlGeom = { t0: L.t0, pph, defPx };
    const laidOut = scroller.clientWidth > 0;
    scroller.scrollLeft = px;
    scroller._placed = laidOut && Math.abs(scroller.scrollLeft - px) < 2;      // a box with no width ignores the position: that is not the person's choice
    this._tlSetPx = scroller.scrollLeft;                                       // what the box really holds, so our own placing is never taken for a scroll
    if (!laidOut) this._stale = true;                                          // built before it is on screen: draw again when it has a width
    scroller.addEventListener("scroll", () => {
      if (!scroller.isConnected || scroller !== this.shadowRoot.getElementById("tl-scroll")) return;   // a replaced box reports 0 as it goes: not the person
      if (Math.abs(scroller.scrollLeft - this._tlSetPx) < 2) return;          // our own placing
      this._lastScrollAt = Date.now();
      this._tlSetPx = scroller.scrollLeft;
      this._tlLeftMs = L.t0 + (scroller.scrollLeft / pph) * HOUR_MS;
      this._tlUser = Math.abs(scroller.scrollLeft - defPx) > 8;
      this._armIdle();
    });
    scroller.addEventListener("touchstart", () => { this._touching = true; this._touchAt = Date.now(); }, { passive: true });
    const lift = () => { this._touching = false; this._lastScrollAt = Date.now(); this._armIdle(); };
    scroller.addEventListener("touchend", lift, { passive: true });
    scroller.addEventListener("touchcancel", lift, { passive: true });
  }
  /** Hover (and touch) text for the timeline, in the box under the chart as the value map does: a guide line and, in the box,
   *  what the bands, battery, price and sun say at that time, for the values and status the bars have no room to print. */
  _hoverTimeline(host, svg, v, G) {
    const L = v.tlayout || v.layout, ro = this.shadowRoot.getElementById("treadout");
    if (!ro) return;
    const guide = svgEl("line", { y1: G.T - 4, y2: G.H - G.B + 4, stroke: "var(--primary-text-color)", "stroke-opacity": 0.5, "stroke-dasharray": "3 3", visibility: "hidden", "pointer-events": "none" }, svg);
    const cover = svgEl("rect", { x: 0, y: 0, width: G.plotW, height: G.H - G.B + 4, fill: "transparent", style: "cursor:crosshair" }, svg);
    const clock = (h) => v2Hm(new Date(L.t0 + h * HOUR_MS).toISOString());
    const show = (ev) => {
      const r = svg.getBoundingClientRect();
      if (!r.width) return;
      const px = ((ev.clientX - r.left) / r.width) * G.plotW;
      const h = Math.min(L.spanH, Math.max(0, px / G.pph));
      const t = timelineHover(L, h, clock, v.tvalue, v.tlines);
      ro.innerHTML = `<b>${escHtml(t.title)}</b><br>${t.lines.map(escHtml).join("<br>")}`;
      guide.setAttribute("x1", h * G.pph); guide.setAttribute("x2", h * G.pph); guide.setAttribute("visibility", "visible");
    };
    cover.addEventListener("pointermove", show); cover.addEventListener("pointerdown", show);
  }
  _renderValue() {
    const v = this._v;
    if (!v || !v.grid) return;
    const host = this.shadowRoot.getElementById("valuemap"), leg = this.shadowRoot.getElementById("vlegend"), ro = this.shadowRoot.getElementById("vreadout");
    if (!host) return;
    host.innerHTML = ""; leg.innerHTML = "";
    const G = this._geom({ H: 290, T: 10, W: Math.max(620, Math.round(host.clientWidth || Math.min(900, window.innerWidth || 900))) });   // drawn at its own size (never under the CSS minimum), so text isn't shrunk
    const spanH = v.layout ? v.layout.spanH : (v.grid.rows * v.grid.stepMs) / HOUR_MS;
    const t0 = v.layout ? v.layout.t0 : v.grid.startMs;
    const x = (h) => G.L + (h / spanH) * (G.W - G.L - G.R);
    const muted = "var(--secondary-text-color)";
    const svg = svgEl("svg", { viewBox: `0 0 ${G.W} ${G.H}`, role: "img", "aria-label": this._view === "map" ? "Heat map of the value of a stored kWh by time and battery level" : "Value of a stored kWh along the expected battery path, with the buy and sell lines" }, host);
    const ticks = v.layout ? v.layout.ticks : [];
    ticks.forEach((t) => svgEl("text", { x: x(t.h), y: G.H - 12, "text-anchor": "middle", "font-size": 11, fill: muted }, svg, v2Hm(new Date(t.ms).toISOString())));
    const swatch = (css, t) => { const s = document.createElement("span"); const i = document.createElement("i"); i.className = "sw"; i.style.background = css; s.append(i, t); leg.appendChild(s); };
    const clock = (h) => v2Hm(new Date(t0 + h * HOUR_MS).toISOString());
    const buyAt = (h) => { const s = v.lines && v.lines.buy.find((b) => h >= b.a && h < b.b); return s ? s.p : null; };
    if (this._view === "map") {
      const y = (p) => G.T + (1 - p / 100) * (G.H - G.T - G.B);
      const heat = { max: v.scaleMax, dark: this._dark };
      const steps = v.layout ? v.layout.steps : [];
      const seen = new Set();
      const off = (c) => { const r = offScaleReason(c, steps, v.scaleMax); if (r) seen.add(r); return r; };
      v.grid.cells.forEach((c) => svgEl("rect", { x: x(c.a), y: y(c.hi), width: x(c.b) - x(c.a) + 0.5, height: y(c.lo) - y(c.hi) + 0.5, fill: off(c) === "floor" ? "var(--v2-warn)" : heatColour(c.value, heat).css }, svg));
      for (let p = 0; p <= 100; p += 25) svgEl("text", { x: G.L - 6, y: y(p) + 4, "text-anchor": "end", "font-size": 11, fill: muted }, svg, `${p}%`);
      if (v.layout && v.layout.mid.length) {
        const pts = v.layout.mid.map((p) => `${x(p.h)},${y(p.level)}`).join(" ");
        svgEl("polyline", { points: pts, fill: "none", stroke: "var(--card-background-color, #fff)", "stroke-width": 5, "stroke-opacity": 0.85 }, svg);
        svgEl("polyline", { points: pts, fill: "none", stroke: "var(--primary-text-color)", "stroke-width": 2 }, svg);
        svgEl("line", { x1: x(v.layout.nowH), x2: x(v.layout.nowH), y1: G.T, y2: G.H - G.B, stroke: "var(--primary-text-color)", "stroke-width": 1.2, "stroke-dasharray": "3 3" }, svg);
      }
      const cover = svgEl("rect", { x: G.L, y: G.T, width: G.W - G.L - G.R, height: G.H - G.T - G.B, fill: "transparent", style: "cursor:crosshair" }, svg);
      const point = (ev) => {
        const r = svg.getBoundingClientRect();
        if (!r.width) return;
        const px = ((ev.clientX - r.left) / r.width) * G.W, py = ((ev.clientY - r.top) / r.height) * G.H;
        const h = ((px - G.L) / (G.W - G.L - G.R)) * spanH, lvl = (1 - (py - G.T) / (G.H - G.T - G.B)) * 100;
        const cell = mapCellAt(v.grid, h, lvl);
        ro.textContent = mapReadoutText(cell, clock(h), cell ? buyAt(h) : null, cell ? offScaleReason(cell, steps, v.scaleMax) : null);
      };
      cover.addEventListener("pointermove", point); cover.addEventListener("pointerdown", point);
      [0, 10, 20, 30].forEach((p) => p <= v.scaleMax && swatch(heatColour(p, heat).css, `${p}p`));
      swatch(heatColour(v.scaleMax, heat).css, `${v.scaleMax}p+`);
      if (seen.has("floor")) swatch("var(--v2-warn)", "off the scale: the battery near its floor");
      if (seen.has("event")) swatch("var(--m-event)", "grid event (off the scale)");
      swatch("var(--primary-text-color)", "expected battery path");
      ro.textContent = mapReadoutText(null);
    } else {
      const max = v.scaleMax;
      const y = (p) => G.T + (1 - Math.min(p, max) / max) * (G.H - G.T - G.B);
      for (let p = 0; p <= max; p += max <= 50 ? 10 : 25) {
        svgEl("line", { x1: G.L, x2: G.W - G.R, y1: y(p), y2: y(p), stroke: "var(--divider-color)" }, svg);
        svgEl("text", { x: G.L - 6, y: y(p) + 4, "text-anchor": "end", "font-size": 11, fill: muted }, svg, `${p}p`);
      }
      const lines = v.lines || { buy: [], sell: [] };
      (v.layout ? v.layout.steps : []).filter((s) => s.event).forEach((s) => {
        svgEl("rect", { x: x(s.a), y: G.T, width: x(s.b) - x(s.a), height: G.H - G.T - G.B, fill: "var(--m-event)", "fill-opacity": 0.18 }, svg);
        svgEl("text", { x: x(s.a) + 3, y: G.T + 14, "font-size": 11, fill: "var(--primary-text-color)" }, svg, "grid event: off the scale");
      });
      lines.buy.forEach((s) => svgEl("line", { x1: x(s.a), x2: x(s.b), y1: y(s.p), y2: y(s.p), stroke: "var(--v2-price)", "stroke-width": 2, "stroke-dasharray": s.slot ? "5 4" : "none" }, svg));
      lines.sell.forEach((s) => svgEl("line", { x1: x(s.a), x2: x(s.b), y1: y(s.p), y2: y(s.p), stroke: "var(--m-export)", "stroke-width": 1.5, "stroke-dasharray": "2 3" }, svg));
      if (v.series.length > 1) svgEl("polyline", { points: v.series.map((p) => `${x(p.h)},${y(p.value)}`).join(" "), fill: "none", stroke: "var(--v2-battery)", "stroke-width": 2.5 }, svg);
      if (v.layout) svgEl("line", { x1: x(v.layout.nowH), x2: x(v.layout.nowH), y1: G.T, y2: G.H - G.B, stroke: "var(--primary-text-color)", "stroke-width": 1.2, "stroke-dasharray": "3 3" }, svg);
      swatch("var(--v2-battery)", "value of a stored kWh at the expected level");
      swatch("var(--v2-price)", lines.afterLosses ? "buy line (import price after charging losses)" : "import price");
      swatch("var(--m-export)", lines.afterLosses ? "sell line (export price after discharge losses)" : "export price");
      ro.textContent = "Where the blue line is above the orange one, buying is worth it; where it falls below, the charge stops. Where it is below the red line, selling pays.";
    }
  }
}

/* powerengine-v2-health-card: is engine v2 behaving? ---------------------------------------------------------------- */
class PowerEngineV2HealthCard extends PowerEngineV2Card {
  getCardSize() { return 7; }
  _ids() { return [V2_TRIGGERS, V2_DIAG, V2_SETTINGS]; }
  _render(states) {
    const v = healthCardView(states);
    if (v.kind !== "ok") { this._message("Engine v2 today", v.text); return; }
    const bars = v.bars.length ? v.bars.map((b) => `<div class="bar${b.warn ? " backstop" : ""}"><span>${escHtml(b.label)}</span><span class="track"><span class="fill" style="width:${b.pct}%"></span></span><span class="num">${b.n}</span></div>`).join("")
      : '<p class="muted">Nothing has been worked out again today.</p>';
    const weights = v.weights.length ? `<div><h3>Solar weights, learned${v.weightsStart ? ` (started ${v.weightsStart.join(" / ")})` : ""}</h3>
      <div class="wts"><span class="h"></span><span class="h">Low</span><span class="h">Middle</span><span class="h">High</span>${v.weights.map((r) => `<span class="h">${r.label}</span>${r.pct.map((p) => `<span class="num">${p}</span>`).join("")}`).join("")}</div>
      <p class="muted small">${v.weightDays ? `From ${v.weightDays} day${v.weightDays === 1 ? "" : "s"}. ` : ""}More weight on "low" means the sun has been coming in under the forecast, so the engine keeps a little more back.</p></div>` : "";
    const filter = v.filterText || v.filterGap !== null ? `<div><h3>Battery level filter</h3><p>${escHtml(v.filterText)}${v.filterGap !== null ? ` Largest gap between reading and filter today: <span class="num">${v.filterGap}</span> points.` : ""}</p></div>` : "";
    this.shadowRoot.innerHTML = `<style>${V2_CSS}
      .bars { display: flex; flex-direction: column; gap: 6px; }
      .bar { display: grid; grid-template-columns: 150px minmax(0, 1fr) 28px; gap: 8px; align-items: center; font-size: 13px; }
      .track { height: 10px; background: var(--secondary-background-color); border-radius: 5px; overflow: hidden; display: block; }
      .fill { height: 100%; background: var(--primary-color); border-radius: 5px; display: block; }
      .bar.backstop .fill { background: var(--v2-warn); }
      .wts { display: grid; grid-template-columns: 90px repeat(3, minmax(0, 1fr)); gap: 6px; font-size: 13px; align-items: center; }
      .wts .h { color: var(--secondary-text-color); font-size: 12px; }
      .recent { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 4px 10px; font-size: 13px; max-height: 320px; overflow-y: auto; align-content: start; }
      @media (max-width: 520px) { .bar { grid-template-columns: 110px minmax(0, 1fr) 28px; } }
    </style>
    <ha-card>
      ${previewBanner(v.preview)}
      <div class="head"><span class="title">Engine v2 today</span>${v.learning ? '<span class="chip muted">still learning</span>' : ""}</div>
      <div><h3>Values worked out${v.revalues === null ? "" : `: ${v.revalues} time${v.revalues === 1 ? "" : "s"}, because`}</h3><div class="bars">${bars}</div></div>
      <div class="figs">${v.figs.map((f) => `<div class="fig"><span class="k">${escHtml(f.k)}</span><span class="v${f.bad ? " bad" : f.k === "Flip-flops" && f.v !== "–" ? " good" : ""}">${escHtml(f.v)}</span></div>`).join("")}</div>
      ${v.comfort ? `<div><h3>${escHtml(v.comfort.title)}</h3><p>${escHtml(v.comfort.text)}</p></div>` : ""}
      ${weights}${filter}
      ${v.recent.length ? `<div><h3>Latest (newest first)</h3><div class="recent">${v.recent.map((r) => `<span class="num muted">${escHtml(r.at)}</span><span>${escHtml(r.text)}</span><span class="muted">${escHtml(r.effect)}</span>`).join("")}</div></div>` : ""}
    </ha-card>`;
  }
}

// ---- engine pages: icons, badge, v2 history, same-day comparison (docs/plans/engine-pages-and-comparison.md) ---------
// Custom icons for the two engine tabs: `pe:engine-v1` and `pe:engine-v2`. One 24x24 path each: an engine
// outline (intake on top, shaft and flywheel at the sides) with the digit cut out of the block. The digit is traced the
// opposite way round to the outline, so it is a hole under the default (non-zero) fill rule HA's ha-svg-icon uses.
// HA looks them up through window.customIcons; with this file not loaded a tab shows no icon, as for any custom icon.
const ENGINE_OUTLINE = "M6 3.5H12V5H10.5V7H14.5V5.5H17.5V7H19V10H23V17H19V20H4V17H1V10H4V7H7.5V5H6Z";
const ENGINE_ICONS = {
  "engine-v1": `${ENGINE_OUTLINE}M10.5 10.6L10.5 12.3L12.2 11.6L12.2 17.5L14 17.5L14 9.5L12.2 9.5Z`,
  "engine-v2": `${ENGINE_OUTLINE}M9.5 11.2L12.8 11.2L12.8 12.5L9.5 12.5L9.5 17.5L14.5 17.5L14.5 15.8L11.2 15.8L11.2 14.2L14.5 14.2L14.5 9.5L9.5 9.5Z`,
};
function engineIcon(name) { return ENGINE_ICONS[name] ? { path: ENGINE_ICONS[name] } : null; }
if (typeof window !== "undefined") {
  window.customIcons = window.customIcons || {};
  window.customIcons.pe = {
    getIcon: async (name) => engineIcon(name),
    getIconList: async () => Object.keys(ENGINE_ICONS).map((name) => ({ name })),
  };
  window.customIconsets = window.customIconsets || {};         // the older hook, for a Home Assistant that has only this one
  window.customIconsets.pe = async (name) => engineIcon(name);
}
/** HA's ha-icon looks an icon up once, when its `icon` is set. The dashboard's tabs are drawn before this file has loaded,
 *  so a `pe:` icon was looked up while the set was unknown: ha-icon then switched to its legacy mode (an iron-icon HA
 *  doesn't provide, so nothing is drawn) and never looks again. This finds those ha-icons (through the shadow roots),
 *  clears the legacy flag and sets the icon again so it is looked up anew. Returns how many it nudged. */
function refreshEngineIcons(root) {
  let n = 0;
  const walk = (node, depth) => {
    if (!node || depth > 40 || !node.querySelectorAll) return;
    node.querySelectorAll("*").forEach((el) => {
      if (el.localName === "ha-icon" && typeof el.icon === "string" && el.icon.startsWith("pe:")
          && engineIcon(el.icon.slice(3)) && (el._legacy || !el._path)) {
        const icon = el.icon;
        el._legacy = false;
        el.icon = "";
        el.icon = icon;
        n += 1;
      }
      if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
    });
  };
  walk(root || (typeof document !== "undefined" ? document : null), 0);
  return n;
}
let engineIconsTimer = null;
/** Nudge the engine icons now and a few times while the dashboard settles (cheap; at most every 2 s from cards). */
function scheduleEngineIconRefresh() {
  if (typeof window === "undefined" || typeof document === "undefined" || engineIconsTimer) return;
  [0, 700, 2000, 5000, 12000].forEach((ms, i, all) => setTimeout(() => {
    try { refreshEngineIcons(document); } catch (e) { /* never break the card for an icon */ }
    if (i === all.length - 1) engineIconsTimer = null;
  }, ms));
  engineIconsTimer = true;
}
if (typeof window !== "undefined" && typeof document !== "undefined") {
  scheduleEngineIconRefresh();
  window.addEventListener("location-changed", () => setTimeout(() => { try { refreshEngineIcons(document); } catch (e) { /* ignore */ } }, 300));
}

// ---- the Active / Paused / Passive badge at the top of each engine page ----
const PAUSE_SWITCH = "switch.pe_ctl_pause";
const BADGE_LINES = {
  active: "Sending commands to the inverter",
  paused: "Paused: nothing is sent to the inverter",
  passive: "Working out what it would do; nothing is sent",
  off: "Not running: preview is off",
  unknown: "PowerEngine's mode is not available yet",
};
/** What the badge on `engine`'s page says. `engine` is "v1" or "v2". Pure.
 *  Chosen engine + Active (not paused) -> Active; + Active but paused -> Paused; anything else -> Passive.
 *  kind: "active" | "paused" | "passive" | "unknown"; `line` is the one-sentence meaning. */
function engineBadge(states, engine) {
  const st = states || {};
  const eng = engine === "v2" ? "v2" : "v1";
  const chosen = v2Engine(st) || "v1";                       // an app that doesn't say has only engine v1
  const op = st[MODE_SENSOR] && st[MODE_SENSOR].state;
  const pause = st[PAUSE_SWITCH] && st[PAUSE_SWITCH].state === "on";
  const label = (kind) => ({ active: "Active", paused: "Paused", passive: "Passive", unknown: "Unknown" }[kind]);
  const e = st[ENGINE_SENSOR];
  const prof = e && e.attributes && typeof e.attributes.profile === "string" ? e.attributes.profile : "";
  const profile = eng === "v2" && chosen === "v2" ? prof : "";      // the settings profile engine v2 runs on, when it is the engine in use
  const make = (kind, line) => ({ engine: eng, kind, label: label(kind), line: line || BADGE_LINES[kind], chosen, profile });
  if (chosen !== eng) {
    if (eng === "v2" && !v2Preview(st)) return make("passive", BADGE_LINES.off);
    return make("passive");
  }
  if (op === "paused") return make("paused");
  if (op === "active") return make(pause ? "paused" : "active");
  if (op === "passive") return make("passive");
  return make("unknown");
}

class PowerEngineEngineBadgeCard extends PowerEngineV2Card {
  setConfig(config) {
    scheduleEngineIconRefresh();
    super.setConfig(config);
    this._engine = (config && config.engine) === "v2" ? "v2" : "v1";
  }
  getCardSize() { return 1; }
  getGridOptions() { return { columns: "full", rows: "auto" }; }   // the line wraps on a phone: as tall as it needs
  _ids() { return [MODE_SENSOR, PAUSE_SWITCH, V2_MODE, ENGINE_SENSOR]; }
  _render(states) {
    const b = engineBadge(states, this._engine);
    this.shadowRoot.innerHTML = `<style>${V2_CSS}
      ha-card { flex-direction: row; align-items: center; gap: 12px; flex-wrap: wrap; padding: 12px 16px; }
      .badge-chip { font-size: 14px; font-weight: 600; padding: 4px 14px; border-radius: 999px; white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; }
      .badge-chip::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
      .badge-chip.active { background: rgba(67,160,71,.18); color: var(--v2-good); }
      .badge-chip.paused { background: rgba(255,167,38,.2); color: var(--v2-warn); }
      .badge-chip.passive, .badge-chip.unknown { background: var(--secondary-background-color); color: var(--secondary-text-color); }
      .eng { font-size: 16px; font-weight: 500; }
    </style>
    <ha-card><span class="eng">Engine ${this._engine}${b.profile ? ` · ${escHtml(b.profile)}` : ""}</span><span class="badge-chip ${b.kind}" role="status">${escHtml(b.label)}</span><span class="muted">${escHtml(b.line)}</span></ha-card>`;
  }
}

// ---- engine v2 history: one day of what v2 did (sensor.pe_v2_history) ----
const V2_HISTORY_SENSOR = "sensor.pe_v2_history";
const V2_HISTORY_DAY_EVENT = "pe_v2_history_day";
const V2_FLOWS = "sensor.pe_v2_flows";                 // the day's grid and car at the time they happened (newer apps)
const V2_HISTORY_NONE = "Engine v2's history has not been recorded yet.";
const V2_HISTORY_HINT = "Move over the chart, or tap it, to read the values at that time.";
/** What the timeline sensor expects from `nowMs` on, in milliseconds (the history chart draws it dimmed, to the right of now):
 *  {from, to, bands, steps, mid, low, high, value, sun}; `sun` (null without one) holds mid/low/high/house as {ms, kw} points. Null when there is no usable timeline. Pure. */
function v2Forecast(tl, nowMs) {
  if (!tl || typeof tl !== "object") return null;
  const L = timelineLayout(tl, { now: nowMs });
  const ms = (hr) => L.t0 + hr * HOUR_MS;
  const bands = L.bands.filter((b) => b.state !== "past").map((b) => ({ mode: b.mode, a: b.startMs, b: b.endMs, reason: b.reason, until: b.until, levelStart: b.levelStart, levelEnd: b.levelEnd }));
  const steps = L.steps.map((q) => ({ a: ms(q.a), b: ms(q.b), importP: q.importP, exportP: q.exportP, slot: q.slot, slotProb: q.slotProb, event: q.event, free: q.free, estimated: q.estimated }))
    .filter((q) => q.b > nowMs);
  const line = (pts, key) => pts.map((q) => ({ ms: ms(q.h), y: q[key] })).filter((q) => q.ms >= nowMs - 15 * 60000);
  const kwLine = (pts) => (pts || []).map((q) => ({ ms: ms(q.h), kw: q.kw }));
  const sun = L.sun ? { mid: kwLine(L.sun.mid), low: kwLine(L.sun.low), high: kwLine(L.sun.high), house: kwLine(L.sun.house) } : null;
  const out = { from: nowMs, to: Math.min(L.t1, nowMs + FORECAST_HOURS * HOUR_MS), bands, steps, mid: line(L.mid, "level"), low: line(L.low, "level"), high: line(L.high, "level"), value: line(L.pathValue, "value"), sun };
  return bands.length || steps.length || out.mid.length ? out : null;
}
/** The date (YYYY-MM-DD, this browser's day) the forecast reaches, or "" without one. */
function v2ForecastLastDay(fc) {
  if (!fc || !Number.isFinite(fc.to)) return "";
  const d = new Date(fc.to - 1);
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
const PICK_SETTLE_MS = 700;      // how long the choosing must stop before the app is asked for a day
const PICK_WAIT_MS = 20000;      // how long to wait for it before showing whatever is published
/** The days still owed after the published day changed to `published`: the app answers in the order asked. Pure. */
function pickAnswered(asked, published) {
  const list = asked || [], i = list.indexOf(published);
  return i < 0 ? list : list.slice(i + 1);
}
/** Is the chosen day `pending` ({day, sent, at}) still on its way? Yes until it has been asked for, is the day published and nothing
 *  asked for earlier is still to come; no after PICK_WAIT_MS. Pure. */
function pickWaiting(pending, asked, published, nowMs) {
  if (!pending) return false;
  if (!pending.sent) return true;
  if (nowMs - pending.at >= PICK_WAIT_MS) return false;
  return published !== pending.day || (asked || []).length > 0;
}
/** The day-picker call for the v2 history: the same rules as the plan history's (a date inside earliest to latest). */
function v2HistoryDayPayload(value, earliest, latest) {
  return historyDayPayload(value, earliest, latest, V2_HISTORY_DAY_EVENT);
}
/** Split points {h, y} at nulls into runs of at least one point. */
function runsOf(points) {
  const out = []; let cur = [];
  points.forEach((p) => { if (p.y === null) { if (cur.length) out.push(cur); cur = []; } else cur.push(p); });
  if (cur.length) out.push(cur);
  return out;
}
/** Everything the history card draws, from the attributes of sensor.pe_v2_history. kind: "none" | "empty" | "ok".
 *  Hours are from the start of the first half-hour. Pure. */
function v2HistoryView(attrs, nowMs, opts) {
  const o = opts || {};
  const a = attrs && typeof attrs === "object" ? attrs : null;
  if (!a) return { kind: "none", text: V2_HISTORY_NONE };
  const floor = toNumber(o.floor) !== null && o.floor > 0 && o.floor < 60 ? toNumber(o.floor) : 0;     // the battery's own lowest level: the scale starts there
  const date = typeof a.date === "string" ? a.date : "";
  const raw = (Array.isArray(a.series) ? a.series : []).filter((p) => p && v2Ms(p.t) !== null).sort((p, q) => v2Ms(p.t) - v2Ms(q.t));
  const base = { date, earliest: a.earliest || "", latest: a.latest || "", note: a.note ? String(a.note) : "" };
  // today and the days to come also show what the timeline expects, to the right of now, so the chart spans the whole day
  const dayB = (() => { if (!ISO_DAY.test(date)) return null; const [y, m, d] = date.split("-").map(Number); return { a: new Date(y, m - 1, d).getTime(), b: new Date(y, m - 1, d + 1).getTime() }; })();
  const fcOn = !!(o.forecast && dayB && date >= (a.latest || date) && o.forecast.to > dayB.a && o.forecast.from < dayB.b);
  if (!raw.length && !fcOn) return Object.assign(base, { kind: "empty", text: date ? `Engine v2 has no record for ${date}.` : V2_HISTORY_NONE, bands: [], changes: [] });
  const t0 = fcOn ? dayB.a : v2Ms(raw[0].t);
  const gaps = raw.slice(1).map((p, i) => v2Ms(p.t) - v2Ms(raw[i].t)).filter((g) => g > 0);
  const stepMs = gaps.length ? Math.min(...gaps) : 30 * 60000;
  const h = (ms) => (ms - t0) / HOUR_MS;
  // today runs on to the end of what the timeline covers, as the plan chart does; a coming day is just that day
  const endMs = fcOn ? (date === a.latest ? Math.max(dayB.b, o.forecast.to) : dayB.b) : null;
  const spanH = fcOn ? (endMs - dayB.a) / HOUR_MS : h(v2Ms(raw[raw.length - 1].t) + stepMs);
  const sentOf = (p) => p.sent !== false;
  const bandsRaw = raw.map((p) => ({ mode: p.mode || "none", a: h(v2Ms(p.t)), b: h(v2Ms(p.t) + stepMs), preview: !sentOf(p) }));
  // the day as it ran, to the second, when the app publishes it (`runs`); else the mode that ran longest in each half-hour
  const ranTo = a.runs_until && v2Ms(a.runs_until) !== null ? v2Ms(a.runs_until)
    : (Number.isFinite(nowMs) ? nowMs : (() => { const done = raw.filter((p) => p.mode); return done.length ? v2Ms(done[done.length - 1].t) + stepMs : null; })());
  const runs = runRows(a.runs, ranTo === null ? null : Math.min(ranTo, t0 + spanH * HOUR_MS));
  const exact = runs.length > 0;
  const bandsFrom = exact ? runs.map((r) => ({ mode: r.mode, a: Math.max(0, h(r.a)), b: h(r.b), preview: r.preview })) : bandsRaw;
  const bands = [];
  bandsFrom.forEach((b) => {
    const last = bands[bands.length - 1];
    if (last && last.mode === b.mode && last.preview === b.preview && Math.abs(last.b - b.a) < 1e-6) last.b = b.b; else bands.push(Object.assign({}, b));
  });
  const pts = (key) => raw.map((p) => ({ h: h(v2Ms(p.t) + stepMs), y: toNumber(p[key]) }));     // level and value are at the half-hour's end
  // the level as it ran: also where each run began, so a change inside a half-hour sits where it happened
  const levelPts = pts("level").concat(exact ? runs.filter((r) => r.level !== null).map((r) => ({ h: h(r.a), y: r.level })) : []).sort((p, q) => p.h - q.h);
  const stepPts = (key) => raw.map((p) => ({ a: h(v2Ms(p.t)), b: h(v2Ms(p.t) + stepMs), y: toNumber(p[key]), slot: p.slot === true })).filter((s) => s.y !== null);
  const sentCount = raw.filter(sentOf).length;
  const control = !raw.length ? "forecast" : a.in_control === "v1" || a.in_control === "v2" || a.in_control === "mixed" ? a.in_control : (sentCount === 0 ? "v1" : sentCount === raw.length ? "v2" : "mixed");
  const profile = typeof a.profile === "string" ? a.profile : "";
  const previewOnly = raw.length > 0 && sentCount === 0;
  const partlyPreview = sentCount > 0 && sentCount < raw.length;
  const changes = (Array.isArray(a.changes) ? a.changes : []).filter((c) => c && v2Ms(c.at) !== null).sort((a, b) => v2Ms(b.at) - v2Ms(a.at)).map((c) => ({
    at: v2Hm(c.at), mode: v2Mode(c.mode).name, modeKey: c.mode || "none", reason: c.reason ? String(c.reason) : "",
  }));
  const priceMax = Math.max(10, Math.ceil(Math.max(0, ...stepPts("import_p").map((s) => s.y), ...stepPts("export_p").map((s) => s.y), ...stepPts("buy_p").map((s) => s.y), ...stepPts("sell_p").map((s) => s.y), ...pts("value_p").map((p) => p.y || 0),
    ...(fcOn ? o.forecast.steps.map((q) => Math.max(q.importP || 0, q.exportP || 0)).concat(o.forecast.value.map((q) => Math.min(q.y || 0, 60))) : [])) / 5) * 5);
  const energy = raw.map((p) => ({ a: h(v2Ms(p.t)), b: h(v2Ms(p.t) + stepMs), inK: toNumber(p.grid_in), outK: toNumber(p.grid_out), car: toNumber(p.car) }))
    .filter((e) => e.inK !== null || e.outK !== null || e.car !== null);
  const energyMax = Math.max(1, Math.ceil(Math.max(0, ...energy.map((e) => Math.max(e.inK || 0, e.outK || 0, e.car || 0))) * 2) / 2);
  const replans = (Array.isArray(a.replans) ? a.replans : []).map(v2Ms).filter((m) => m !== null && m >= t0 && m <= t0 + spanH * HOUR_MS).map(h);
  const valueVals = pts("value_p").filter((p) => p.y !== null).map((p) => p.y);
  // what the timeline expects from now on, in hours from the left edge and inside this day
  const nowInDay = fcOn && Number.isFinite(nowMs) && nowMs >= dayB.a && nowMs < dayB.b && date === a.latest;
  const nowH = nowInDay ? h(nowMs) : null;
  const fromH = nowInDay ? nowH : 0;
  const fcClip = (x) => ({ a: Math.max(fromH, h(x.a)), b: Math.min(spanH, h(x.b)) });
  const sunClip = (arr) => {                         // points come in pairs (a step's start and end): keep the part inside, still in pairs
    const out = [];
    for (let i = 0; i + 1 < (arr || []).length; i += 2) {
      const a0 = h(arr[i].ms), b0 = h(arr[i + 1].ms), kw = arr[i].kw;
      if (kw === null || b0 <= fromH + 1e-9 || a0 >= spanH - 1e-9) continue;
      out.push({ h: Math.max(a0, fromH), kw }, { h: Math.min(b0, spanH), kw });
    }
    return out;
  };
  const fcLine = (arr) => (arr || []).map((q) => ({ h: h(q.ms), y: q.y })).filter((q) => q.y !== null && q.h >= fromH - 0.26 && q.h <= spanH + 1e-9);
  const forecast = fcOn ? {
    bands: o.forecast.bands.map((b) => Object.assign({}, b, fcClip(b))).filter((b) => b.b > b.a),
    steps: o.forecast.steps.map((q) => Object.assign({}, q, fcClip(q))).filter((q) => q.b > q.a),
    mid: fcLine(o.forecast.mid), low: fcLine(o.forecast.low), high: fcLine(o.forecast.high), value: fcLine(o.forecast.value),
    sun: o.forecast.sun ? { mid: sunClip(o.forecast.sun.mid), low: sunClip(o.forecast.sun.low), high: sunClip(o.forecast.sun.high), house: sunClip(o.forecast.sun.house) } : null,
  } : null;
  const flowsRaw = o.flows && o.flows.date === date && Array.isArray(o.flows.m) && v2Ms(o.flows.start) !== null ? o.flows : null;
  const flows = flowsRaw ? flowsRaw.m.map((m, i) => {
    const w = (toNumber(flowsRaw.bucket) || 5) * 60000;
    return { a: h(v2Ms(flowsRaw.start) + m * 60000), b: h(v2Ms(flowsRaw.start) + m * 60000 + w), inK: toNumber((flowsRaw.imp || [])[i]) || 0, outK: toNumber((flowsRaw.exp || [])[i]) || 0, car: toNumber((flowsRaw.car || [])[i]) || 0 };
  }) : null;
  const flowKw = (key) => flowsRaw && Array.isArray(flowsRaw[key]) ? flows.map((e, i) => ({ a: e.a, b: e.b, kw: (toNumber(flowsRaw[key][i]) || 0) * 2 })) : null;
  const sunActual = flowKw("sun"), houseActual = flowKw("house");
  const sunTop = Math.max(0, ...(sunActual || []).map((e) => e.kw), ...(houseActual || []).map((e) => e.kw),
    ...(forecast && forecast.sun ? forecast.sun.high.concat(forecast.sun.mid, forecast.sun.house).map((q) => q.kw) : []));
  const sunMax = Math.max(1, Math.ceil(sunTop * 2) / 2);
  const hasSun = sunTop > 0;
  const flowMax = flows ? Math.max(1, Math.ceil(Math.max(0, ...flows.map((e) => Math.max(e.inK, e.outK, e.car))) * 2) / 2) : 0;
  return Object.assign(base, {
    kind: "ok", t0, spanH, stepMs, floor, viewH: nowH === null ? 0 : Math.max(0, nowH - VIEW_PAST_HOURS), bands, previewOnly, partlyPreview, control, profile, forecast, nowH, flows, flowMax,
    sunActual, houseActual, sunMax, hasSun, dayEndH: fcOn ? h(dayB.b) : null,
    banner: !raw.length ? "Forecast: what engine v2 expects from its current plan. Nothing has happened on this day yet."
      : previewOnly ? "Preview only: engine v1 was in control on this day, so nothing was sent to the inverter. The modes below are what engine v2 would have chosen."
      : partlyPreview ? "Control changed during the day: the dimmed bands are where engine v2 was only previewing." : "",
    level: runsOf(levelPts), exact, value: runsOf(pts("value_p")),
    importSteps: stepPts("import_p"), exportSteps: stepPts("export_p"), priceMax, buySteps: stepPts("buy_p"), sellSteps: stepPts("sell_p"),
    energy, energyMax: flows ? Math.max(energyMax, flowMax) : energyMax, replans,
    valueMax: valueVals.length ? Math.max(...valueVals) : 0,
    changes, ticks: (() => {
      const out = []; const d = new Date(t0); d.setMinutes(0, 0, 0);
      while (d.getTime() < t0 || d.getHours() % 3 !== 0) d.setTime(d.getTime() + HOUR_MS);
      for (let t = d.getTime(); t <= t0 + spanH * HOUR_MS + 1; t += 3 * HOUR_MS) out.push({ h: h(t), ms: t, day: t > t0 + 1 && new Date(t).getHours() === 0 });
      return out;
    })(),
  });
}

/** The figures to draw where the cursor meets the combined chart's lines: [{key, y, text, colour}], for the lines shown. `q` is
 *  v2HistoryProbe's answer; `scale` gives pixels for battery % (yL), pence (yP) and kW (yK). Pure. */
function chartLabels(v, q, hidden, scale) {
  const out = [], hid = hidden || new Set();
  if (!v || !q) return out;
  const add = (key, y, text, colour) => { if (!hid.has(key)) out.push({ key, y, text, colour }); };
  const has = (n) => n !== null && n !== undefined;
  const kw = (n) => `${n.toFixed(1)} kW`;
  if (has(q.battery)) add("battery", scale.yL(q.battery), `${Math.round(q.battery)}%${has(q.low) && has(q.high) ? ` (${Math.round(q.low)}–${Math.round(q.high)})` : ""}`, "var(--v2-battery)");
  if (has(q.importP)) add("imp", scale.yP(q.importP), `import ${q.importP.toFixed(1)}p`, "var(--v2-price)");
  if (has(q.value)) add("value", scale.yP(q.value), `value ${q.value.toFixed(1)}p`, "var(--v2-good)");
  if (q.grid) add("energy", scale.yK(q.grid.kw), q.grid.kind === "quiet" ? "grid 0" : `${q.grid.kind} ${kw(q.grid.kw)}`, q.grid.kind === "export" ? "var(--m-export)" : "var(--v2-price)");
  if (q.car) add("car", scale.yK(q.car), `car ${kw(q.car)}`, "var(--primary-text-color)");
  if (has(q.sun)) add("sun", scale.yK(q.sun), `sun ${kw(q.sun)}${has(q.sunLow) && has(q.sunHigh) ? ` (${q.sunLow.toFixed(1)}–${q.sunHigh.toFixed(1)})` : ""}`, "var(--v2-sun)");
  if (has(q.house)) add("house", scale.yK(q.house), `house ${kw(q.house)}`, "var(--v2-house)");
  return out;
}
/** Where to put labels wanted at `ys` so that none overlap: at least `gap` apart, inside min..max where there is room, in the order
 *  of the heights asked for. Returns the places in the same order as `ys`. Pure. */
function spreadLabels(ys, gap, min, max) {
  const order = ys.map((y, i) => i).sort((a, b) => ys[a] - ys[b]);
  const out = new Array(ys.length);
  let last = -Infinity;
  order.forEach((i) => { out[i] = Math.max(ys[i], min, last + gap); last = out[i]; });
  let limit = max;
  for (let n = order.length - 1; n >= 0; n--) { const i = order[n]; out[i] = Math.min(out[i], limit); limit = out[i] - gap; }
  return out;
}
/** The numbers at `hour` for the labels drawn where the cursor meets each line: {future, battery, low, high, importP, value,
 *  grid ({kind: "import"|"export"|"quiet", kw}), car, sun, sunLow, sunHigh, house}; each null when there is none. Pure. */
function v2HistoryProbe(v, hour) {
  if (!v || v.kind !== "ok" || !Number.isFinite(hour) || hour < 0 || hour > v.spanH) return null;
  const future = v.nowH !== null && v.nowH !== undefined && hour >= v.nowH;
  const fc = v.forecast;
  const pts = (arr) => (arr || []).map((q) => ({ h: q.h, level: q.y }));
  const ran = levelAtHour(pts([].concat(...(v.level || []))), hour);
  const planned = future && fc ? levelAtHour(pts(fc.mid), hour) : null;
  const out = { future, battery: planned !== null ? planned : ran, low: null, high: null, importP: null, value: null, grid: null, car: null, sun: null, sunLow: null, sunHigh: null, house: null };
  if (planned !== null) { out.low = levelAtHour(pts(fc.low), hour); out.high = levelAtHour(pts(fc.high), hour); }
  const step = v.importSteps.find((q) => hour >= q.a && hour < q.b) || (fc ? fc.steps.find((q) => hour >= q.a && hour < q.b) : null);
  if (step) out.importP = step.importP !== undefined ? step.importP : step.y;
  const vals = future && fc ? fc.value : [].concat(...(v.value || [])).map((q) => ({ h: q.h, y: q.y }));
  const near = vals.length ? vals.reduce((m, q) => (Math.abs(q.h - hour) < Math.abs(m.h - hour) ? q : m)) : null;
  if (near && Math.abs(near.h - hour) <= 1) out.value = near.y;
  const flow = v.flows ? v.flows.find((e) => hour >= e.a && hour < e.b) : null;
  const e = flow || v.energy.find((q) => hour >= q.a && hour < q.b);
  if (e && !(future && !flow)) {
    const kwOf = (k) => k * 2;                               // kWh per half-hour -> kW
    const inK = e.inK || 0, outK = e.outK || 0;
    out.grid = inK > 0 ? { kind: "import", kw: kwOf(inK) } : outK > 0 ? { kind: "export", kw: kwOf(outK) } : { kind: "quiet", kw: 0 };
    if (e.car) out.car = kwOf(e.car);
  }
  const stepAt = (arr) => (arr || []).find((q) => hour >= q.a && hour < q.b);
  if (future && fc && fc.sun) {
    const at = (arr) => { for (let i = 0; i + 1 < (arr || []).length; i += 2) if (hour >= arr[i].h - 1e-9 && hour <= arr[i + 1].h + 1e-9) return arr[i].kw; return null; };
    out.sun = at(fc.sun.mid); out.sunLow = at(fc.sun.low); out.sunHigh = at(fc.sun.high); out.house = at(fc.sun.house);
  } else if (!future) {
    const sa = stepAt(v.sunActual), ha = stepAt(v.houseActual);
    out.sun = sa ? sa.kw : null; out.house = ha ? ha.kw : null;
  }
  return out;
}

/** What the history chart says at `hour` (hours from its left edge), for the readout under it: lines, the first being the time.
 *  `clock(hour)` gives "HH:MM". Pure. */
function v2HistoryReadout(v, hour, clock) {
  if (!v || v.kind !== "ok" || !Number.isFinite(hour) || hour < 0 || hour > v.spanH) return [];
  const future = v.nowH !== null && v.nowH !== undefined && hour >= v.nowH;
  const lines = [`${clock(hour)}${future ? " (expected)" : v.nowH !== null && v.nowH !== undefined ? " (happened)" : ""}`];
  const ran = v.bands.find((b) => hour >= b.a && hour < b.b);
  const plan = (v.forecast ? v.forecast.bands : []).find((b) => hour >= b.a && hour < b.b);
  const band = future ? (plan || ran) : (ran || plan);
  if (band) {
    const isPlan = band === plan && band !== ran;
    lines.push(`${v2Mode(band.mode).name} (${isPlan ? "expected" : "happened"}${band.preview ? ", only previewed" : ""}, ${clock(band.a)} to ${clock(band.b)})`);
    if (isPlan && band.until) lines.push(`Until: ${band.until}`);
    if (isPlan && band.reason) lines.push(band.reason);
  }
  const pts = (runs) => [].concat(...(runs || [])).map((q) => ({ h: q.h, level: q.y }));
  const ranLevel = levelAtHour(pts(v.level), hour);
  const planMid = v.forecast ? v.forecast.mid.map((q) => ({ h: q.h, level: q.y })) : [];
  const planLevel = future ? levelAtHour(planMid, hour) : null;
  if (planLevel !== null) {
    const lo = levelAtHour(v.forecast.low.map((q) => ({ h: q.h, level: q.y })), hour), hi = levelAtHour(v.forecast.high.map((q) => ({ h: q.h, level: q.y })), hour);
    lines.push(`Battery: ${v2Pct(planLevel)}${lo !== null && hi !== null ? ` (likely ${v2Pct(lo)} to ${v2Pct(hi)})` : ""}`);
  } else if (ranLevel !== null) lines.push(`Battery: ${v2Pct(ranLevel)}`);
  const step = (v.importSteps.find((q) => hour >= q.a && hour < q.b)) || (v.forecast ? v.forecast.steps.find((q) => hour >= q.a && hour < q.b) : null);
  if (step) {
    const imp = step.importP !== undefined ? step.importP : step.y;
    const tag = step.event ? ", grid event" : step.free ? ", free power" : step.slot ? ", smart slot" : step.estimated ? ", estimated" : "";
    lines.push(`Import price: ${v2P(imp, 2)}${tag}`);
  }
  const ex = v.exportSteps.find((q) => hour >= q.a && hour < q.b) || (v.forecast ? v.forecast.steps.find((q) => hour >= q.a && hour < q.b) : null);
  const exportP = ex ? (ex.exportP !== undefined ? ex.exportP : ex.y) : null;
  if (exportP !== null && exportP !== undefined) lines.push(`Export price: ${v2P(exportP, 2)}`);
  const vals = (future && v.forecast ? v.forecast.value : [].concat(...(v.value || [])).map((q) => ({ h: q.h, y: q.y })));
  const near = vals.length ? vals.reduce((m, q) => (Math.abs(q.h - hour) < Math.abs(m.h - hour) ? q : m)) : null;
  if (near && Math.abs(near.h - hour) <= 1) lines.push(`Value of a stored kWh: ${v2P(near.y, 1)}${future ? " (expected)" : ""}`);
  const kw = (k) => `${(Math.round(k * 20) / 10).toFixed(1)} kW`;           // kWh per half-hour at that power -> kW
  const kwAt = (pts) => { for (let i = 0; i + 1 < (pts || []).length; i += 2) if (hour >= pts[i].h - 1e-9 && hour <= pts[i + 1].h + 1e-9) return pts[i].kw; return null; };   // points come in pairs: a step's start and end
  const fs = future && v.forecast ? v.forecast.sun : null;
  if (fs) {
    const sm = kwAt(fs.mid), sl = kwAt(fs.low), sh = kwAt(fs.high), hs = kwAt(fs.house);
    const k1 = (x) => `${x.toFixed(1)} kW`;
    if (sm !== null) lines.push(`Sun expected: ${k1(sm)}${sl !== null && sh !== null ? ` (${k1(sl)} to ${k1(sh)})` : ""}`);
    if (hs !== null) lines.push(`House use expected: ${k1(hs)}`);
  } else if (!future) {
    const at = (arr) => (arr || []).find((e) => hour >= e.a && hour < e.b);
    const sa = at(v.sunActual), ha = at(v.houseActual);
    if (sa) lines.push(`Sun: ${sa.kw.toFixed(1)} kW`);
    if (ha) lines.push(`House: ${ha.kw.toFixed(1)} kW`);
  }
  const flow = v.flows ? v.flows.find((e) => hour >= e.a && hour < e.b) : null;
  if (flow) {
    lines.push(flow.inK > 0 ? `Grid: importing ${kw(flow.inK)}` : flow.outK > 0 ? `Grid: exporting ${kw(flow.outK)}` : "Grid: quiet");
    if (flow.car > 0) lines.push(`Car: charging at ${kw(flow.car)}`);
  } else {
    const e = v.energy.find((q) => hour >= q.a && hour < q.b);
    if (e) {
      lines.push(`Grid in this half-hour: ${e.inK === null ? "–" : `${e.inK.toFixed(2)} kWh in`}${e.outK ? `, ${e.outK.toFixed(2)} kWh out` : ""}`);
      if (e.car) lines.push(`Car in this half-hour: ${e.car.toFixed(2)} kWh`);
    }
  }
  return lines;
}

class PowerEngineV2HistoryCard extends PowerEngineV2Card {
  setConfig(config) {
    super.setConfig(Object.assign({ entity: V2_HISTORY_SENSOR }, config || {}));
    this._built = false;
  }
  getCardSize() { return 9; }
  _ids() { return [(this._config && this._config.entity) || V2_HISTORY_SENSOR, V2_TIMELINE, V2_FLOWS]; }
  _entity() { return (this._config && this._config.entity) || V2_HISTORY_SENSOR; }
  _attrs(states) { return v2Attrs(states, this._entity()); }
  // the line for now moves between the app's publishes: redraw once a minute
  connectedCallback() {
    if (!this._timer && typeof setInterval !== "undefined") this._timer = setInterval(() => this._draw(), 60000);
    if (!this._resize && typeof ResizeObserver !== "undefined") {              // a box built before it had a width, or a new width: draw again
      this._resize = new ResizeObserver(() => {
        const w = Math.round(this.clientWidth || 0);
        if (!w || (!this._stale && Math.abs(w - (this._drawnWidth || 0)) < 3)) return;
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => this._draw(), 150);
      });
      this._resize.observe(this);
    }
  }
  disconnectedCallback() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    clearTimeout(this._resizeTimer); clearTimeout(this._idleTimer); clearTimeout(this._waitTimer);
    if (this._resize) { this._resize.disconnect(); this._resize = null; }
  }
  /** Is the person's finger on the chart, or is it still scrolling? A redraw replaces the scroll box, which would cancel the gesture,
   *  so one that arrives meanwhile waits until they let go (as the plan chart does). */
  _busy() { return (!!this._touching && Date.now() - (this._touchAt || 0) < 10000) || Date.now() - (this._lastScrollAt || 0) < 700; }
  _armIdle() {
    clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      if (this._busy()) { this._armIdle(); return; }
      if (this._pendingDraw) this._draw();
    }, 800);
  }
  /** The day to draw: what the app published, or (for a day after today, which it has no record of) that day with no
   *  records, drawn from the timeline's forecast alone. Also the last day the forecast reaches, for the arrows. */
  _model(states) {
    const base = this._attrs(states);
    const tl = v2Attrs(states, V2_TIMELINE);
    const fc = v2Forecast(tl, Date.now());
    this._lastDay = v2ForecastLastDay(fc);
    let attrs = base;
    if (base && this._local && base.latest && this._local > base.latest && this._lastDay && this._local <= this._lastDay) {
      attrs = Object.assign({}, base, { date: this._local, series: [], runs: [], runs_until: null, changes: [], replans: [] });
    } else this._local = null;
    return { attrs, base, fc, flows: v2Attrs(states, V2_FLOWS), floor: tl ? toNumber(tl.floor_soc) : null };
  }
  /** The last day the arrows and the date box reach: the forecast's, when it reaches past today. */
  _latest(a) { return this._lastDay && a.latest && this._lastDay > a.latest ? this._lastDay : a.latest; }
  _admin() { return !!(this._hass && this._hass.user && this._hass.user.is_admin); }
  _draw() {
    const focus = this.shadowRoot && this.shadowRoot.activeElement;
    if (focus && focus.tagName === "INPUT" && focus.type === "date") {      // don't close the date box, unless the day asked for has arrived
      const a = this._hass && this._attrs(this._hass.states || {});
      if (!(this._pending && this._pending.sent && a && a.date === this._pending.day)) return;
      focus.blur();
    }
    if (this._busy()) { this._pendingDraw = true; this._armIdle(); return; }
    this._pendingDraw = false;
    super._draw();
  }
  _day(a) {
    if (this._local) return this._local;
    return this._pending ? this._pending.day : (a || {}).date;
  }
  /** A day chosen with the arrows or the date box. The app is asked only once the choosing has stopped, so stepping back several days
   *  (or a date box that reports every wheel turn or digit) asks for the last one only. */
  _pick(value) {
    const a = this._attrs((this._hass || {}).states) || {};
    if (a.latest && this._lastDay && ISO_DAY.test(value || "") && value > a.latest && value <= this._lastDay) {   // a coming day: nothing to ask the app for
      clearTimeout(this._sendTimer); this._pending = null;
      this._local = value; this._sig = null; this._draw();
      return;
    }
    this._local = null;
    const note = this.shadowRoot.querySelector(".pick-note");
    if (!v2HistoryDayPayload(value, a.earliest, a.latest)) { if (note) note.textContent = "That day isn't available."; return; }
    this._pending = { day: value, sent: false, at: Date.now() };
    this._sig = null; this._draw();
    clearTimeout(this._sendTimer);
    this._sendTimer = setTimeout(() => this._send(), PICK_SETTLE_MS);
  }
  async _send() {
    const pending = this._pending;
    if (!pending) return;
    const a = this._attrs((this._hass || {}).states) || {};
    const asked = this._asked || (this._asked = []);
    pending.sent = true; pending.at = Date.now();
    if (a.date !== pending.day || asked.length) asked.push(pending.day);
    clearTimeout(this._waitTimer);
    this._waitTimer = setTimeout(() => { this._sig = null; this._draw(); }, PICK_WAIT_MS + 200);
    this._sig = null; this._draw();
    try { await this._hass.callWS(v2HistoryDayPayload(pending.day, a.earliest, a.latest)); }
    catch (err) {
      this._pending = null; this._asked = []; this._sig = null; this._draw();
      const n = this.shadowRoot.querySelector(".pick-note"); if (n) n.textContent = `Couldn't change the day (${err && err.message ? err.message : err}).`;
    }
  }
  /** True while the chosen day is still on its way: the chart stays as it is rather than showing days asked for before it. */
  _waiting(published) {
    if (published !== this._published) { this._asked = pickAnswered(this._asked, published); this._published = published; }
    if (!this._pending) return false;
    if (pickWaiting(this._pending, this._asked, published, Date.now())) return true;
    this._pending = null; this._asked = [];
    return false;
  }
  _showWaiting(a) {
    const root = this.shadowRoot, input = root.querySelector(".picker input");
    this._pickAttrs = a;
    const day = this._pending.day, latest = this._latest(a);
    if (root.activeElement !== input) input.value = day;
    root.querySelector(".prev").disabled = !this._admin() || !shiftHistoryDay(day, -1, a.earliest, latest);
    root.querySelector(".next").disabled = !this._admin() || !shiftHistoryDay(day, 1, a.earliest, latest);
    root.querySelector(".pick-note").textContent = `Loading ${compareDayLabel(day)}…`;
    const box = root.querySelector(".hbox"); if (box) box.style.opacity = "0.45";
  }
  _pickerHtml(a) {
    const admin = this._admin();
    const day = this._day(a) || "";
    const latest = this._latest(a);
    const prev = shiftHistoryDay(day, -1, a.earliest, latest), next = shiftHistoryDay(day, 1, a.earliest, latest);
    const why = admin ? "" : "Only an admin user can change the day here";
    return `<div class="picker"><button class="prev" type="button" aria-label="Previous day" ${!admin || !prev ? "disabled" : ""} title="${escHtml(why || "Previous day")}">&#8249;</button>
      <input type="date" aria-label="Day" value="${escHtml(day)}" min="${escHtml(a.earliest || "")}" max="${escHtml(latest || "")}" ${admin ? "" : "disabled"} title="${escHtml(why || "Show this day")}">
      <button class="next" type="button" aria-label="Next day" ${!admin || !next ? "disabled" : ""} title="${escHtml(why || "Next day")}">&#8250;</button><span class="muted small pick-note"></span></div>`;
  }
  _wirePicker(a) {
    const root = this.shadowRoot;
    const input = root.querySelector(".picker input");
    if (!input) return;
    input.addEventListener("change", (ev) => this._pick(ev.target.value));
    this._pickAttrs = a;
    // worked out at the press: the card is not rebuilt between quick presses
    const step = (delta) => { const now = this._pickAttrs, n = shiftHistoryDay(this._day(now), delta, now.earliest, this._latest(now)); if (n) this._pick(n); };
    root.querySelector(".prev").addEventListener("click", () => step(-1));
    root.querySelector(".next").addEventListener("click", () => step(1));
  }
  _render(states) {
    const m = this._model(states);
    const attrs = m.attrs;
    if (this._waiting((m.base || {}).date) && this.shadowRoot.querySelector(".picker input")) { this._showWaiting(m.base || {}); return; }
    const v = v2HistoryView(attrs, Date.now(), { forecast: m.fc, flows: m.flows, floor: m.floor });
    this._v = v;
    const css = `<style>${V2_CSS}
      .readout { font-size: 13px; min-height: 1.5em; margin: 0; color: var(--secondary-text-color); }
      .picker { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .picker input, .picker button { font: inherit; color: var(--primary-text-color); background: var(--card-background-color); border: 1px solid var(--divider-color); border-radius: 6px; }
      .picker input { padding: 6px 8px; }
      .picker button { min-width: 44px; min-height: 44px; padding: 6px 10px; font-size: 1.2em; line-height: 1; cursor: pointer; }
      .picker input { min-height: 44px; }
      .picker button:disabled, .picker input:disabled { opacity: .45; cursor: default; }
      .changes { display: grid; grid-template-columns: auto auto minmax(0, 1fr); gap: 4px 12px; font-size: 13px; align-items: baseline; max-height: 320px; overflow-y: auto; }
      .changes .mode { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
      .hbox { display: grid; grid-template-columns: 44px minmax(0, 1fr) 40px; align-items: start; min-width: 0; }
      .hbox svg { display: block; }
      .hscroll { overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; min-width: 0; }
      details summary { cursor: pointer; font-size: 13px; line-height: 32px; color: var(--secondary-text-color); }
      .keys .key { justify-content: flex-start; gap: 6px; margin-top: 8px; }
      .keys .key label { border: 1px solid var(--divider-color); border-radius: 999px; padding: 2px 9px; }
      .changes-box .changes { margin-top: 8px; }
      .replan { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
      .replan button { font: inherit; font-size: 13px; font-weight: 500; border: 1px solid var(--primary-color); background: none; color: var(--primary-color); padding: 6px 14px; border-radius: 8px; cursor: pointer; }
      .replan button[disabled] { opacity: .5; cursor: default; }
      @media (max-width: 520px) { .changes { grid-template-columns: auto minmax(0, 1fr); } .changes .num { grid-column: 1 / -1; margin-top: 4px; } }
    </style>`;
    if (v.kind === "none") { this._message("Engine v2 history", v.text); return; }
    // read where the person has the chart now, from the live box, before it is replaced
    if (this._hDate !== v.date) { this._hUser = false; this._hLeftMs = null; this._hGeom = null; }
    const prevBox = this.shadowRoot.getElementById("h-scroll");
    const intent = prevBox ? scrollIntent({ placed: prevBox._placed === true, laidOut: prevBox.clientWidth > 0, scrollLeft: prevBox.scrollLeft }, this._hGeom) : null;
    if (intent) { this._hUser = intent.user; this._hLeftMs = intent.leftMs; }
    this._hDate = v.date;
    this._stale = false;
    const legend = (items) => items.map(([c, t]) => `<span><i class="sw" style="background:${c}"></i>${escHtml(t)}</span>`).join("");
    const modesUsed = Array.from(new Set(v.bands.map((b) => b.mode).concat(v.forecast ? v.forecast.bands.map((b) => b.mode) : [])));
    const hid = this._hidden("history");
    // the tick boxes start folded away on a narrow screen; after that they stay as the person left them
    const width = this.clientWidth || (typeof window !== "undefined" && window.innerWidth) || 0;
    const keysOpen = this._keysOpen === undefined ? !(width > 0 && width < CHART_COMPACT_BELOW_PX) : this._keysOpen;
    const off = COMBINED_KEYS.filter((k) => hid.has(k)).length;
    const today = v.kind === "ok" && v.nowH !== null && v.nowH !== undefined;      // re-planning and the plan's cost belong to today
    const plan = today ? planCardView(states, Date.now()) : null;
    const cost = plan && plan.kind === "ok" && plan.cost ? plan.cost : "";
    const rp = replanStatus(this._replanAsk, (states[V2_TIMELINE] || {}).state, Date.now());
    if (rp.busy) { clearTimeout(this._replanTimer); this._replanTimer = setTimeout(() => this._draw(), REPLAN_WAIT_MS + 500); }
    this.shadowRoot.innerHTML = `${css}<ha-card>
      <div class="head"><span class="title">Engine v2 timeline${v.date ? ` · ${escHtml(v.date)}` : ""}</span>${v.kind === "ok" ? `<span class="chip${v.control === "v2" ? "" : " muted"}">${v.control === "v2" ? `Engine v2 in control${v.profile ? ` · ${escHtml(v.profile)}` : ""}` : v.control === "forecast" ? "Forecast" : v.control === "v1" ? "Preview" : "Control changed"}</span>` : ""}</div>
      ${this._pickerHtml(attrs || {})}
      ${v.kind === "empty" ? `<p class="muted">${escHtml(v.text)}</p>` : `${v.banner ? `<p class="preview-line" role="note">${escHtml(v.banner)}</p>` : ""}
      <details class="keys"${keysOpen ? " open" : ""}><summary>Lines to show${off ? ` · ${off} off` : ""}</summary>${chartKeyHtml(COMBINED_KEYS, hid)}</details>
      <div class="hbox" id="hist"><svg id="h-axl" aria-hidden="true"></svg><div class="hscroll" id="h-scroll"><div id="h-plot"></div></div><svg id="h-axr" aria-hidden="true"></svg></div>
      <p class="readout" id="hread" aria-live="polite">${escHtml(V2_HISTORY_HINT)}</p>
      ${today ? `<div class="replan"><button id="replan" type="button" ${rp.busy ? "disabled" : ""}>Re-plan now</button><span class="muted small" id="replan-s" aria-live="polite">${escHtml(rp.text)}</span></div>` : ""}
      <div class="legend">${legend(modesUsed.map((k) => [`var(${v2Mode(k).colour})`, v2Mode(k).name]))}<span>Solid: as it ran · dashed: expected (shaded: likely range)</span></div>
      ${cost ? `<p class="muted small">${escHtml(cost)}.</p>` : ""}
      ${v.partlyPreview || v.previewOnly ? '<p class="muted small">Dimmed bands: engine v2 was only previewing, nothing was sent.</p>' : ""}
      ${v.changes.length ? `<details class="changes-box"${this._changesOpen ? " open" : ""}><summary>Mode changes (newest first)</summary><div class="changes">${v.changes.map((c) => `<span class="num muted">${escHtml(c.at)}</span><span class="mode"><i class="sw" style="background:var(${v2Mode(c.modeKey).colour})"></i>${escHtml(c.mode)}</span><span>${escHtml(c.reason)}</span>`).join("")}</div></details>` : '<p class="muted small">No mode changes recorded for this day.</p>'}
      ${v.note ? `<p class="muted small">${escHtml(v.note)}</p>` : ""}`}
    </ha-card>`;
    [["details.keys", "_keysOpen"], ["details.changes-box", "_changesOpen"]].forEach(([sel, key]) => {
      const box = this.shadowRoot.querySelector(sel), sum = box && box.querySelector("summary");
      if (sum) sum.addEventListener("click", () => { this[key] = !box.open; });
    });
    const rb = this.shadowRoot.getElementById("replan");
    if (rb) rb.addEventListener("click", () => this._replan(states));
    this._wirePicker(attrs || {});
    this._wireKey("history");
    if (v.kind === "ok") this._whenLaidOut(() => this._drawChart(this.shadowRoot.getElementById("h-plot"), v), "h-scroll");
  }
  /** One chart in pixels: the mode bar, then battery level (left scale) and prices and value (right scale) in one plot, with grid, car,
   *  sun and house power in a strip underneath on the same hours. As wide as its hours need (the hours in view fill the box, what came
   *  before lies to the left, reached by scrolling), with the scales fixed either side. */
  _drawChart(host, v) {
    const G = { T: 10, bandH: 26, mainH: 230, gap: 12, stripH: 105 };
    const root = this.shadowRoot, scroller = root.getElementById("h-scroll"), axl = root.getElementById("h-axl"), axr = root.getElementById("h-axr");
    const boxW = Math.max(260, scroller.clientWidth || 620);
    const pph = Math.max(boxW, TIMELINE_MIN_W) / Math.max(1, v.spanH - v.viewH);       // pixels per hour; never so tight the hour labels collide (a phone scrolls)
    const plotW = Math.max(boxW, v.spanH * pph);
    this._drawnWidth = Math.round(this.clientWidth || 0);
    const topY = G.T + G.bandH + 22, mainB = topY + G.mainH, stripTop = mainB + G.gap, base = stripTop + G.stripH, H = base + 32;
    const hid = this._hidden("history");
    const svg = svgEl("svg", { width: plotW, height: H, viewBox: `0 0 ${plotW} ${H}`, role: "img", "aria-label": "Engine v2's modes, battery level, prices, the value of a stored kWh, and grid, sun and house power over the day" }, host);
    axl.setAttribute("width", 44); axl.setAttribute("height", H); axr.setAttribute("width", 40); axr.setAttribute("height", H);
    const energy = v.flows && v.flows.length ? v.flows : v.energy;                    // kWh per half-hour: twice that is kW
    const kwMax = Math.max(1, v.sunMax, Math.ceil(Math.max(0, ...energy.map((e) => Math.max(e.inK || 0, e.outK || 0, e.car || 0))) * 2));
    const x = (hr) => hr * pph;
    const yL = (p) => topY + (1 - p / 100) * G.mainH;
    const yP = (p) => topY + (1 - Math.min(p, v.priceMax) / v.priceMax) * G.mainH;
    const yK = (k) => base - (Math.min(k, kwMax) / kwMax) * G.stripH;
    const muted = "var(--secondary-text-color)";
    if (v.nowH !== null && v.nowH !== undefined) svgEl("rect", { x: 0, y: topY, width: Math.max(0, x(v.nowH)), height: base - topY, fill: "var(--primary-text-color)", "fill-opacity": 0.035 }, svg);
    [[svg, plotW], [axl, 44], [axr, 40]].forEach(([t, w]) => {
      svgEl("rect", { x: 0, y: stripTop, width: w, height: G.stripH, fill: "var(--primary-text-color)", "fill-opacity": 0.045 }, t);
      svgEl("line", { x1: 0, x2: w, y1: base, y2: base, stroke: muted, "stroke-opacity": 0.55 }, t);
    });
    for (let p = 0; p <= 100; p += 25) {
      svgEl("line", { x1: 0, x2: plotW, y1: yL(p), y2: yL(p), stroke: "var(--divider-color)" }, svg);
      svgEl("text", { x: 38, y: yL(p) + 4, "text-anchor": "end", "font-size": 11, fill: muted }, axl, `${p}%`);
    }
    for (let p = 0; p <= v.priceMax; p += v.priceMax <= 20 ? 5 : 10) svgEl("text", { x: 6, y: yP(p) + 4, "font-size": 11, fill: "var(--v2-price)" }, axr, `${p}p`);
    svgEl("text", { x: 38, y: stripTop + 11, "text-anchor": "end", "font-size": 11, fill: muted }, axl, `${kwMax} kW`);
    svgEl("text", { x: 38, y: base + 4, "text-anchor": "end", "font-size": 11, fill: muted }, axl, "0");
    v.ticks.forEach((t) => {
      const label = v2Hm(new Date(t.ms).toISOString());
      if (x(t.h) > 14 && x(t.h) < plotW - 14) svgEl("text", { x: x(t.h), y: H - 12, "text-anchor": "middle", "font-size": 11, fill: muted }, svg, t.day ? `${new Date(t.ms).toLocaleDateString("en-GB", { weekday: "short" })} ${label}` : label);
      svgEl("line", { x1: x(t.h), x2: x(t.h), y1: topY, y2: base, stroke: "var(--divider-color)", "stroke-opacity": 0.5 }, svg);
    });
    v.bands.forEach((b) => {
      const col = `var(${v2Mode(b.mode).colour})`;
      svgEl("rect", { x: x(b.a), y: G.T, width: Math.max(0, x(b.b) - x(b.a) - 1), height: G.bandH, rx: 4, fill: col, "fill-opacity": b.preview ? 0.4 : 1 }, svg);
      const label = bandLabel({ mode: b.mode, until: "" }, x(b.b) - x(b.a)) + (b.preview && x(b.b) - x(b.a) > 120 ? " · Preview" : "");
      if (label) svgEl("text", { x: x(b.a) + 6, y: G.T + 17, "font-size": 11.5, "font-weight": 500, fill: b.preview ? "var(--primary-text-color)" : "#fff" }, svg, label);
    });
    const fcl = v.forecast;
    (fcl ? fcl.bands : []).forEach((b) => {                // what the plan expects: paler, with a dashed edge, and what ends it where there is room
      const col = `var(${v2Mode(b.mode).colour})`, w = x(b.b) - x(b.a);
      svgEl("rect", { x: x(b.a), y: G.T, width: Math.max(0, w - 1), height: G.bandH, rx: 4, fill: col, "fill-opacity": 0.3, stroke: col, "stroke-dasharray": "4 3" }, svg);
      const full = bandLabel(b, w), label = full.length * 6.5 + 10 <= w ? full : bandLabel({ mode: b.mode, until: "" }, w);
      if (label) svgEl("text", { x: x(b.a) + 6, y: G.T + 17, "font-size": 11.5, "font-weight": 500, fill: "var(--primary-text-color)" }, svg, label);
    });
    const poly = (pts, f) => pts.map((p) => `${x(p.h)},${f(p.y !== undefined ? p.y : p.kw)}`).join(" ");
    const line = (runs, f, attrs) => runs.forEach((r) => {
      if (r.length > 1) svgEl("polyline", Object.assign({ points: poly(r, f), fill: "none" }, attrs), svg);
      else if (r.length) svgEl("circle", { cx: x(r[0].h), cy: f(r[0].y), r: 2.5, fill: attrs.stroke }, svg);
    });
    // ---- the strip: power in kW, as it happened and then as expected
    const bar = (a, b, k, col, op) => svgEl("rect", { x: x(a), y: yK(k), width: Math.max(1, x(b) - x(a) - 1), height: base - yK(k), fill: col, "fill-opacity": op }, svg);
    const fs = fcl ? fcl.sun : null;
    if (!hid.has("sun")) {
      (v.sunActual || []).forEach((e) => { if (e.kw > 0) bar(e.a, e.b, e.kw, "var(--v2-sun)", 0.4); });
      if (fs && fs.mid.length) {
        if (fs.high.length && fs.low.length) svgEl("polygon", { points: fs.high.map((p) => `${x(p.h)},${yK(p.kw)}`).concat(fs.low.slice().reverse().map((p) => `${x(p.h)},${yK(p.kw)}`)).join(" "), fill: "var(--v2-sun)", "fill-opacity": 0.18 }, svg);
        svgEl("polygon", { points: `${x(fs.mid[0].h)},${base} ${poly(fs.mid, yK)} ${x(fs.mid[fs.mid.length - 1].h)},${base}`, fill: "var(--v2-sun)", "fill-opacity": 0.2 }, svg);
        svgEl("polyline", { points: poly(fs.mid, yK), fill: "none", stroke: "var(--v2-sun)", "stroke-width": 1.5, "stroke-dasharray": "4 3" }, svg);
      }
    }
    energy.forEach((e) => {                              // grid import and export as narrow bars; the car outlined (it is part of the load)
      const inset = (e.b - e.a) * 0.2;
      if (!hid.has("energy")) {
        if (e.inK) bar(e.a + inset, e.b - inset, e.inK * 2, "var(--v2-price)", 0.65);
        if (e.outK) bar(e.a + inset, e.b - inset, e.outK * 2, "var(--m-export)", 0.65);
      }
      if (e.car && !hid.has("car")) svgEl("rect", { x: x(e.a) + 0.5, y: yK(e.car * 2), width: Math.max(1, x(e.b) - x(e.a) - 1), height: base - yK(e.car * 2), fill: "var(--primary-text-color)", "fill-opacity": 0.14, stroke: "var(--primary-text-color)", "stroke-opacity": 0.55 }, svg);
    });
    if (!hid.has("house")) {
      const runs = []; let cur = null;
      (v.houseActual || []).forEach((e) => { if (cur && Math.abs(cur[cur.length - 1].b - e.a) < 1e-6) cur.push(e); else { cur = [e]; runs.push(cur); } });
      runs.forEach((r) => svgEl("polyline", { points: r.map((e) => `${x(e.a)},${yK(e.kw)} ${x(e.b)},${yK(e.kw)}`).join(" "), fill: "none", stroke: "var(--v2-house)", "stroke-width": 1.7 }, svg));
      if (fs && fs.house.length) svgEl("polyline", { points: poly(fs.house, yK), fill: "none", stroke: "var(--v2-house)", "stroke-width": 1.7, "stroke-dasharray": "4 3" }, svg);
    }
    // ---- the main plot: prices and value (pence), then the battery on top
    const steps = (list, key, col, attrs) => list.forEach((s) => { if (s[key] !== null && s[key] !== undefined) svgEl("line", Object.assign({ x1: x(s.a), x2: x(s.b), y1: yP(s[key]), y2: yP(s[key]), stroke: col }, attrs(s)), svg); });
    if (!hid.has("imp")) {
      steps(v.importSteps, "y", "var(--v2-price)", (s) => ({ "stroke-width": 2, "stroke-dasharray": s.slot ? "5 3" : "none" }));      // a smart slot stays dashed once it has run
      steps(fcl ? fcl.steps : [], "importP", "var(--v2-price)", (q) => ({ "stroke-width": 2, "stroke-opacity": 0.7, "stroke-dasharray": q.slot || q.estimated ? "5 3" : "none" }));
    }
    if (!hid.has("exp")) {
      steps(v.exportSteps, "y", "var(--m-export)", () => ({ "stroke-width": 1.5, "stroke-dasharray": "2 3" }));
      steps(fcl ? fcl.steps : [], "exportP", "var(--m-export)", () => ({ "stroke-width": 1.5, "stroke-opacity": 0.7, "stroke-dasharray": "2 3" }));
    }
    const dotted = () => ({ "stroke-width": 1.3, "stroke-opacity": 0.7, "stroke-dasharray": "1 3" });
    if (!hid.has("buy")) steps(v.buySteps, "y", "var(--v2-buy)", dotted);
    if (!hid.has("sell")) steps(v.sellSteps, "y", "var(--v2-sell)", dotted);
    if (!hid.has("value")) {
      line(v.value, yP, { stroke: "var(--v2-good)", "stroke-width": 2.2 });
      if (fcl && fcl.value.length) line([fcl.value], yP, { stroke: "var(--v2-good)", "stroke-width": 2.2, "stroke-dasharray": "6 3", "stroke-opacity": 0.8 });
    }
    if (!hid.has("battery")) {
      if (fcl && fcl.low.length > 1 && fcl.high.length > 1) {   // the likely range from now on
        const edge = fcl.high.map((p) => `${x(p.h)},${yL(p.y)}`).concat(fcl.low.slice().reverse().map((p) => `${x(p.h)},${yL(p.y)}`)).join(" ");
        svgEl("polygon", { points: edge, fill: "var(--v2-battery)", "fill-opacity": 0.14 }, svg);
      }
      if (fcl && fcl.mid.length) line([fcl.mid], yL, { stroke: "var(--v2-battery)", "stroke-width": 3, "stroke-dasharray": "6 4" });
      line(v.level, yL, { stroke: "var(--v2-battery)", "stroke-width": 3 });
    }
    if (v.floor) {
      svgEl("line", { x1: 0, x2: plotW, y1: yL(v.floor), y2: yL(v.floor), stroke: "var(--m-export)", "stroke-opacity": 0.8, "stroke-dasharray": "2 5" }, svg);
      svgEl("text", { x: plotW - 4, y: yL(v.floor) - 4, "text-anchor": "end", "font-size": 11, fill: "var(--m-export)" }, svg, `hard floor ${v.floor}%`);
    }
    if (v.dayEndH !== null && v.dayEndH < v.spanH - 0.01) {                 // today runs on into tomorrow: mark midnight
      svgEl("line", { x1: x(v.dayEndH), x2: x(v.dayEndH), y1: topY, y2: base, stroke: "var(--secondary-text-color)", "stroke-width": 1.2, "stroke-opacity": 0.6, "stroke-dasharray": "2 4" }, svg);
    }
    if (!hid.has("replan")) v.replans.forEach((rh) => svgEl("line", { x1: x(rh), x2: x(rh), y1: base + 1, y2: base + 8, stroke: "var(--primary-text-color)", "stroke-width": 1.5, "stroke-opacity": 0.7 }, svg));
    if (v.nowH !== null && v.nowH !== undefined) {         // the present moment
      svgEl("line", { x1: x(v.nowH), x2: x(v.nowH), y1: G.T, y2: base, stroke: "var(--error-color, #e53935)", "stroke-width": 1.5 }, svg);
      svgEl("text", { x: x(v.nowH), y: H - 1, "text-anchor": "middle", "font-size": 11, fill: "var(--error-color, #e53935)" }, svg, "Now");
    }
    // ---- the cursor: a figure where it meets each line shown
    const cursor = svgEl("line", { x1: 0, x2: 0, y1: G.T, y2: base, stroke: "var(--primary-text-color)", "stroke-width": 1, "stroke-opacity": 0.6, visibility: "hidden", "pointer-events": "none" }, svg);
    const clock = (hr) => v2Hm(new Date(v.t0 + hr * HOUR_MS).toISOString());
    const read = this.shadowRoot.getElementById("hread");
    const probeG = svgEl("g", { "pointer-events": "none" }, svg);
    const paint = (hr) => {
      cursor.setAttribute("x1", x(hr)); cursor.setAttribute("x2", x(hr)); cursor.setAttribute("visibility", "visible");
      while (probeG.firstChild) probeG.removeChild(probeG.firstChild);
      const lines = v2HistoryReadout(v, hr, clock);
      const upTo = lines.findIndex((t) => t.startsWith("Battery:"));             // the time, the mode, what ends it and why; the numbers float on the chart
      if (read && lines.length) read.textContent = lines.slice(0, upTo > 0 ? upTo : 2).join(" · ");
      const q = v2HistoryProbe(v, hr), px = x(hr);
      if (!q) return;
      const time = clock(hr), tw = time.length * 6.4 + 10;
      svgEl("rect", { x: Math.min(Math.max(px - tw / 2, 0), plotW - tw), y: topY - 18, width: tw, height: 14, rx: 4, fill: "var(--primary-text-color)" }, probeG);
      svgEl("text", { x: Math.min(Math.max(px, tw / 2), plotW - tw / 2), y: topY - 8, "text-anchor": "middle", "font-size": 10.5, "font-weight": 600, fill: "var(--card-background-color)" }, probeG, time);
      const labels = chartLabels(v, q, hid, { yL, yP, yK });
      const placed = spreadLabels(labels.map((l) => l.y), 17, topY + 4, base - 2);
      labels.forEach((l, i) => {
        const w = l.text.length * 6.4 + 10, ty = placed[i];
        const left = px - scroller.scrollLeft > boxW - w - 14, bx = left ? px - 10 - w : px + 10;     // flip at the right edge of what is on screen
        svgEl("line", { x1: px, y1: l.y, x2: left ? bx + w : bx, y2: ty, stroke: l.colour, "stroke-opacity": 0.7 }, probeG);
        svgEl("circle", { cx: px, cy: l.y, r: 3.5, fill: l.colour, stroke: "var(--card-background-color)", "stroke-width": 1 }, probeG);
        svgEl("rect", { x: bx, y: ty - 8, width: w, height: 15.5, rx: 4, fill: "var(--card-background-color)", "fill-opacity": 0.92, stroke: l.colour, "stroke-opacity": 0.8 }, probeG);
        svgEl("text", { x: bx + 5, y: ty + 3.5, "font-size": 11, "font-weight": 600, fill: l.colour }, probeG, l.text);
      });
    };
    const at = (ev) => {
      const r = svg.getBoundingClientRect();
      if (!r.width) return;
      const hr = (((ev.clientX - r.left) / r.width) * plotW) / pph;
      if (hr < 0 || hr > v.spanH) return;
      this._sel = { hour: hr, date: v.date };
      paint(hr);
    };
    svg.addEventListener("pointermove", at);
    svg.addEventListener("pointerdown", at);
    this._placeScroll(scroller, v, pph, plotW, boxW);
    if (this._sel && this._sel.date === v.date) paint(this._sel.hour);          // a redraw keeps the time you picked
  }
  /** Where the scroll box opens: on the default view (VIEW_PAST_HOURS before now, or the start of a past day) until the person scrolls;
   *  after that where they left it, kept by the time at its left edge so a redraw does not move it. */
  _placeScroll(scroller, v, pph, plotW, boxW) {
    const maxPx = Math.max(0, plotW - boxW), defPx = Math.min(maxPx, v.viewH * pph);
    let px = defPx;
    if (this._hUser && this._hLeftMs !== null && this._hLeftMs !== undefined) px = Math.min(maxPx, Math.max(0, ((this._hLeftMs - v.t0) / HOUR_MS) * pph));
    this._hGeom = { t0: v.t0, pph, defPx };
    const laidOut = scroller.clientWidth > 0;
    scroller.scrollLeft = px;
    scroller._placed = laidOut && Math.abs(scroller.scrollLeft - px) < 2;      // a box with no width ignores the position: that is not the person's choice
    this._hSetPx = scroller.scrollLeft;
    if (!laidOut) this._stale = true;
    scroller.addEventListener("scroll", () => {
      if (!scroller.isConnected || scroller !== this.shadowRoot.getElementById("h-scroll")) return;
      if (Math.abs(scroller.scrollLeft - this._hSetPx) < 2) return;           // our own placing
      this._lastScrollAt = Date.now();
      this._hSetPx = scroller.scrollLeft;
      this._hLeftMs = v.t0 + (scroller.scrollLeft / pph) * HOUR_MS;
      this._hUser = Math.abs(scroller.scrollLeft - defPx) > 8;
      this._armIdle();
    });
    scroller.addEventListener("touchstart", () => { this._touching = true; this._touchAt = Date.now(); }, { passive: true });
    const lift = () => { this._touching = false; this._lastScrollAt = Date.now(); this._armIdle(); };
    scroller.addEventListener("touchend", lift, { passive: true });
    scroller.addEventListener("touchcancel", lift, { passive: true });
  }
}

// ---- engines compared, same day (sensor.pe_cost_engines) ----
const ENGINE_COMPARE_SENSOR = "sensor.pe_cost_engines";
const COMPARE_RECHECK_EVENT = "pe_compare_recheck", COMPARE_RECHECK_RESULT = "pe_compare_recheck_result";
const COMPARE_WAITING = "Waiting for the first comparison. Each night PowerEngine replays yesterday with both engines, using the forecasts as they were. It needs one full day of forecast records first, so the first result comes the morning after the first full day of records.";
const COMPARE_OFF = "The same-day comparison is switched off (the Engine comparison switch on the Configuration page).";
const COMPARE_REASONS = { no_snapshot: "no forecast record yet", incomplete: "records incomplete", failed: "replay failed" };
function gbp(n, signed) {
  const v = toNumber(n);
  if (v === null) return "–";
  const r = Math.round(Math.abs(v) * 100) / 100;
  const sign = v < -0.005 ? "−" : signed && v > 0.005 ? "+" : "";
  return `${sign}£${r.toFixed(2)}`;
}
function compareDayLabel(date) {
  if (typeof date !== "string" || !ISO_DAY.test(date)) return String(date || "");
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}
function approxNote(d) {
  // Why a compared day is only approximate: part-measured half-hours scaled up, or the repeated hour of a 25-hour day.
  const parts = [];
  if (toNumber(d.scaled)) parts.push(`${toNumber(d.scaled)} part-measured half-hour${toNumber(d.scaled) === 1 ? "" : "s"} scaled up`);
  if (d.note) parts.push(String(d.note));
  return parts.join("; ");
}
function whyView(w) {
  // The opened day: why engine v2 fell short of the best possible (the app's `why`), or null for a day compared before
  // breakdowns were kept.
  if (!w || typeof w !== "object" || !Array.isArray(w.parts)) return null;
  return {
    lines: Array.isArray(w.lines) ? w.lines.map(String) : [],
    parts: w.parts.map((p) => ({ label: String(p.label || p.key || ""), v2: gbp(p.v2), bound: gbp(p.bound), gap: gbp(p.gap, true), gapN: toNumber(p.gap) })),
    end: toNumber(w.end) === null ? null : gbp(w.end, true),
    gap: gbp(w.gap),
  };
}
/** The compare view cut to the page's period: only the days in it, totals worked out again from them. The
 *  comparison covers the last 7 days only, so a longer period says so. Pure. */
function compareScoped(view, range) {
  const rows = view.rows.filter((r) => inRange(r.date, range));
  const ok = rows.filter((r) => r.ok && r.n && r.n.v1 !== null && r.n.v2 !== null);
  const sum = (k) => ok.reduce((a, r) => a + (r.n[k] || 0), 0);
  const totals = ok.length ? { days: ok.length, v1: gbp(sum("v1")), v2: gbp(sum("v2")), bound: gbp(sum("bound")), diff: gbp(sum("v2") - sum("v1"), true), best: compareBest(sum("v1"), sum("v2")) } : null;
  let note = "";
  if (!range.rows.length) note = "No days in this period yet.";
  else if (!rows.length) note = "The comparison covers the last 7 days, and none of them are in this period.";
  else if (view.rows.some((r) => !inRange(r.date, range)) || range.rows.length > view.rows.length) note = `Showing the compared days in this period (the comparison covers the last 7 days).`;
  return { view: Object.assign({}, view, { rows, totals }), note };
}
function compareBest(v1, v2) {
  const a = toNumber(v1), b = toNumber(v2);
  if (a === null || b === null) return null;
  return Math.abs(a - b) < 0.01 ? "tie" : a > b ? "v1" : "v2";
}
function calibrationLine(c) {
  const n = toNumber((c || {}).days), diff = toNumber((c || {}).mean_abs_diff), pct = toNumber((c || {}).mean_abs_pct);
  if (!c || !n || diff === null) return "No day yet where one engine was in control all day and its replay could be checked against the metered cost.";
  const size = diff >= 1 ? gbp(diff) : `${Math.round(diff * 100)}p`;
  return `On ${n === 1 ? "the day" : `${n} days`} engine ${c.engine === "v2" ? "v2" : "v1"} was in control, its replay came within ${size}${pct === null ? "" : ` (${Math.round(pct * 10) / 10}%)`} of the metered cost${n === 1 ? "" : ", on average"}.`;
}
/** The table the compare card draws, from the sensor's attributes (and its state: ok, waiting, running, off, error).
 *  kind: "none" | "off" | "waiting" | "error" | "ok". Pure. */
function engineCompareView(attrs, state) {
  const a = attrs && typeof attrs === "object" ? attrs : null;
  if (!a && !state) return { kind: "none", text: "The engine comparison has not published anything yet." };
  const x = a || {};
  const days = Array.isArray(x.days) ? x.days.filter((d) => d && typeof d.date === "string") : [];
  const lastRun = x.last_run && typeof x.last_run === "object" ? x.last_run : null;
  const common = { note: x.note ? String(x.note) : "", running: state === "running", lastRun: lastRun && lastRun.at ? `Last run: ${lastRun.day || ""}${lastRun.status ? `, ${lastRun.status}` : ""}${lastRun.took_s ? ` (${Math.round(lastRun.took_s / 60)} min)` : ""}`.replace(/^Last run: ,/, "Last run:") : "" };
  if (state === "off") return Object.assign(common, { kind: "off", text: COMPARE_OFF });
  const rows = days.map((d) => {
    const ok = d.status === "ok" || (d.status === undefined && d.v1 !== undefined && d.v1 !== null);
    const best = ok ? (d.best === "v1" || d.best === "v2" || d.best === "tie" ? d.best : compareBest(d.v1, d.v2)) : null;
    const diff = toNumber(d.diff) !== null ? toNumber(d.diff) : (toNumber(d.v1) !== null && toNumber(d.v2) !== null ? toNumber(d.v2) - toNumber(d.v1) : null);
    const control = d.in_control === "v1" || d.in_control === "v2" || d.in_control === "mixed" ? d.in_control : "";
    const c = d.calib && typeof d.calib === "object" ? d.calib : null;
    return {
      date: d.date, label: compareDayLabel(d.date), ok, best, status: d.status || "",
      approx: ok ? approxNote(d) : "",
      why: ok ? whyView(d.why) : null,
      reason: ok ? "" : (d.reason ? String(d.reason) : COMPARE_REASONS[d.status] || "not compared"),
      n: ok ? { v1: toNumber(d.v1), v2: toNumber(d.v2), bound: toNumber(d.bound) } : null,
      v1: gbp(d.v1), v2: gbp(d.v2), bound: gbp(d.bound), diff: diff === null ? "–" : gbp(diff, true), diffN: diff,
      control, controlText: control ? `${control === "mixed" ? "mixed" : `engine ${control}`}${control === "v2" && typeof d.profile === "string" && d.profile ? ` · ${d.profile}` : ""}${d.live === false ? " (passive)" : ""}` : "–",
      calib: c && toNumber(c.diff) !== null ? `Engine ${c.engine}'s replay against the metered cost: ${gbp(c.diff, true)}${toNumber(c.diff_pct) === null ? "" : ` (${Math.round(toNumber(c.diff_pct) * 10) / 10}%)`}` : "",
    };
  });
  const compared = rows.filter((r) => r.ok);
  if (!compared.length) {
    if (state === "error") return Object.assign(common, { kind: "error", text: `The last comparison failed${lastRun && lastRun.message ? `: ${lastRun.message}` : "."}`, rows });
    return Object.assign(common, { kind: "waiting", text: COMPARE_WAITING, rows });
  }
  const t = x.totals && typeof x.totals === "object" ? x.totals : null;
  const totals = t ? { days: toNumber(t.days) || compared.length, v1: gbp(t.v1), v2: gbp(t.v2), bound: gbp(t.bound), diff: gbp(t.diff, true), best: compareBest(t.v1, t.v2) } : null;
  return Object.assign(common, { kind: "ok", rows, totals, calibration: calibrationLine(x.calib), problem: state === "error" && lastRun && lastRun.message ? `The last run failed: ${lastRun.message}` : "" });
}

class PowerEngineEngineCompareCard extends PowerEngineV2Card {
  /** "Compare this day again": ask the app (admins only: HA's fire_event needs admin); its answer comes back as an event. */
  async _recheck(day, states) {
    this._recheckMsg = "Asking…";
    this._render(states);
    try {
      await this._hass.callWS({ type: "fire_event", event_type: COMPARE_RECHECK_EVENT, event_data: { day } });
    } catch (err) {
      this._recheckMsg = "Could not ask: only a Home Assistant administrator can.";
      this._render(states);
    }
  }
  _listenRecheck() {
    const conn = this._hass && this._hass.connection;
    if (this._unsubRe || this._subscribingRe || !conn || !conn.subscribeEvents) return;
    this._subscribingRe = true;
    conn.subscribeEvents((ev) => {
      this._recheckMsg = (ev && ev.data && ev.data.message) || "";
      if (this._lastStates) this._render(this._lastStates);
    }, COMPARE_RECHECK_RESULT).then((unsub) => { this._unsubRe = unsub; }, () => { this._subscribingRe = false; });
  }
  setConfig(config) { super.setConfig(Object.assign({ entity: ENGINE_COMPARE_SENSOR }, config || {})); }
  getCardSize() { return 8; }
  _ids() { return [(this._config && this._config.entity) || ENGINE_COMPARE_SENSOR, "sensor.pe_cost_waterfall", ...COSTS_HISTORY_SENSORS]; }
  connectedCallback() {
    if (!this._config || !this._config.shared) return;
    this._onPeriod = () => { if (this._lastStates) this._render(this._lastStates); };
    window.addEventListener(COSTS_PERIOD_EVENT, this._onPeriod);
  }
  disconnectedCallback() { if (this._onPeriod) window.removeEventListener(COSTS_PERIOD_EVENT, this._onPeriod); }
  _render(states) {
    this._lastStates = states;
    const s = (states || {})[(this._config && this._config.entity) || ENGINE_COMPARE_SENSOR];
    let v = engineCompareView(s && s.attributes, s && s.state !== "unavailable" && s.state !== "unknown" ? s.state : undefined);
    let scopeNote = "";
    if (this._config && this._config.shared && v.kind === "ok") {
      const range = costsRange(costsPeriodLoad(), costsDaily(states));
      const scoped = compareScoped(v, range);
      v = scoped.view;
      scopeNote = scoped.note;
    }
    if (v.kind === "none" || v.kind === "off" || v.kind === "error" || v.kind === "waiting") {
      this.shadowRoot.innerHTML = `<style>${V2_CSS}</style><ha-card><div class="head"><span class="title">Engines compared, same day</span>${v.running ? '<span class="chip muted">Running now</span>' : ""}</div>
        <p class="${v.kind === "error" ? "" : "muted"}">${escHtml(v.text)}</p>${v.note && v.kind === "waiting" ? `<p class="muted small">${escHtml(v.note)}</p>` : ""}</ha-card>`;
      return;
    }
    const cell = (txt, best) => `<td class="num${best ? " best" : ""}">${best ? '<span class="mark" aria-label="best">✓</span> ' : ""}${escHtml(txt)}</td>`;
    const open = this._open || (this._open = new Set());
    const canRe = !!(this._hass && this._hass.user && this._hass.user.is_admin);
    this._listenRecheck();
    const detail = (r) => {
      if (!open.has(r.date)) return "";
      const again = canRe ? `<p><button data-recheck="${escHtml(r.date)}">Compare this day again</button></p>` : "";
      if (!r.why) return `<tr class="why"><td colspan="6" class="muted">No breakdown for this day: it was compared before breakdowns were kept.${again}</td></tr>`;
      const rows = r.why.parts.map((p) => `<tr><td>${escHtml(p.label)}</td><td class="num">${escHtml(p.v2)}</td><td class="num">${escHtml(p.bound)}</td><td class="num${p.gapN > 0.049 ? " worse" : ""}">${escHtml(p.gap)}</td></tr>`).join("");
      const end = r.why.end === null ? "" : `<tr><td>Battery level left at the end</td><td class="num">–</td><td class="num">–</td><td class="num">${escHtml(r.why.end)}</td></tr>`;
      return `<tr class="why"><td colspan="6">
        ${r.why.lines.map((l) => `<p>${escHtml(l)}</p>`).join("")}
        <table class="parts"><thead><tr><th>Where the cost fell</th><th>Engine v2</th><th>Best possible</th><th>v2 worse by</th></tr></thead><tbody>${rows}${end}</tbody></table>
        <p class="muted small">Costs in £ for that part of the day (negative is money earned). The last column is v2's cost less the best possible's, so a positive figure is where v2 lost out.</p>${again}</td></tr>`;
    };
    const body = v.rows.map((r) => r.ok
      ? `<tr class="day${open.has(r.date) ? " open" : ""}" data-day="${escHtml(r.date)}" tabindex="0" title="Show why"><th scope="row">${escHtml(r.label)}${r.approx ? ` <span class="approx" title="${escHtml(r.approx)}">≈</span>` : ""}</th>${cell(r.v1, r.best === "v1")}${cell(r.v2, r.best === "v2")}${cell(r.bound)}<td class="num">${escHtml(r.diff)}</td><td title="${escHtml(r.calib)}">${escHtml(r.controlText)}</td></tr>${detail(r)}`
      : `<tr class="skip"><th scope="row">${escHtml(r.label)}</th><td colspan="5" class="muted">Not compared: ${escHtml(lowerFirst(r.reason))}${canRe && r.status !== "pending" && r.status !== "no_snapshot" ? ` <button data-recheck="${escHtml(r.date)}">Try again</button>` : ""}</td></tr>`).join("");
    const foot = v.totals ? `<tfoot><tr><th scope="row">${v.totals.days} day${v.totals.days === 1 ? "" : "s"}</th>${cell(v.totals.v1, v.totals.best === "v1")}${cell(v.totals.v2, v.totals.best === "v2")}${cell(v.totals.bound)}<td class="num">${escHtml(v.totals.diff)}</td><td></td></tr></tfoot>` : "";
    this.shadowRoot.innerHTML = `<style>${V2_CSS}
      .wrap { overflow-x: auto; }
      table { border-collapse: collapse; width: 100%; font-size: 14px; }
      th, td { padding: 6px 10px; text-align: right; white-space: nowrap; border-bottom: 1px solid var(--divider-color); }
      thead th { font-size: 12px; font-weight: 500; color: var(--secondary-text-color); text-transform: uppercase; letter-spacing: .04em; vertical-align: bottom; white-space: normal; }
      th:first-child, td:last-child, thead th:last-child { text-align: left; }
      tbody th, tfoot th { font-weight: 500; }
      td.best { font-weight: 700; color: var(--v2-good); }
      .mark { font-weight: 700; }
      .approx { color: var(--secondary-text-color); cursor: help; }
      button { font: inherit; font-size: 12px; padding: 2px 10px; border-radius: 6px; cursor: pointer; margin-left: 6px;
               border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); }
      tr.day { cursor: pointer; }
      tr.day th::before { content: "▸ "; color: var(--secondary-text-color); }
      tr.day.open th::before { content: "▾ "; }
      tr.why td { text-align: left; white-space: normal; background: var(--secondary-background-color, transparent); }
      tr.why p { margin: 4px 0; }
      table.parts { width: auto; max-width: 100%; margin: 6px 0; }
      table.parts th, table.parts td { padding: 3px 10px 3px 0; border-bottom: 1px solid var(--divider-color); }
      table.parts td.worse { color: var(--v2-warn); font-weight: 600; }
      tr.skip td { text-align: left; font-size: 13px; white-space: normal; }
      tfoot td, tfoot th { border-top: 2px solid var(--divider-color); border-bottom: 0; }
      @media (max-width: 520px) { table { font-size: 12.5px; } th, td { padding: 6px 5px; } thead th { font-size: 11px; } ha-card { padding: 12px; } }
    </style>
    <ha-card>
      ${this._config && this._config.shared ? (v.running ? '<div class="head"><span class="chip muted">Running now</span></div>' : "") : `<div class="head"><span class="title">Engines compared, same day</span>${v.running ? '<span class="chip muted">Running now</span>' : ""}</div>`}
      ${v.problem ? `<p class="muted small">${escHtml(v.problem)}</p>` : ""}
      ${scopeNote ? `<p class="muted small">${escHtml(scopeNote)}</p>` : ""}
      ${this._recheckMsg ? `<p class="small"><b>${escHtml(this._recheckMsg)}</b></p>` : ""}
      <p class="muted small">What each engine saved against plain self-use, per day (£). ✓ marks the better engine; best possible is perfect hindsight.${v.rows.some((r) => r.approx) ? " ≈ marks a day that is only approximate (hover or tap it to see why)." : ""}</p>
      <div class="wrap"><table>
        <thead><tr><th>Day</th><th>Engine v1</th><th>Engine v2</th><th>Best possible</th><th>v2 − v1</th><th>In control</th></tr></thead>
        <tbody>${body}</tbody>${foot}</table></div>
      <p class="muted small">Select a compared day to see why engine v2 fell short of the best possible.</p>
      <p>${escHtml(v.calibration)}</p>
      ${v.note ? `<p class="muted small">${escHtml(v.note)}</p>` : ""}
      ${v.lastRun ? `<p class="muted small">${escHtml(v.lastRun)}</p>` : ""}
    </ha-card>`;
    this.shadowRoot.querySelectorAll("button[data-recheck]").forEach((b) => b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this._recheck(b.dataset.recheck, states);
    }));
    this.shadowRoot.querySelectorAll("tr.day").forEach((tr) => {
      const toggle = () => {
        if (open.has(tr.dataset.day)) open.delete(tr.dataset.day); else open.add(tr.dataset.day);
        this._render(states);
      };
      tr.addEventListener("click", toggle);
      tr.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); } });
    });
  }
}

// --- special events by month (sensor.pe_event_months) ---------------------------------------------------------
const EVENT_MONTHS_SENSOR = "sensor.pe_event_months";
function eventMonthLabel(key) {
  if (typeof key !== "string" || !/^\d{4}-\d{2}$/.test(key)) return String(key || "");
  return new Date(`${key}-01T12:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
}
/** The monthly table from the sensor's attributes, newest month first; each month with days carries them. Pure. */
function eventsView(attrs) {
  const a = attrs && typeof attrs === "object" ? attrs : {};
  const name = (a.names && a.names.event) || "Event";
  const num = (v) => toNumber(v) || 0;
  const months = (Array.isArray(a.months) ? a.months : []).filter((m) => m && m.month).slice().reverse().map((m) => ({
    key: m.month, label: eventMonthLabel(m.month), kwh: num(m.axle_kwh).toFixed(1), gross: gbp(m.axle_gross), energy: gbp(m.axle_energy),
    pay: toNumber(m.axle_pay) === null ? null : gbp(m.axle_pay), onTop: gbp(num(m.axle_gross) - num(m.axle_pay)),
    net: gbp(m.axle_net), free: gbp(m.free_power_net), daily: gbp(num(m.actual) - num(m.standing)), standing: gbp(m.standing),
    days: (Array.isArray(m.ev_days) ? m.ev_days : []).slice().reverse().map((d) => ({
      date: d[0], label: compareDayLabel(d[0]), kwh: num(d[1]).toFixed(1), gross: gbp(d[2]), energy: gbp(d[3]), net: gbp(d[4]),
      freeKwh: num(d[5]).toFixed(1), free: gbp(d[6]), pay: toNumber(d[7]) === null ? null : gbp(d[7]), onTop: gbp(num(d[2]) - num(d[7])) })),
  }));
  // an app from before the event's own pay was kept apart from the export rate has no `axle_pay`: one column, as before
  return { name, months, hasDays: months.some((m) => m.days.length), hasPay: months.some((m) => m.pay !== null) };
}

/** What events brought in over the page's period, from the listed days with events (the last three months). Pure. */
function eventsInRange(attrs, range) {
  const months = (attrs && Array.isArray(attrs.months) ? attrs.months : []).filter((m) => Array.isArray(m.ev_days));
  const listed = months.length ? months[0].month : null;                  // the oldest month that lists its days
  if (!range.from || !listed || range.from.slice(0, 7) < listed) return range.from && listed ? { partial: true } : null;
  const days = months.flatMap((m) => m.ev_days).filter((d) => inRange(d[0], range));
  const sum = (i) => days.reduce((a, d) => a + (toNumber(d[i]) || 0), 0);
  return { days: days.length, kwh: sum(1), gross: sum(2), energy: sum(3), net: sum(4), freeKwh: sum(5), free: sum(6),
    pay: days.some((d) => d.length > 7) ? sum(7) : null };
}

class PowerEngineEventsCard extends PowerEngineV2Card {
  setConfig(config) { super.setConfig(Object.assign({ entity: EVENT_MONTHS_SENSOR }, config || {})); }
  getCardSize() { return 6; }
  _ids() { return [(this._config && this._config.entity) || EVENT_MONTHS_SENSOR, "switch.pe_ui_right_align", "sensor.pe_cost_waterfall", ...COSTS_HISTORY_SENSORS]; }
  connectedCallback() {
    if (!this._config || !this._config.shared) return;
    this._onPeriod = () => { if (this._lastStates) this._render(this._lastStates); };
    window.addEventListener(COSTS_PERIOD_EVENT, this._onPeriod);
  }
  disconnectedCallback() { if (this._onPeriod) window.removeEventListener(COSTS_PERIOD_EVENT, this._onPeriod); }
  _periodLine(states, attrs, name) {
    if (!this._config || !this._config.shared) return "";
    const range = costsRange(costsPeriodLoad(), costsDaily(states));
    const t = eventsInRange(attrs, range);
    if (!t) return "";
    if (t.partial) return `<p class="muted small">Days with events are listed for the last three months only, so ${escHtml(range.label.toLowerCase())} is shown in the monthly table below.</p>`;
    if (!t.days) return `<p>No ${escHtml(name)} or free-power events in ${escHtml(range.label.toLowerCase())}.</p>`;
    return `<p><b>${escHtml(range.label)}:</b> ${t.days} day${t.days === 1 ? "" : "s"} with events. ${escHtml(name)} exported ${t.kwh.toFixed(1)} kWh and ${t.pay === null ? `paid you ${gbp(t.gross)}` : `paid ${gbp(t.pay)}, with the export rate adding ${gbp(t.gross - t.pay)}`}, ${gbp(t.net)} net of the ${gbp(t.energy)} of energy it used.${t.free ? ` Free power: ${t.freeKwh.toFixed(1)} kWh, a net ${gbp(t.free)}.` : ""}</p>`;
  }
  _render(states) {
    this._lastStates = states;
    const s = (states || {})[(this._config && this._config.entity) || EVENT_MONTHS_SENSOR];
    const v = eventsView(s && s.attributes);
    const left = (states["switch.pe_ui_right_align"] || {}).state === "off";
    const open = this._open || (this._open = new Set());
    if (!v.months.length) {
      this.shadowRoot.innerHTML = `<style>${V2_CSS}</style><ha-card><p class="muted">No ${escHtml(v.name)} or free-power events recorded yet.</p></ha-card>`;
      return;
    }
    // the event's own pay and the export rate on top in two columns (one, as before, from an older app)
    const money = (x) => (v.hasPay ? `<td class="num">${escHtml(x.pay === null ? x.gross : x.pay)}</td><td class="num">${escHtml(x.pay === null ? "–" : x.onTop)}</td>`
      : `<td class="num">${escHtml(x.gross)}</td>`);
    const body = v.months.map((m) => {
      const can = m.days.length > 0;
      const detail = can && open.has(m.key) ? `<tr class="why"><td colspan="9"><table class="parts"><thead><tr><th>Day</th><th>${escHtml(v.name)} kWh</th>${v.hasPay ? `<th>${escHtml(v.name)} pays</th><th>Export rate on top</th>` : "<th>Paid you</th>"}<th>Energy it used</th><th>Net</th><th>Free power kWh</th><th>Free power</th></tr></thead><tbody>${
        m.days.map((d) => `<tr><td>${escHtml(d.label)}</td><td class="num">${d.kwh}</td>${money(d)}<td class="num">${escHtml(d.energy)}</td><td class="num"><b>${escHtml(d.net)}</b></td><td class="num">${d.freeKwh}</td><td class="num">${escHtml(d.free)}</td></tr>`).join("")}</tbody></table></td></tr>` : "";
      return `<tr class="${can ? "day" : ""}${can && open.has(m.key) ? " open" : ""}" ${can ? `data-month="${escHtml(m.key)}" tabindex="0" title="Show the days"` : ""}><th scope="row">${escHtml(m.label)}</th><td class="num">${m.kwh}</td>${money(m)}<td class="num">${escHtml(m.energy)}</td><td class="num"><b>${escHtml(m.net)}</b></td><td class="num">${escHtml(m.free)}</td><td class="num">${escHtml(m.daily)}</td><td class="num">${escHtml(m.standing)}</td></tr>${detail}`;
    }).join("");
    this.shadowRoot.innerHTML = `<style>${V2_CSS}
      .wrap { overflow-x: auto; }
      table { border-collapse: collapse; width: 100%; font-size: 14px; }
      th, td { padding: 6px 10px; text-align: ${left ? "left" : "right"}; white-space: nowrap; border-bottom: 1px solid var(--divider-color); }
      thead th { font-size: 12px; font-weight: 500; color: var(--secondary-text-color); text-transform: uppercase; letter-spacing: .04em; vertical-align: bottom; white-space: normal; }
      th:first-child, td:first-child { text-align: left; }
      tbody th { font-weight: 500; }
      tr.day { cursor: pointer; }
      tr.day th::before { content: "▸ "; color: var(--secondary-text-color); }
      tr.day.open th::before { content: "▾ "; }
      tr.why td { white-space: normal; text-align: left; background: var(--secondary-background-color, transparent); }
      table.parts { width: auto; max-width: 100%; margin: 4px 0; }
      table.parts th, table.parts td { padding: 3px 10px 3px 0; }
      @media (max-width: 520px) { table { font-size: 12.5px; } th, td { padding: 6px 5px; } thead th { font-size: 11px; } ha-card { padding: 12px; } }
    </style>
    <ha-card>
      ${this._periodLine(states, s && s.attributes, v.name)}
      <div class="wrap"><table>
        <thead><tr><th>Month</th><th>${escHtml(v.name)} kWh</th>${v.hasPay ? `<th>${escHtml(v.name)} pays</th><th>Export rate on top</th>` : `<th>${escHtml(v.name)} paid you</th>`}<th>Energy it used</th><th>${escHtml(v.name)} net</th><th>Free power</th><th>Day-to-day energy (metered)</th><th>Standing charge</th></tr></thead>
        <tbody>${body}</tbody></table></div>
      ${v.hasDays ? '<p class="muted small">Select a month to see its days with events (the last three months).</p>' : ""}
    </ha-card>`;
    this.shadowRoot.querySelectorAll("tr.day").forEach((tr) => {
      const toggle = () => {
        if (open.has(tr.dataset.month)) open.delete(tr.dataset.month); else open.add(tr.dataset.month);
        this._render(states);
      };
      tr.addEventListener("click", toggle);
      tr.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); } });
    });
  }
}

// ---- native charts: the plan, history, load-and-solar and losses charts, drawn by this card ---------------------------------
// They are drawn here, not by a chart card from another install. `type: custom:powerengine-chart-card` with
// `chart: plan | history | load_solar | losses`. The data is read from the engine's own sensors; nothing here guesses an entity.
const CHART_SLOT_MS = 1800000;
const CHART_HOUR_MS = 3600000;
const CHART_ACTIONS = ["Self-use", "Hold", "Grid charge", "Sell", "Force discharge"];
const CHART_ACTION_CODE = { self_use: 0, hold: 1, grid_charge: 2, export: 3, force_discharge: 4 };
const CHART_PLAN_SENSOR = "sensor.pe_plan";
const CHART_HISTORY_SENSOR = "sensor.pe_plan_history";
const CHART_LOSSES_SENSOR = "sensor.pe_diag_system_losses";
const CHART_COMPACT_BELOW_PX = 600;

/** [[ms, value]] from parallel arrays (times as ISO text or ms), a missing value dropping its point; `offset` shifts the time. Pure. */
function chartPts(times, values, offset) {
  const out = [];
  (times || []).forEach((t, i) => {
    const v = values ? values[i] : undefined;
    if (v === null || v === undefined || v === "" || Number.isNaN(Number(v))) return;
    const ms = typeof t === "number" ? t : Date.parse(t);
    if (Number.isNaN(ms)) return;
    out.push([ms, Number(v)]);
  });
  return out.map((p) => [p[0] + (offset || 0), p[1]]);
}
/** A stepped series falls to zero half an hour after its last point, so its last bar has an end. Pure. */
function chartClose(pts) {
  if (pts.length) pts.push([pts[pts.length - 1][0] + CHART_SLOT_MS, 0]);
  return pts;
}
const planS = (a) => (a && a.series && typeof a.series === "object" ? a.series : {});
const planPts = (a, key, offset, close) => { const s = planS(a); const p = chartPts(s.t, s[key], offset); return close ? chartClose(p) : p; };
const histPts = (a, key, offset, close) => { const s = planS(a); const p = chartPts(s.x, s[key], offset); return close ? chartClose(p) : p; };

const CHART_AXES = {
  soc: { side: "left", min: 0, max: 100, decimals: 0, color: "#1565c0", title: "Battery %" },
  price: { side: "right", min: 0, decimals: 0, color: "#fb8c00", title: "Import price p/kWh", compactHide: true },
  kwh: { side: "right", min: 0, decimals: 1, color: "#757575", title: "kWh per half-hour", compactHide: true },
  writes: { min: 0, max: 12, hidden: true },
  act: { min: 0, max: 40, hidden: true },
  energy: { side: "left", min: 0, decimals: 1, title: "kWh per half-hour" },
  lkwh: { side: "left", min: 0, decimals: 1, color: "#ef6c00", title: "kWh" },
  lpct: { side: "right", min: 0, decimals: 0, color: "#6a1b9a", title: "%", compactHide: true },
};
const CHART_DEFS = {
  plan: {
    sensor: CHART_PLAN_SENSOR, window: "ahead", spanH: 36, compactSpanH: 18, now: true, height: 380, compactHeight: 420,
    title: "Next 36 hours", compactTitle: "Next 18 hours", axes: ["soc", "price", "kwh", "writes", "act"],
    series: [
      { key: "battery", name: "Battery", axis: "soc", unit: "%", type: "line", color: "#1565c0", width: 4, points: (a) => planPts(a, "soc", CHART_SLOT_MS) },
      { key: "alt", name: "Alt plan", axis: "soc", unit: "%", type: "line", color: "#90caf9", width: 1, opacity: 0.6,
        points: (a) => { const s = planS(a); const o = ((a && (a.alternative || a.optimiser)) || {}).soc || []; return chartPts(s.t, o, CHART_SLOT_MS); } },
      { key: "price", name: "Price", axis: "price", unit: "p", type: "line", step: true, color: "#fb8c00", width: 2, points: (a) => planPts(a, "price_p", 0) },
      { key: "solar", name: "Solar", axis: "kwh", unit: "kWh", type: "area", color: "#fdd835", opacity: 0.3, points: (a) => planPts(a, "solar_kwh", 0) },
      { key: "load", name: "Load", axis: "kwh", unit: "kWh", type: "line", color: "#9e9e9e", width: 1, points: (a) => planPts(a, "load_kwh", 0) },
      { key: "charge", name: "Charge", axis: "kwh", unit: "kWh", type: "area", step: true, color: "#43a047", opacity: 0.45, width: 1, points: (a) => planPts(a, "charge_kwh", 0, true) },
      { key: "export", name: "Export", axis: "kwh", unit: "kWh", type: "area", step: true, color: "#e53935", opacity: 0.45, width: 1, points: (a) => planPts(a, "discharge_kwh", 0, true) },
      { key: "solarexport", name: "Solar export", axis: "kwh", unit: "kWh", type: "area", step: true, color: "#f9a825", opacity: 0.9, width: 1,
        points: (a) => { const s = planS(a); return chartClose(chartPts(s.t, (s.solar_export_kwh || s.t.map(() => 0)).map((v) => (v === null || v === undefined ? 0 : v)), 0)); } },
      { key: "writes", name: "Planned writes", axis: "writes", unit: "writes", type: "column", color: "#8e24aa", opacity: 0.9,
        points: (a) => Object.entries((a && a.writes_forecast) || {}).map(([t, n]) => [Date.parse(t) + 900000, Number(n)]).filter((p) => !Number.isNaN(p[0])) },
      { key: "manual", name: "Manual override", axis: "soc", unit: "", type: "area", step: true, color: "#ec407a", opacity: 0.16, width: 0,
        points: (a) => { const s = planS(a); return chartClose(chartPts(s.t, (s.manual || s.t.map(() => 0)).map((v) => (v === null || v === undefined ? 0 : v)), 0)); } },
      { key: "action", name: "Action", axis: "act", unit: "", type: "hidden", step: true, color: "#8e24aa",
        points: (a) => { const s = planS(a); return (s.t || []).map((t, i) => [Date.parse(t) + 900000, CHART_ACTION_CODE[(s.action || [])[i]] ?? 0]).filter((p) => !Number.isNaN(p[0])); } },
    ],
  },
  history: {
    sensor: CHART_HISTORY_SENSOR, window: "day", height: 380, compactHeight: 420, now: false,
    title: "Battery, prices and grid use (plan dashed, actual solid)", axes: ["soc", "price", "kwh"],
    series: [
      { key: "battery", name: "Battery", axis: "soc", unit: "%", type: "line", color: "#1565c0", width: 4, points: (a) => histPts(a, "actual_soc", CHART_SLOT_MS) },
      { key: "batteryplan", name: "Battery plan", axis: "soc", unit: "%", type: "line", color: "#90caf9", width: 2, dash: 5, points: (a) => histPts(a, "plan_soc", CHART_SLOT_MS) },
      { key: "price", name: "Price", axis: "price", unit: "p", type: "line", step: true, color: "#fb8c00", width: 2, points: (a) => histPts(a, "price_p", 0) },
      { key: "charge", name: "Charge", axis: "kwh", unit: "kWh", type: "area", step: true, color: "#43a047", opacity: 0.45, width: 1, points: (a) => histPts(a, "actual_charge", 0, true) },
      { key: "chargeplan", name: "Charge plan", axis: "kwh", unit: "kWh", type: "line", step: true, color: "#2e7d32", width: 2, dash: 5, points: (a) => histPts(a, "plan_charge", 0, true) },
      { key: "export", name: "Export", axis: "kwh", unit: "kWh", type: "area", step: true, color: "#e53935", opacity: 0.45, width: 1, points: (a) => histPts(a, "actual_bat_export", 0, true) },
      { key: "solarexport", name: "Solar export", axis: "kwh", unit: "kWh", type: "area", step: true, color: "#f9a825", opacity: 0.9, width: 1, points: (a) => histPts(a, "actual_solar_export", 0, true) },
    ],
  },
  load_solar: {
    sensor: CHART_HISTORY_SENSOR, window: "day", height: 240, compactHeight: 240, now: false,
    title: "House load and solar (forecast dashed, actual solid)", axes: ["energy"],
    series: [
      { key: "house", name: "House (actual)", axis: "energy", unit: "kWh", type: "line", color: "#616161", width: 2, points: (a) => histPts(a, "actual_load", 0) },
      { key: "houseplan", name: "House (forecast)", axis: "energy", unit: "kWh", type: "line", color: "#9e9e9e", width: 2, dash: 5, points: (a) => histPts(a, "plan_load", 0) },
      { key: "solar", name: "Solar (actual)", axis: "energy", unit: "kWh", type: "area", color: "#fdd835", opacity: 0.3, points: (a) => histPts(a, "actual_solar", 0) },
      { key: "solarplan", name: "Solar (forecast)", axis: "energy", unit: "kWh", type: "line", color: "#f9a825", width: 2, dash: 5, points: (a) => histPts(a, "plan_solar", 0) },
    ],
  },
  losses: {
    sensor: CHART_LOSSES_SENSOR, window: "days", spanD: 30, compactSpanD: 14, height: 240, compactHeight: 240, now: false,
    title: "System losses by day", axes: ["lkwh", "lpct"],
    series: [
      { key: "kwh", name: "Losses kWh", axis: "lkwh", unit: "kWh", type: "column", color: "#ef6c00",
        points: (a) => ((a && a.by_day) || []).map((d) => [Date.parse(`${d[0]}T12:00:00`), Number(d[1])]).filter((p) => !Number.isNaN(p[0]) && !Number.isNaN(p[1])) },
      { key: "pct", name: "Losses %", axis: "lpct", unit: "%", type: "line", color: "#6a1b9a", width: 2, labels: true,
        points: (a) => ((a && a.by_day) || []).filter((d) => d[2] !== null && d[2] !== undefined)
          .map((d) => [Date.parse(`${d[0]}T12:00:00`), Number(d[2])]).filter((p) => !Number.isNaN(p[0]) && !Number.isNaN(p[1])) },
    ],
  },
};

/** The time window a chart shows: "ahead" runs from this minute, "day" is today's local day, "days" ends with today. Pure. */
function chartWindow(def, nowMs, compact) {
  const d = new Date(nowMs);
  if (def.window === "ahead") {
    const from = Math.floor(nowMs / 60000) * 60000;
    return { from, to: from + (compact ? def.compactSpanH : def.spanH) * CHART_HOUR_MS };
  }
  if (def.window === "day") {
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return { from, to: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() };
  }
  const days = compact ? def.compactSpanD : def.spanD;
  return { from: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1 - days).getTime(), to: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() };
}
const chart2 = (n) => String(n).padStart(2, "0");
const CHART_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CHART_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const chartHm = (ms) => { const d = new Date(ms); return `${chart2(d.getHours())}:${chart2(d.getMinutes())}`; };
const chartDm = (ms) => { const d = new Date(ms); return `${d.getDate()} ${CHART_MONTHS[d.getMonth()]}`; };

/** Ticks on the time axis: whole local hours for a window of a day or two, whole days for a longer one. [{ms, label}]. Pure. */
function chartTimeTicks(from, to, compact) {
  const out = [];
  if (to - from <= 2 * 24 * CHART_HOUR_MS + CHART_HOUR_MS) {
    const hours = (to - from) / CHART_HOUR_MS;
    const step = hours > 24 ? (compact ? 6 : 3) : (compact ? 4 : 2);
    const d = new Date(from);
    d.setMinutes(0, 0, 0);
    while (d.getTime() < from || d.getHours() % step !== 0) d.setHours(d.getHours() + 1);
    for (; d.getTime() <= to; d.setHours(d.getHours() + step)) out.push({ ms: d.getTime(), label: chartHm(d.getTime()) });
    return out;
  }
  const step = compact ? 2 : 5;
  const d = new Date(from);
  d.setHours(12, 0, 0, 0);
  for (let i = 0; d.getTime() <= to; d.setDate(d.getDate() + 1), i += 1) if (d.getTime() >= from && i % step === 0) out.push({ ms: d.getTime(), label: chartDm(d.getTime()) });
  return out;
}
/** Round figures from min up to at least max, about `count` of them. Pure. */
function chartNiceTicks(min, max, count) {
  const span = Math.max(max - min, 1e-9);
  const raw = span / Math.max(count, 1);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const out = [];
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9; v += step) out.push(Number((Math.round(v / step) * step).toFixed(10)) || 0);          // (no -0, no 0.30000000000000004)
  return out;
}
/** The axis's range: its own min and max where it has them, else from the data on it (the top rounded up to a tick). Pure. */
function chartAxisRange(axis, values) {
  const min = axis.min !== undefined ? axis.min : Math.min(0, ...values);
  if (axis.max !== undefined) return { min, max: axis.max };
  const top = values.length ? Math.max(...values) : 1;
  const ticks = chartNiceTicks(min, Math.max(top * 1.05, min + 1), 5);
  return { min, max: Math.max(ticks[ticks.length - 1], top) };
}
/** A smooth line through the points (monotone cubic: it never overshoots a point), as an SVG path. Pure. */
function chartSmoothPath(p) {
  if (p.length < 3) return p.map((q, i) => `${i ? "L" : "M"}${q[0].toFixed(1)},${q[1].toFixed(1)}`).join("");
  const n = p.length;
  const dx = [], slope = [];
  for (let i = 0; i < n - 1; i += 1) { dx.push(p[i + 1][0] - p[i][0]); slope.push(dx[i] ? (p[i + 1][1] - p[i][1]) / dx[i] : 0); }
  const m = [slope[0]];
  for (let i = 1; i < n - 1; i += 1) m.push(slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2);
  m.push(slope[n - 2]);
  for (let i = 0; i < n - 1; i += 1) {
    if (slope[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / slope[i], b = m[i + 1] / slope[i], h = Math.hypot(a, b);
    if (h > 3) { m[i] = (3 * a / h) * slope[i]; m[i + 1] = (3 * b / h) * slope[i]; }
  }
  let d = `M${p[0][0].toFixed(1)},${p[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const c = dx[i] / 3;
    d += `C${(p[i][0] + c).toFixed(1)},${(p[i][1] + m[i] * c).toFixed(1)} ${(p[i + 1][0] - c).toFixed(1)},${(p[i + 1][1] - m[i + 1] * c).toFixed(1)} ${p[i + 1][0].toFixed(1)},${p[i + 1][1].toFixed(1)}`;
  }
  return d;
}
/** A stepped line: each value holds until the next point. Pure. */
function chartStepPath(p) {
  return p.map((q, i) => (i === 0 ? `M${q[0].toFixed(1)},${q[1].toFixed(1)}` : `H${q[0].toFixed(1)}V${q[1].toFixed(1)}`)).join("");
}
/** What the chart shows at time `ms`, for the pointer: [{key, name, color, text}] for each visible series that has a point near `ms`. Pure. */
function chartReadout(model, ms, attrs) {
  const rows = [];
  model.series.forEach((s) => {
    if (s.hiddenByUser || !s.pts.length) return;
    let best = null;
    if (s.step) { for (const q of s.pts) if (q[0] <= ms) best = q; if (best && ms - best[0] > 2 * CHART_SLOT_MS) best = null; }
    else { let gap = Infinity; for (const q of s.pts) if (Math.abs(q[0] - ms) < gap) { gap = Math.abs(q[0] - ms); best = q; } if (best && gap > model.reach) best = null; }
    if (!best) return;
    const v = best[1];
    let text;
    if (s.key === "action" && model.id === "plan") {
      text = CHART_ACTIONS[Math.round(v)] || String(v);
      const win = ((attrs && attrs.windows) || []).find((w) => Date.parse(w.start) <= ms && ms < Date.parse(w.end));
      if (win && win.reason) text += `: ${win.reason}`;
    } else if (s.key === "manual") text = v ? "on" : "–";
    else if (s.unit === "%") text = `${Math.round(v)}%`;
    else if (s.unit === "p") text = `${Math.round(v * 100) / 100}p`;
    else if (s.unit === "writes") text = `${Math.round(v)} writes`;
    else text = `${Math.round(v * 100) / 100} ${s.unit}`;
    if (s.key === "manual" && !v) return;
    rows.push({ key: s.key, name: s.name, color: s.color, text });
  });
  return rows;
}
/** Everything needed to draw a chart, with no DOM: the plot box, the axes with their ticks, each series' path, and the window. Pure.
 *  opts: {width, height?, nowMs, hidden: Set of series keys the person switched off, compact?: boolean}. */
function chartModel(chartId, attrs, opts) {
  const def = CHART_DEFS[chartId];
  if (!def) return null;
  const o = Object.assign({ width: 800, nowMs: Date.now(), hidden: new Set() }, opts || {});
  const compact = o.compact !== undefined ? o.compact : o.width < CHART_COMPACT_BELOW_PX;
  const win = chartWindow(def, o.nowMs, compact);
  const H = o.height || (compact ? def.compactHeight : def.height);
  const axes = def.axes.map((id) => Object.assign({ id }, CHART_AXES[id])).map((a) => Object.assign(a, { shown: !a.hidden && !(compact && a.compactHide) }));
  const leftShown = axes.filter((a) => a.shown && a.side === "left").length;
  const rightShown = axes.filter((a) => a.shown && a.side === "right").length;
  const x0 = leftShown ? 52 : 10;
  const x1 = o.width - (rightShown ? 52 * rightShown : 10);
  const y0 = 12, y1 = H - 28;
  const xOf = (ms) => x0 + ((ms - win.from) / (win.to - win.from)) * (x1 - x0);
  const series = def.series.map((spec) => {
    const raw = spec.points(attrs).filter((p) => p[0] >= win.from - 2 * CHART_SLOT_MS && p[0] <= win.to + 2 * CHART_SLOT_MS);
    return Object.assign({}, spec, { pts: raw, hiddenByUser: o.hidden.has(spec.key) });
  });
  axes.forEach((a) => {
    const vals = [];
    series.forEach((s) => { if (s.axis === a.id && !s.hiddenByUser) s.pts.forEach((p) => vals.push(p[1])); });
    const r = chartAxisRange(a, vals);
    a.range = r;
    a.y = (v) => y1 - ((v - r.min) / (r.max - r.min || 1)) * (y1 - y0);
    a.ticks = a.shown ? chartNiceTicks(r.min, r.max, a.id === "soc" ? 5 : 4).map((v) => ({ v, y: a.y(v), label: a.decimals ? v.toFixed(a.decimals) : String(Math.round(v)) })) : [];
  });
  const axisOf = (id) => axes.find((a) => a.id === id);
  series.forEach((s) => {
    const a = axisOf(s.axis);
    const px = s.pts.map((p) => [xOf(p[0]), a.y(p[1])]);
    s.px = px;
    s.d = ""; s.fill = ""; s.bars = [];
    if (s.hiddenByUser || !px.length || s.type === "hidden") return;
    if (s.type === "column") {
      const gap = s.pts.length > 1 ? Math.min(...s.pts.slice(1).map((p, i) => p[0] - s.pts[i][0])) : CHART_SLOT_MS;
      const w = Math.max(2, Math.min(40, ((gap / (win.to - win.from)) * (x1 - x0)) * 0.7));
      s.bars = px.map((q) => ({ x: q[0] - w / 2, y: Math.min(q[1], a.y(a.range.min)), w, h: Math.abs(a.y(a.range.min) - q[1]) }));
      return;
    }
    s.d = s.step ? chartStepPath(px) : chartSmoothPath(px);
    if (s.type === "area") s.fill = `${s.d}L${px[px.length - 1][0].toFixed(1)},${a.y(a.range.min).toFixed(1)}L${px[0][0].toFixed(1)},${a.y(a.range.min).toFixed(1)}Z`;
  });
  return {
    id: chartId, def, compact, width: o.width, height: H, plot: { x0, x1, y0, y1 }, window: win, xOf,
    xticks: chartTimeTicks(win.from, win.to, compact).map((t) => Object.assign(t, { x: xOf(t.ms) })), axes, series,
    nowX: def.now && o.nowMs >= win.from && o.nowMs <= win.to ? xOf(o.nowMs) : null,
    reach: chartId === "losses" ? 13 * CHART_HOUR_MS : 40 * 60000,
    title: compact && def.compactTitle ? def.compactTitle : def.title,
  };
}

class PowerEngineChartCard extends PowerEngineV2Card {
  setConfig(config) {
    super.setConfig(Object.assign({}, config || {}));
    if (this.style) this.style.display = "block";                   // so it has a width to measure before its first draw
    const id = (config && config.chart) || "";
    this._def = CHART_DEFS[id] ? id : "";
  }
  getCardSize() { return 6; }
  _ids() { return this._def ? [CHART_DEFS[this._def].sensor] : []; }
  connectedCallback() {
    if (!this._timer && typeof setInterval !== "undefined") this._timer = setInterval(() => { if (this._def && CHART_DEFS[this._def].now) this._draw(); }, 60000);
    if (!this._resize && typeof ResizeObserver !== "undefined") {
      this._resize = new ResizeObserver(() => {
        const w = Math.round(this.clientWidth || 0);
        if (!w || Math.abs(w - (this._drawnWidth || 0)) < 3) return;
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => this._draw(), 150);
      });
      this._resize.observe(this);
    }
  }
  disconnectedCallback() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    clearTimeout(this._resizeTimer);
    if (this._resize) { this._resize.disconnect(); this._resize = null; }
  }
  _render(states) {
    if (!this._def) { this._message("Chart", "This card needs `chart:` set to plan, history, load_solar or losses."); return; }
    const def = CHART_DEFS[this._def];
    const st = states[def.sensor];
    const attrs = (st && st.attributes) || null;
    const title = this._config.title || null;
    if (!attrs || st.state === "unavailable") { this._message(title || def.title, "No data yet: the engine publishes it once it is running."); return; }
    const width = Math.round(this.clientWidth || 0);
    if (!width && typeof ResizeObserver !== "undefined") return;       // not laid out yet: the observer draws it once it has a width
    this._drawnWidth = width || 800;
    const hidden = this._hidden(this._def);
    const model = chartModel(this._def, attrs, { width: Math.max(260, this._drawnWidth - 34), hidden, height: this._config.height, compact: this._config.compact });
    const keys = model.series.filter((s) => s.type !== "hidden");
    this.shadowRoot.innerHTML = `<style>${V2_CSS}
      .cwrap { position: relative; touch-action: pan-y; }
      .cwrap svg { width: 100%; min-width: 0; }
      .tip { position: absolute; pointer-events: none; background: var(--card-background-color, #fff); color: var(--primary-text-color); border: 1px solid var(--divider-color);
        border-radius: 8px; padding: 6px 10px; font-size: 12px; box-shadow: 0 2px 8px rgba(0,0,0,.25); max-width: 260px; z-index: 2; display: none; }
      .tip b { display: block; margin-bottom: 3px; }
      .tip div { display: flex; gap: 6px; align-items: baseline; white-space: nowrap; }
      .tip i { width: 9px; height: 9px; border-radius: 2px; display: inline-block; flex: none; }
    </style>
    <ha-card><div class="head"><span class="title">${escHtml(title || model.title)}</span>
      <span class="key" role="group" aria-label="Lines to show">${keys.map((s) => `<label><input type="checkbox" data-key="${s.key}" ${hidden.has(s.key) ? "" : "checked"}><i class="sw" style="background:${s.color};opacity:${Math.max(0.5, s.opacity || 1)}"></i>${escHtml(s.name)}</label>`).join("")}</span></div>
      <div class="cwrap" id="cwrap"><svg id="csvg" role="img" aria-label="${escHtml(title || model.title)}" viewBox="0 0 ${model.width} ${model.height}" height="${model.height}"></svg><div class="tip" id="tip"></div></div></ha-card>`;
    this._wireKey(this._def);
    const svg = this.shadowRoot.getElementById("csvg");
    const P = model.plot;
    const clip = svgEl("clipPath", { id: "cclip" }, svgEl("defs", {}, svg));
    svgEl("rect", { x: P.x0, y: P.y0 - 2, width: P.x1 - P.x0, height: P.y1 - P.y0 + 4 }, clip);
    const muted = "var(--secondary-text-color)";
    model.axes.filter((a) => a.shown).forEach((a) => {
      const left = a.side === "left";
      a.ticks.forEach((t) => {
        if (left && a === model.axes.find((x) => x.shown && x.side === "left")) svgEl("line", { x1: P.x0, x2: P.x1, y1: t.y, y2: t.y, stroke: "var(--divider-color)", "stroke-width": 1 }, svg);
        svgEl("text", { x: left ? P.x0 - 6 : P.x1 + 6 + (model.axes.filter((x) => x.shown && x.side === "right").indexOf(a)) * 52, y: t.y + 4, "text-anchor": left ? "end" : "start", "font-size": 11, fill: a.color || muted }, svg, t.label);
      });
      if (a.title && !model.compact) {
        const tx = left ? 12 : P.x1 + 46 + model.axes.filter((x) => x.shown && x.side === "right").indexOf(a) * 52;
        svgEl("text", { x: tx, y: (P.y0 + P.y1) / 2, "text-anchor": "middle", "font-size": 11, fill: a.color || muted, transform: `rotate(-90 ${tx} ${(P.y0 + P.y1) / 2})` }, svg, a.title);
      }
    });
    model.xticks.forEach((t) => {
      if (t.x < P.x0 - 1 || t.x > P.x1 + 1) return;
      svgEl("line", { x1: t.x, x2: t.x, y1: P.y1, y2: P.y1 + 4, stroke: "var(--divider-color)" }, svg);
      svgEl("text", { x: t.x, y: P.y1 + 18, "text-anchor": "middle", "font-size": 11, fill: muted }, svg, t.label);
    });
    const plot = svgEl("g", { "clip-path": "url(#cclip)" }, svg);
    model.series.forEach((s) => {
      if (s.hiddenByUser || s.type === "hidden") return;
      if (s.type === "column") { s.bars.forEach((b) => svgEl("rect", { x: b.x, y: b.y, width: b.w, height: b.h, fill: s.color, "fill-opacity": s.opacity === undefined ? 0.9 : s.opacity, rx: 1 }, plot)); return; }
      if (s.type === "area") svgEl("path", { d: s.fill, fill: s.color, "fill-opacity": s.opacity === undefined ? 0.3 : s.opacity, stroke: "none" }, plot);
      if (s.type === "line" || s.width) {
        if (s.width !== 0) svgEl("path", { d: s.d, fill: "none", stroke: s.color, "stroke-width": s.width || 2, "stroke-opacity": s.type === "area" ? 1 : (s.opacity || 1), "stroke-dasharray": s.dash ? String(s.dash) : "none", "stroke-linejoin": "round" }, plot);
      }
      if (s.labels) s.px.forEach((q, i) => svgEl("text", { x: q[0], y: q[1] - 6, "text-anchor": "middle", "font-size": 11, fill: s.color }, plot, `${Math.round(s.pts[i][1])}%`));
    });
    if (model.nowX !== null) {
      svgEl("line", { x1: model.nowX, x2: model.nowX, y1: P.y0, y2: P.y1, stroke: "var(--primary-text-color)", "stroke-width": 1, "stroke-dasharray": "4 3", "stroke-opacity": 0.6 }, svg);
      svgEl("text", { x: model.nowX + 4, y: P.y0 + 10, "font-size": 11, fill: muted }, svg, "Now");
    }
    const cursor = svgEl("line", { x1: 0, x2: 0, y1: P.y0, y2: P.y1, stroke: "var(--primary-text-color)", "stroke-width": 1, "stroke-opacity": 0.5, visibility: "hidden" }, svg);
    const cover = svgEl("rect", { x: P.x0, y: P.y0, width: P.x1 - P.x0, height: P.y1 - P.y0, fill: "transparent" }, svg);
    const tip = this.shadowRoot.getElementById("tip");
    const wrap = this.shadowRoot.getElementById("cwrap");
    const show = (ev) => {
      const box = svg.getBoundingClientRect();
      const px = ((ev.clientX - box.left) / (box.width || 1)) * model.width;
      const ms = model.window.from + ((Math.min(Math.max(px, P.x0), P.x1) - P.x0) / (P.x1 - P.x0)) * (model.window.to - model.window.from);
      const rows = chartReadout(model, ms, attrs);
      if (!rows.length) { tip.style.display = "none"; cursor.setAttribute("visibility", "hidden"); return; }
      const when = model.id === "losses" ? `${CHART_DAYS[new Date(ms).getDay()]} ${chartDm(ms)}` : chartHm(ms);
      tip.innerHTML = `<b>${escHtml(when)}</b>${rows.map((r) => `<div><i style="background:${r.color}"></i><span>${escHtml(r.name)}</span> <span class="num">${escHtml(r.text)}</span></div>`).join("")}`;
      tip.style.display = "block";
      const left = ev.clientX - wrap.getBoundingClientRect().left;
      tip.style.left = `${left > wrap.clientWidth / 2 ? Math.max(0, left - tip.offsetWidth - 12) : left + 12}px`;
      tip.style.top = "8px";
      cursor.setAttribute("x1", Math.min(Math.max(px, P.x0), P.x1)); cursor.setAttribute("x2", Math.min(Math.max(px, P.x0), P.x1)); cursor.setAttribute("visibility", "visible");
    };
    const hide = () => { tip.style.display = "none"; cursor.setAttribute("visibility", "hidden"); };
    cover.addEventListener("pointermove", show); cover.addEventListener("pointerdown", show);
    cover.addEventListener("pointerleave", hide); cover.addEventListener("pointercancel", hide);
  }
}

// ---- native energy-flow picture: solar, battery, grid, home and car with moving flow lines ---------------------------------
// `type: custom:powerengine-flow-card`. Drawn here, not by a card from another install. It reads PowerEngine's own sensors
// (sensor.pe_state_*), whose signs are: battery + discharging, grid + importing, house load + using, car + charging.
//   options: plants: [{name, entity}] (a breakdown of the solar figure when there are two or more), solar: false (no solar),
//            ev: true (show the car), capacity_wh and reserve_soc (for "x h left" / "full in x h"), entities: {...} overrides.
const FLOW_ENTITIES = {
  solar: "sensor.pe_state_solar_power", battery_power: "sensor.pe_state_battery_power", battery_soc: "sensor.pe_state_battery_soc",
  grid: "sensor.pe_state_grid_power", load: "sensor.pe_state_load_power", ev: "sensor.pe_state_ev_power",
};
const FLOW_IDLE_W = 10;

/** A sensor's number, or null when it is missing, unavailable or not a number. Pure. */
function flowNum(states, id) {
  const s = id && states ? states[id] : null;
  if (!s || s.state === "unavailable" || s.state === "unknown" || s.state === "" || s.state === null) return null;
  const v = Number(s.state);
  return Number.isNaN(v) ? null : v;
}
/** 1234 -> "1.2 kW", 640 -> "640 W", null -> "–" (always a size, never a sign). Pure. */
function flowFmt(w) {
  if (w === null || w === undefined) return "–";
  const a = Math.abs(w);
  return a >= 1000 ? `${(a / 1000).toFixed(1)} kW` : `${Math.round(a)} W`;
}
function flowDuration(hours) {
  const m = Math.round(hours * 60);
  if (m < 1) return "under a minute";
  const h = Math.floor(m / 60), r = m % 60;
  return h ? (r ? `${h} h ${r} min` : `${h} h`) : `${r} min`;
}
/** "5 h 10 min left to 12%" while discharging, "full in 1 h 40 min" while charging, "" when idle or the size is unknown. Pure. */
function flowBatteryNote(soc, w, capacityWh, reserve) {
  if (soc === null || w === null || !capacityWh || Math.abs(w) < FLOW_IDLE_W) return "";
  if (w > 0) {
    const floor = reserve || 0;
    if (soc <= floor) return `at the ${floor}% reserve`;
    return `${flowDuration((capacityWh * (soc - floor)) / 100 / w)} left to ${floor}%`;
  }
  if (soc >= 100) return "full";
  return `full in ${flowDuration((capacityWh * (100 - soc)) / 100 / -w)}`;
}
/** Every figure the picture shows, from the states and the card's options. Pure. */
function flowFigures(states, cfg) {
  const o = cfg || {};
  const id = Object.assign({}, FLOW_ENTITIES, o.entities || {});
  const batteryW = flowNum(states, id.battery_power);
  const soc = flowNum(states, id.battery_soc);
  const gridW = flowNum(states, id.grid);
  return {
    solarW: o.solar === false ? null : flowNum(states, id.solar), hasSolar: o.solar !== false,
    plants: (o.plants || []).map((p) => ({ name: p.name || "", w: flowNum(states, p.entity) })),
    batteryW, soc, batteryState: batteryW === null ? "unknown" : batteryW > FLOW_IDLE_W ? "discharging" : batteryW < -FLOW_IDLE_W ? "charging" : "idle",
    batteryNote: flowBatteryNote(soc, batteryW, o.capacity_wh, o.reserve_soc),
    gridW, gridState: gridW === null ? "unknown" : gridW > FLOW_IDLE_W ? "importing" : gridW < -FLOW_IDLE_W ? "exporting" : "idle",
    loadW: flowNum(states, id.load), hasEv: !!o.ev, evW: o.ev ? flowNum(states, id.ev) : null,
  };
}
const FLOW_NODES = { solar: [210, 52], battery: [210, 252], grid: [64, 152], home: [356, 152], ev: [356, 252], hub: [210, 152] };
/** The picture as data: the nodes (where, what they say) and the lines between them (which way the energy moves, if it does). Pure. */
function flowModel(fig) {
  const on = (w) => w !== null && Math.abs(w) >= FLOW_IDLE_W;
  const at = (k) => FLOW_NODES[k];
  const nodes = [];
  if (fig.hasSolar) nodes.push({ id: "solar", at: at("solar"), value: flowFmt(fig.solarW), sub: "Solar", color: "var(--v2-sun)" });
  nodes.push({ id: "battery", at: at("battery"), value: fig.soc === null ? "–" : `${Math.round(fig.soc)}%`,
    sub: fig.batteryState === "unknown" ? "Battery" : `${flowFmt(fig.batteryW)} ${fig.batteryState}`, note: fig.batteryNote, soc: fig.soc, color: "var(--v2-battery)" });
  nodes.push({ id: "grid", at: at("grid"), value: flowFmt(fig.gridW), sub: fig.gridState === "unknown" ? "Grid" : fig.gridState === "idle" ? "Grid" : `Grid ${fig.gridState}`,
    color: fig.gridState === "exporting" ? "var(--v2-good)" : "var(--v2-price)" });
  nodes.push({ id: "home", at: at("home"), value: flowFmt(fig.loadW), sub: "Home", color: "var(--v2-house)" });
  if (fig.hasEv) nodes.push({ id: "ev", at: at("ev"), value: flowFmt(fig.evW), sub: "Car", color: "var(--v2-buy)" });
  const line = (from, to, w, reverse, color) => ({ from, to, x1: at(from)[0], y1: at(from)[1], x2: at(to)[0], y2: at(to)[1], moving: on(w), reverse: !!reverse, color });
  const lines = [];
  if (fig.hasSolar) lines.push(line("solar", "hub", fig.solarW, false, "var(--v2-sun)"));
  lines.push(line("hub", "battery", fig.batteryW === null ? null : -fig.batteryW, fig.batteryW !== null && fig.batteryW > 0, "var(--v2-battery)"));     // charging runs hub -> battery
  lines.push(line("grid", "hub", fig.gridW, fig.gridW !== null && fig.gridW < 0, fig.gridW !== null && fig.gridW < 0 ? "var(--v2-good)" : "var(--v2-price)"));
  lines.push(line("hub", "home", fig.loadW, false, "var(--v2-house)"));
  if (fig.hasEv) lines.push(line("home", "ev", fig.evW, false, "var(--v2-buy)"));
  return { nodes, lines, hub: at("hub"), plants: fig.plants.length >= 2 ? fig.plants : [] };
}
/** The icon inside a node, as SVG children of a group at (0, 0), about 28 px square. */
function flowIcon(kind, g, color, soc) {
  const s = { fill: "none", stroke: color, "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round" };
  if (kind === "solar") {
    svgEl("circle", Object.assign({ cx: 0, cy: 0, r: 6 }, s), g);
    for (let i = 0; i < 8; i += 1) { const a = (i * Math.PI) / 4; svgEl("line", Object.assign({ x1: Math.cos(a) * 10, y1: Math.sin(a) * 10, x2: Math.cos(a) * 14, y2: Math.sin(a) * 14 }, s), g); }
  } else if (kind === "grid") {
    svgEl("path", Object.assign({ d: "M-9,13 L0,-13 L9,13 M-5,3 H5 M-7.5,8 H7.5 M-4,-5 H4" }, s), g);
  } else if (kind === "home") {
    svgEl("path", Object.assign({ d: "M-13,2 L0,-12 L13,2 M-9,-1 V12 H9 V-1" }, s), g);
  } else if (kind === "battery") {
    svgEl("rect", Object.assign({ x: -8, y: -11, width: 16, height: 24, rx: 2 }, s), g);
    svgEl("rect", Object.assign({ x: -3, y: -15, width: 6, height: 4 }, s), g);
    const level = soc === null || soc === undefined ? 0 : Math.max(0, Math.min(100, soc));
    svgEl("rect", { x: -6, y: 11 - (level / 100) * 20, width: 12, height: (level / 100) * 20, fill: color, "fill-opacity": 0.55 }, g);
  } else if (kind === "ev") {
    svgEl("path", Object.assign({ d: "M-13,4 H13 V-1 L9,-7 H-7 L-13,-1 Z" }, s), g);
    svgEl("circle", Object.assign({ cx: -7, cy: 6, r: 3 }, s), g);
    svgEl("circle", Object.assign({ cx: 7, cy: 6, r: 3 }, s), g);
  }
}

class PowerEngineFlowCard extends PowerEngineV2Card {
  setConfig(config) {
    super.setConfig(Object.assign({}, config || {}));
    if (this.style) this.style.display = "block";
  }
  getCardSize() { return 5; }
  _entityIds() {
    const c = this._config || {};
    const id = Object.assign({}, FLOW_ENTITIES, c.entities || {});
    return Object.values(id).concat((c.plants || []).map((p) => p.entity)).filter(Boolean);
  }
  _ids() { return this._entityIds(); }
  _render(states) {
    const fig = flowFigures(states, this._config);
    const m = flowModel(fig);
    this.shadowRoot.innerHTML = `<style>${V2_CSS}
      ha-card { padding: 8px 12px 12px; }
      svg { width: 100%; max-width: 520px; margin: 0 auto; height: auto; }
      .ln { fill: none; stroke-width: 3; stroke-linecap: round; opacity: .25; }
      .ln.moving { opacity: 1; stroke-dasharray: 2 12; animation: pe-flow 1.1s linear infinite; }
      .ln.moving.rev { animation-direction: reverse; }
      @keyframes pe-flow { to { stroke-dashoffset: -14; } }
      @media (prefers-reduced-motion: reduce) { .ln.moving { animation: none; stroke-dasharray: none; } }
      .nv { font-size: 16px; font-weight: 600; } .ns { font-size: 13.5px; } .nn { font-size: 13.5px; }
      text { paint-order: stroke; stroke: var(--card-background-color, #fff); stroke-width: 5px; stroke-linejoin: round; }   /* a halo, so a line behind a label does not strike it out */
    </style><ha-card><svg viewBox="0 0 420 340" role="img" aria-label="Energy flow: solar, battery, grid, home and car"></svg></ha-card>`;
    const svg = this.shadowRoot.querySelector("svg");
    m.lines.forEach((l) => svgEl("line", { x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2, stroke: l.color, class: `ln${l.moving ? " moving" : ""}${l.reverse ? " rev" : ""}` }, svg));
    svgEl("circle", { cx: m.hub[0], cy: m.hub[1], r: 13, fill: "var(--card-background-color, #fff)", stroke: "var(--divider-color)", "stroke-width": 2 }, svg);
    svgEl("path", { d: `M${m.hub[0] - 2},${m.hub[1] - 8} L${m.hub[0] + 5},${m.hub[1] - 8} L${m.hub[0] + 1},${m.hub[1] - 1} L${m.hub[0] + 6},${m.hub[1] - 1} L${m.hub[0] - 4},${m.hub[1] + 9} L${m.hub[0] - 1},${m.hub[1] + 2} L${m.hub[0] - 6},${m.hub[1] + 2} Z`, fill: "var(--secondary-text-color)" }, svg);
    m.nodes.forEach((n) => {
      const [x, y] = n.at;
      svgEl("circle", { cx: x, cy: y, r: 32, fill: "var(--card-background-color, #fff)", stroke: n.color, "stroke-width": 3 }, svg);
      const g = svgEl("g", { transform: `translate(${x},${y})` }, svg);
      flowIcon(n.id, g, n.color, n.soc);
      svgEl("text", { x, y: y + 49, "text-anchor": "middle", class: "nv", fill: "var(--primary-text-color)" }, svg, n.value);
      svgEl("text", { x, y: y + 63, "text-anchor": "middle", class: "ns", fill: "var(--secondary-text-color)" }, svg, n.sub);
      if (n.note) svgEl("text", { x, y: y + 76, "text-anchor": "middle", class: "nn", fill: "var(--secondary-text-color)" }, svg, n.note);
    });
    m.plants.forEach((p, i) => svgEl("text", { x: 254, y: 40 + i * 14, class: "ns", fill: "var(--secondary-text-color)" }, svg, `${p.name} ${flowFmt(p.w)}`));
  }
}

[["powerengine-engine-card", PowerEngineEngineCard, "PowerEngine engine v2", "Engine v2's mode, why, the value of a stored kWh against the buy and sell lines, and what ends the mode."],
  ["powerengine-v2-plan-card", PowerEngineV2PlanCard, "PowerEngine engine v2 plan", "Engine v2's expected timeline and the value map."],
  ["powerengine-v2-health-card", PowerEngineV2HealthCard, "PowerEngine engine v2 health", "Engine v2's recalculations, flip-flops, everyday range and learned weights."],
  ["powerengine-engine-badge-card", PowerEngineEngineBadgeCard, "PowerEngine engine badge", "Active, Paused or Passive for one engine, with what that means (engine: v1 or v2)."],
  ["powerengine-v2-history-card", PowerEngineV2HistoryCard, "PowerEngine engine v2 history", "A day of engine v2: level as it ran against the expected level, the modes, prices and value, with a day picker."],
  ["powerengine-flow-card", PowerEngineFlowCard, "PowerEngine energy flow", "Solar, battery, grid, home and car with the energy moving between them (reads PowerEngine's own sensors)."],
  ["powerengine-chart-card", PowerEngineChartCard, "PowerEngine chart", "The plan, history, load and solar, and losses charts of the engine's sensors (chart: plan | history | load_solar | losses)."],
  ["powerengine-events-card", PowerEngineEventsCard, "PowerEngine events by month", "Grid-event and free-power totals by month; select a month for its days."],
  ["powerengine-engine-compare-card", PowerEngineEngineCompareCard, "PowerEngine engines compared", "What engine v1, engine v2 and the best possible would have saved on each of the last days."],
].forEach(([tag, cls, name, description]) => {
  if (typeof customElements !== "undefined" && !customElements.get(tag)) {
    customElements.define(tag, cls);
    window.customCards = window.customCards || [];
    window.customCards.push({ type: tag, name, description });
  }
});

if (typeof module !== "undefined") {
  module.exports = { groupOpen, HOUSE_GROUPS, TOPIC_GROUP, routerDraft, routerFromLegacy, withRouter, routerConfig, routerChannelConfig, routerProblem, routeCells, routesFromCells, notifyKinds, newChannelName, NOTIFY_KINDS, whatsappTargets, parseWhatsappTargets, withWhatsapp, catalogueAttrs, alexaSpeakerKinds, alexaTestPayload, ALEXA_TEST_EVENT, alexaDraft, parseHoursBefore, alexaSpeakerName, ALEXA_DEFAULT, v2HistoryProbe, chartLabels, spreadLabels, pickAnswered, pickWaiting, PICK_WAIT_MS, COMBINED_KEYS, v2Forecast, v2ForecastLastDay, v2HistoryReadout, V2_FLOWS, V2_HISTORY_HINT, runRows, REPLAN_EVENT, replanStatus, plannedImportP, hasUpdateService, roleNeed, setupRows, setupSummary, otherControllerValue, effectiveOtherController, guardRolesShown, otherControllerPrompt, testsPauseHint, OTHER_UNSET_PROMPT, GUARD_ROLES, v2Preview, previewLabel, previewBanner, V2_PREVIEW_LINE, historyDayPayload, shiftHistoryDay, demoNeedsReload, DEMO_WAIT, asBool, FEATURES, FEATURE_DEFAULTS, parseSignNote, readout, inUseFor, nowText, instantProblem, effectiveRole, suggestEntity, initialDraft, buildConfig, slugify, summariseAttribute, settingProblem, testSummary, dampingNote, configEntities, diagStates, diagFileName, scrubReport, reportFileName, reportIssueUrl, REPORT_TEMPLATE, diagHistoryIds, peRepos, refreshUpdates, versionLine, logRows, logWhen, escHtml, findRcEntities, controlEntities, chartPts, chartClose, chartWindow, chartTimeTicks, chartNiceTicks, chartAxisRange, chartSmoothPath, chartStepPath, chartReadout, chartModel, CHART_DEFS, flowNum, flowFmt, flowDuration, flowBatteryNote, flowFigures, flowModel, FLOW_ENTITIES, liveLine, TESTS, measuredText, simHistoryPlan, monthRange, topicPlan, roleNeed, matchesSearch, TOPICS, CARD_VERSION, waterfallRows, waterfallCustom, waterfallSteps, optTally, costsRange, costsDaily, costsHistoryRows, costsDayCount, costsRowLabel, costsLastDate, costsGrouping, costsGroups, costsGroupBars, costsEventDays, costsEventsOf, costsSummary, costsTodayInfo, costsBars, peParts, costsDayLabel, shownValue, firmwareUnused, sectionOpen, sectionsLoad, SECTIONS_KEY, overnightReadout, waterfallScale, pct, waterfallShortLabel, compactGbp, fillNames, peRunning, setupRows, setupSummary, demoView, demoEventPayload, configPath, showDemoLink, DEMO_DAYS, NOTIFY_EVENTS, SCREEN, NAME_FALLBACK, SITE_KINDS, SITE_WARNING, SITE_RETEST, siteInfo, siteFirmwareOptions, siteVariant, siteFromSelection, siteChooseInverter, siteNeedsWarning, siteDetectedLine, siteOptionLabel, freeLoadDraft, buildFreeLoads, DEVICE_INPUTS, deviceDraft, deviceNewId, buildDevices, deviceReadout,
  wizardDeviceName, wizardInUse, wizardOthers, wizardUsedEntities, wizardPlantFromDevice, wizardPlantId, EXPORT_FORMAT, EXPORT_VERSION, EXPORT_STATE_MAX, wizardInfo, wizardFacts, wizardMatch, wizardCandidates, wizardRoles, wizardSuggest, wizardPlantGuess, wizardMissing, wizardWatts, wizardSignCheck, wizardBalance, scrubText, buildCandidateExport, candidateFileName, wizardEnergyDevices,
  SYSTEM_DRAFT_KEY, systemKinds, systemItems, systemMissingParts, opsSet, opsRemove, opsUndoRemove, opsTag, opsSummary, applyOps, featuresLeftOut, buildApplyConfig, equipmentOf, systemFingerprint, overlayEquipment, systemImpact, systemDraftLoad, systemDraftSave,
  OVERRIDE_MODES, OVERRIDE_PERIODS, OVERRIDE_MAX_SLOTS, inverterWords, overrideEndOptions, overridePayload, overrideView, overrideSummary,
  v2WithProfiles, V2_PROFILES, uiEngine, profileDraft, profileList, profileBase, profileChanges, profileLoadFields, profileSaveFields, profileDeleteFields,
  ENGINE_SENSOR, V2_NOT_RUNNING, V2_NO_DATA, V2_MODES, v2Engine, v2Supported, v2Gate, valueBarGeometry, modeSubtitle, exitRows, engineCardView, timelineLayout, recentRows, scrollIntent, HISTORY_HOURS, V2_RECENT, sunLayout, levelAtHour, bandLabel, timelineHover,
  heatColour, valueMapGrid, mapCellAt, interpValue, offScaleReason, chartKeyHtml, chartHidden, CHART_KEYS, pathValueSeries, timelineValue, timelineLines, pathLines, mapReadoutText, planCardView, causeBars, causeLabel, comfortSummary, healthCardView,
  ENGINE_ICONS, engineIcon, refreshEngineIcons, engineBadge, BADGE_LINES, V2_HISTORY_DAY_EVENT, v2HistoryDayPayload, v2HistoryView, engineCompareView, approxNote, whyView, eventsView, eventsInRange, compareScoped, calibrationLine, gbp, COMPARE_WAITING,
  V1_SECTIONS, v2Same, engineGrouping, engineInUse, engineConfirm, cleanV2Block, engineFields, v2Problem, v2Contradictions, v2Values, comfortReadout, weightsReadout, floorsReadout };
}

// --- the new dashboard (card/new/) ---
(() => {
/* custom:powerengine-menu-card: a list of rows; each opens a page that slides in from the right and holds ordinary
 * dashboard cards. The back arrow and the phone's back gesture close it. Used by the new dashboard (pe_core/newdash.py).
 *   rows: [{name, icon, cards: [card configs]}]   title: optional heading above the list */

const MENU_CSS = `
  :host { display: block; }
  h3 { margin: 6px 4px 8px; font-size: 13px; font-weight: 600; color: var(--secondary-text-color); }
  ha-card { overflow: hidden; }
  button.row { display: flex; align-items: center; gap: 14px; width: 100%; min-height: 56px; padding: 8px 16px; border: 0;
    border-top: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); font: inherit; font-size: 15px;
    text-align: left; cursor: pointer; }
  button.row:first-child { border-top: 0; }
  button.row span { flex: 1; }
  button.row ha-icon { color: var(--secondary-text-color); }
  /* a sheet over the page that lets the theme show: its background image where it has one, else the page behind, frosted */
  .page { position: fixed; inset: 0; z-index: 6; display: flex; flex-direction: column; color: var(--primary-text-color);
    background: var(--lovelace-background, color-mix(in srgb, var(--primary-background-color) 78%, transparent));
    -webkit-backdrop-filter: blur(22px) saturate(1.2); backdrop-filter: blur(22px) saturate(1.2); }
  .page.in { animation: pe-in .22s ease-out; }
  .page.out { animation: pe-in .18s ease-in reverse forwards; }
  @keyframes pe-in { from { transform: translateX(100%); } to { transform: none; } }
  @media (prefers-reduced-motion: reduce) { .page.in, .page.out { animation: none; } }
  .bar { display: flex; align-items: center; gap: 8px; padding: calc(env(safe-area-inset-top, 0px) + 6px) 8px 6px;
    background: color-mix(in srgb, var(--primary-background-color) 35%, transparent); border-bottom: 1px solid var(--divider-color); }
  .bar button { width: 44px; height: 44px; border: 0; background: none; color: inherit; cursor: pointer; }
  .bar b { font-size: 18px; font-weight: 500; }
  .body { flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 12px 12px calc(env(safe-area-inset-bottom, 0px) + 24px); }
  .body .in-col { display: flex; flex-direction: column; gap: 12px; max-width: 1100px; margin: 0 auto; }
`;

/** A card as the dashboard would make it (with its `visibility` rules where Home Assistant's own wrapper exists). */
async function peCreateCard(config, hass) {
  if (customElements.get("hui-card")) {
    const el = document.createElement("hui-card");
    el.hass = hass;
    el.config = config;
    if (el.load) el.load();
    return el;
  }
  const helpers = await window.loadCardHelpers();
  const el = helpers.createCardElement(config);
  el.hass = hass;
  return el;
}

class PowerEngineMenuCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    if (!config || !Array.isArray(config.rows)) throw new Error("rows is needed");
    this._config = config;
    this._children = [];
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    const root = this.shadowRoot;
    root.textContent = "";
    const style = document.createElement("style");
    style.textContent = MENU_CSS;
    root.appendChild(style);
    if (config.title) {
      const h = document.createElement("h3");
      h.textContent = config.title;
      root.appendChild(h);
    }
    const card = document.createElement("ha-card");
    config.rows.forEach((row) => {
      const b = document.createElement("button");
      b.className = "row";
      const icon = document.createElement("ha-icon");
      icon.setAttribute("icon", row.icon || "mdi:chevron-right");
      const name = document.createElement("span");
      name.textContent = row.name;
      const chev = document.createElement("ha-icon");
      chev.setAttribute("icon", "mdi:chevron-right");
      b.append(icon, name, chev);
      b.addEventListener("click", () => this.open(row));
      card.appendChild(b);
    });
    root.appendChild(card);
  }

  set hass(hass) {
    this._hass = hass;
    (this._children || []).forEach((c) => { c.hass = hass; });
  }

  getCardSize() { return (this._config && this._config.rows.length) || 1; }

  async open(row) {
    if (this._page) return;
    const id = `pe${(PowerEngineMenuCard.opened = (PowerEngineMenuCard.opened || 0) + 1)}`;
    const page = document.createElement("div");
    page.className = "page in";
    page.addEventListener("animationend", () => page.classList.remove("in"), { once: true });   // no transform left behind
    const bar = document.createElement("div");
    bar.className = "bar";
    const back = document.createElement("button");
    back.setAttribute("aria-label", "Back");
    const arrow = document.createElement("ha-icon");
    arrow.setAttribute("icon", "mdi:arrow-left");
    back.appendChild(arrow);
    const title = document.createElement("b");
    title.textContent = row.name;
    bar.append(back, title);
    const body = document.createElement("div");
    body.className = "body";
    const col = document.createElement("div");
    col.className = "in-col";
    body.appendChild(col);
    page.append(bar, body);
    this.shadowRoot.appendChild(page);
    this._page = page;
    history.pushState({ ...(history.state || {}), peSub: id }, "");
    this._pop = () => {
      if (history.state && history.state.peSub === id) return;     // something opened over this page (a dialog) has closed
      if (this._unsaved() && !window.confirm("Leave without saving your changes?")) { history.pushState({ ...(history.state || {}), peSub: id }, ""); return; }
      this.close();
    };
    window.addEventListener("popstate", this._pop);
    back.addEventListener("click", () => history.back());
    for (const config of row.cards) {
      const el = await peCreateCard(config, this._hass);
      if (this._page !== page) return;
      this._children.push(el);
      col.appendChild(el);
    }
  }

  /** Has a card on the open page got changes that leaving would lose? */
  _unsaved() {
    return (this._children || []).some((c) => [c, c._element, c.firstElementChild].some((x) => x && x.peUnsaved));
  }

  close() {
    const page = this._page;
    if (!page) return;
    this._page = null;
    window.removeEventListener("popstate", this._pop);
    this._children = [];
    page.classList.add("out");
    setTimeout(() => page.remove(), 190);
  }

  disconnectedCallback() {
    if (this._page) { this._page.remove(); this._page = null; this._children = []; }
    window.removeEventListener("popstate", this._pop);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-menu-card")) {
  customElements.define("powerengine-menu-card", PowerEngineMenuCard);
}
/* custom:powerengine-page-card: a whole page of the new dashboard (a panel view), so that it can use a wide screen. One
   column, in the order top, left, right, until there is room for the left and right cards side by side. Each card keeps
   its `grid_options.columns` (of 12), as it would in a section. */

/* The width is measured rather than asked of CSS (`container-type`), which would trap the pages that slide over this one
   (the menu card's, fixed to the screen) inside the column. */
const PE_PAGE_MID = 700, PE_PAGE_WIDE = 1100;

const PE_PAGE_CSS = `
  :host { display: block; }
  .page { display: flex; flex-direction: column; gap: 8px; padding: 8px 8px 24px; margin: 0 auto; max-width: 520px; }
  .grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 8px; align-content: start; min-width: 0; }
  .grid:empty { display: none; }
  .page.mid { max-width: 760px; }
  .page.mid.one { max-width: 1500px; }
  .page.wide.two { display: grid; max-width: 1500px; align-items: start; gap: 8px 16px;
    grid-template-columns: clamp(480px, calc((100vh - 230px) * 0.82), 50%) minmax(0, 780px); justify-content: center; }
  .page.wide.two .top { grid-column: 1 / -1; }
`;

const peWidthClasses = (width) => ({ mid: width >= PE_PAGE_MID, wide: width >= PE_PAGE_WIDE });

/* A section never draws a tile narrower than half (its least width, unless it is upright), whatever it asks for: narrower,
   its name and state are cut to a letter or two. */
const peSpan = (config) => {
  const c = config && config.grid_options && config.grid_options.columns;
  const least = config && config.type === "tile" && !config.vertical ? 6 : 1;
  return c === undefined || c === "full" ? 12 : Math.max(least, Math.min(12, Number(c) || 12));
};

class PowerEnginePageCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    if (!config || !Array.isArray(config.left)) throw new Error("left is needed");
    this._config = config;
    this._children = [];
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `<style>${PE_PAGE_CSS}</style><div class="page"><div class="grid top"></div><div class="grid left"></div><div class="grid right"></div></div>`;
    this.shadowRoot.querySelector(".page").classList.add((config.right || []).length ? "two" : "one");
    this._fit();
    this._build();
  }

  connectedCallback() {
    if (typeof ResizeObserver === "undefined") return;
    this._ro = new ResizeObserver(() => this._fit());
    this._ro.observe(this);
  }

  disconnectedCallback() { if (this._ro) this._ro.disconnect(); }

  _fit() {
    const page = this.shadowRoot && this.shadowRoot.querySelector(".page");
    if (!page) return;
    for (const [name, on] of Object.entries(peWidthClasses(this.clientWidth))) page.classList.toggle(name, on);
  }

  async _build() {
    const config = this._config;
    for (const part of ["top", "left", "right"]) {
      const box = this.shadowRoot.querySelector(`.${part}`);
      // the places are made first, so that cards arriving in any order stay in theirs
      const slots = (config[part] || []).map((card) => {
        const slot = document.createElement("div");
        slot.style.cssText = `grid-column: span ${peSpan(card)}; min-width: 0`;
        box.appendChild(slot);
        return [slot, card];
      });
      for (const [slot, card] of slots) {
        const el = await peCreateCard(card, this._hass);
        if (this._config !== config) return;
        if (this._hass) el.hass = this._hass;
        this._children.push(el);
        // a card its own rules hide takes no room
        el.addEventListener("card-visibility-changed", () => { slot.style.display = el.hidden ? "none" : ""; });
        slot.appendChild(el);
        slot.style.display = el.hidden ? "none" : "";
      }
    }
  }

  set hass(hass) {
    this._hass = hass;
    (this._children || []).forEach((c) => { c.hass = hass; });
  }

  getCardSize() { return 20; }
}

if (typeof module !== "undefined" && module.exports) module.exports = { peSpan, peWidthClasses };

if (typeof customElements !== "undefined" && !customElements.get("powerengine-page-card")) {
  customElements.define("powerengine-page-card", PowerEnginePageCard);
}
/* The picture on the new dashboard's Now page: the house, what it has, the sun and weather as they are, and energy moving
 * along its cables. `peMakePicture(T, env)` is given three.js and a description of the house and its readings:
 *   env.world   {t: hours, weather: "Clear"|"Cloudy"|"Rain", yaw, problem, facing: "home"}, kept up to date by the card
 *   env.facing  the direction the solar panels face, degrees from north        env.sunAt(t) -> {el, az, v: [e, n, up]}
 *   env.read()  {solar, home, grid (+ buying), batt (+ supplying), car, soc}, kW and %, null when unknown
 *   env.hasSolar, env.hasCar, env.visitors (booleans), env.onTap(name)
 * Returns {el, update(), frame(dt), surprise(), render()}. The visitors are in picture-life.js, joined on by the build. */
function peMakePicture(T, env) {
const world = env.world;
const FACING = { get home() { return env.facing; } };
const at = () => ({ ...env.read(), act: "x" }), socAt = () => env.read().soc;
const sunAt = (t) => env.sunAt(t);
const AN = { x: ["", "#2fc98a"] };
const kw = (v) => (v === null || v === undefined ? "?" : Math.abs(v) < 0.005 ? "–" : Math.abs(v) < 0.08 ? `${Math.round(Math.abs(v) * 1000)} W` : `${Math.abs(v).toFixed(1)} kW`);
const hhmm = (h) => `${String(Math.floor(h) % 24).padStart(2, "0")}:${String(Math.floor((h % 1) * 60)).padStart(2, "0")}`;
const mix = (a, b, k) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(a.substr(i, 2), 16) * (1 - k) + parseInt(b.substr(i, 2), 16) * k).toString(16).padStart(2, "0")).join("");
/* ---------- the picture: one matte "scale model" style, lit by the real sun ---------- */
const W = 360, HT = 440;
const col = c => new T.Color(c), lerpC = (a,b,k) => col(a).lerp(col(b), k);
const rad = d => d*Math.PI/180;
let R3, SC3, CAM, HOUSE, BLD, FIXED = {}, dyn, flows = [], built = false, frameT = 0, rainT0 = null, wet = 0, shut = 0, dragged = false;
const BS = .72, BX = -.77, BZ = -.64;                           // the house: its size and where it stands
const ROOT = document.createElement("div");
ROOT.style.cssText = `position:relative;width:100%;aspect-ratio:${W}/${HT};touch-action:pan-y;overflow:hidden;user-select:none`;

const mat = (c, o={}) => new T.MeshStandardMaterial({color:c, roughness:.85, metalness:0, ...o});
const flat = (c, o={}) => new T.MeshBasicMaterial({color:c, ...o});
function add(parent, geo, m, x=0,y=0,z=0, shadow=true){ const o = new T.Mesh(geo, m); o.position.set(x,y,z); o.castShadow = shadow; o.receiveShadow = true; parent.add(o); return o; }
/* a box with softened edges, standing on y */
function soft(parent, w,h,d, m, x,y,z, r=.08){
 const s = new T.Shape(), a=-w/2+r, b=w/2-r;
 s.moveTo(a,0); s.lineTo(b,0); s.quadraticCurveTo(w/2,0,w/2,r); s.lineTo(w/2,h-r); s.quadraticCurveTo(w/2,h,b,h); s.lineTo(a,h); s.quadraticCurveTo(-w/2,h,-w/2,h-r); s.lineTo(-w/2,r); s.quadraticCurveTo(-w/2,0,a,0);
 const g = new T.ExtrudeGeometry(s, {depth:d-2*r, bevelEnabled:true, bevelThickness:r, bevelSize:r*.6, bevelSegments:2, curveSegments:4});
 g.translate(0,0,-(d-2*r)/2); return add(parent, g, m, x,y,z);
}
function strut(parent, a, b, r, m){ const A = new T.Vector3(...a), B = new T.Vector3(...b), d = B.clone().sub(A);
 const o = add(parent, new T.CylinderGeometry(r,r,d.length(),6), m); o.position.copy(A).addScaledVector(d,.5); o.quaternion.setFromUnitVectors(new T.Vector3(0,1,0), d.normalize()); return o; }

function build(){
 R3 = new T.WebGLRenderer({antialias:true, alpha:true}); R3.setPixelRatio(Math.min(2, devicePixelRatio||1)); R3.setSize(W,HT,false);
 R3.shadowMap.enabled = true; R3.shadowMap.type = T.PCFSoftShadowMap;
 R3.domElement.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
 SC3 = new T.Scene(); CAM = new T.PerspectiveCamera(28, W/HT, 1, 200);
 FIXED.hemi = new T.HemisphereLight(0xdcecff, 0x6b6250, 1.6); SC3.add(FIXED.hemi);
 const s = new T.DirectionalLight(0xfff2da, 2.2); s.castShadow = true; s.shadow.mapSize.set(1024,1024); s.shadow.radius = 4; s.shadow.bias = -.0006; s.shadow.normalBias = .04;
 Object.assign(s.shadow.camera, {left:-14,right:14,top:14,bottom:-14,near:1,far:60}); FIXED.sun = s; SC3.add(s);

 /* the ground: a rounded model base */
 FIXED.grass = mat("#86b56a"); const soil = mat("#7a6450");
 add(SC3, new T.CylinderGeometry(11,11,.35,80), FIXED.grass, 0,-.175,0, false);
 add(SC3, new T.CylinderGeometry(11,9.9,1.1,80), soil, 0,-.9,0, false);

 /* the house and everything that turns with it: front (+z) faces the way the panels face */
 HOUSE = new T.Group(); SC3.add(HOUSE);
 const wall = mat("#efe6d8"), brick = mat("#b0644c"), trim = mat("#ffffff"), roof = mat("#4a5262"), stone = mat("#cbc4b8");
 FIXED.panes = []; FIXED.night = 0;                             // each window has its own light (picture-acts.js)
 const WD = 8, DP = 6.2, H1 = 5.3, P40 = rad(40), rise = DP/2*Math.tan(P40);
 BLD = new T.Group(); BLD.scale.setScalar(BS); BLD.position.set(BX,0,BZ); HOUSE.add(BLD);
 soft(BLD, WD+.2, .5, DP+.2, stone, 0,0,0);
 soft(BLD, WD, H1*.5, DP, brick, 0,.2,0);
 soft(BLD, WD, H1*.5, DP, wall, 0,.2+H1*.5,0);
 soft(BLD, WD+.14, .16, DP+.14, trim, 0,H1*.5+.14,0, .04);
 const top = H1+.15;
 /* gables */
 const tri = new T.Shape(); tri.moveTo(-DP/2,0); tri.lineTo(DP/2,0); tri.lineTo(0,rise); tri.closePath();
 const gg = new T.ExtrudeGeometry(tri, {depth:WD-.02, bevelEnabled:false}); gg.translate(0,0,-(WD-.02)/2); gg.rotateY(Math.PI/2); add(BLD, gg, wall, 0,top,0);
 /* roof slopes */
 const run = DP/2+.45, len = run/Math.cos(P40);
 for (const side of [1,-1]){ const g = new T.Group(); g.position.set(0, top+rise+.12, 0); g.rotation.x = side*P40; BLD.add(g);
  add(g, new T.BoxGeometry(WD+.7, .2, len), roof, 0,0, side*len/2);
  for (let k=1;k<7;k++) add(g, new T.BoxGeometry(WD+.72,.03,.05), mat("#3d4554"), 0,.11, side*k*len/7, false);
  add(g, new T.BoxGeometry(WD+.78,.16,.14), trim, 0,-.04, side*len);
  if (side===1) { FIXED.panel = mat("#1f3f78", {roughness:.25, metalness:.35, emissive:"#3d86ff", emissiveIntensity:0});
   for (let r=0;r<2;r++) for (let c=0;c<5;c++){ const x = -2.85+c*1.425, z = .95+r*1.55;
    add(g, new T.BoxGeometry(1.34,.1,1.46), trim, x,.17,z); add(g, new T.BoxGeometry(1.24,.04,1.36), FIXED.panel, x,.23,z, false);
    add(g, new T.BoxGeometry(.03,.02,1.36), mat("#6d8fc4"), x,.26,z, false); } } }
 add(BLD, new T.BoxGeometry(WD+.72,.18,.34), mat("#353d4b"), 0, top+rise+.2, 0);
 /* chimney */
 soft(BLD, .9, 2.2, .7, brick, 2.7, top+rise-1.2, -.9); soft(BLD, 1.05,.2,.85, stone, 2.7, top+rise+1, -.9, .04);
 for (const x of [2.5,2.9]) add(BLD, new T.CylinderGeometry(.13,.16,.4,10), mat("#c5784f"), x, top+rise+1.38, -.9);
 /* windows: frame, glass, bar, sill */
 const win = (x,y,z,ry,w=1.35,h=1.25) => { const g = new T.Group(); g.position.set(x,y,z); g.rotation.y = ry; BLD.add(g);
  add(g, new T.BoxGeometry(w+.18,h+.18,.1), trim, 0,0,.01); const glass = mat("#5d7f9e", {roughness:.25, metalness:.1, emissive:"#ffc56b", emissiveIntensity:0}); FIXED.panes.push({g, m:glass, w, h, lit:1});
  add(g, new T.BoxGeometry(w,h,.06), glass, 0,0,.06, false);
  add(g, new T.BoxGeometry(.07,h,.04), trim, 0,0,.1, false); add(g, new T.BoxGeometry(w+.32,.12,.28), stone, 0,-h/2-.12,.1); };
 for (const [z,ry] of [[DP/2,0],[-DP/2,Math.PI]]) { for (const x of [-2.5,0,2.5]) win(x,4.1,z,ry, x===0?.9:1.4); win(-2.4,1.5,z,ry,1.7); win(2.4,1.5,z,ry,1.7); }
 for (const [x,ry] of [[WD/2,Math.PI/2],[-WD/2,-Math.PI/2]]) for (const z of [-1.35,1.35]) { win(x,4.1,z,ry,1.05); win(x,1.5,z,ry,1.05); }
 /* door and porch */
 soft(BLD, 1.3, 2.3, .14, trim, 0,.2, DP/2+.02, .03); soft(BLD, 1.05, 2.15, .14, mat("#2c6c7e"), 0,.2, DP/2+.07, .03);
 add(BLD, new T.SphereGeometry(.07,8,8), mat("#e8c56a",{metalness:.6}), .32,1.3,DP/2+.17);
 const porch = add(BLD, new T.BoxGeometry(2,.14,.9), roof, 0,2.72,DP/2+.4); porch.rotation.x = .18;
 soft(BLD, 1.8,.16,.9, stone, 0,0,DP/2+.5, .04);
 /* drive, path, garden: everything squared to the house */
 add(HOUSE, new T.BoxGeometry(3.2,.07,9), mat("#bdb6aa"), 1.7,.035,6.3, false);
 add(HOUSE, new T.BoxGeometry(.9,.06,4.6), stone, BX,.03,3.9, false);
 const leaf = [mat("#5f9455",{flatShading:true}), mat("#76a85c",{flatShading:true})], clip = mat("#4f8247"), bark = mat("#7d5d43");
 /* clipped hedge round the edge, open where the drive leaves */
 const gate = Math.atan2(1.7, 10.4), half = .2, GAP = -1.08;
 for (let i=0, N=44; i<N; i++){ const a = gate + half + (i+.5)/N*(2*Math.PI-2*half); if (Math.abs(Math.atan2(Math.sin(a-GAP), Math.cos(a-GAP))) < .1) continue; const seg = soft(HOUSE, 2*Math.PI*10.45/N*.9, .62, .55, clip, Math.sin(a)*10.45, 0, Math.cos(a)*10.45, .2); seg.rotation.y = a; }
 for (const side of [-1,1]) { const a = gate + side*half; soft(HOUSE, .55,1.15,.55, stone, Math.sin(a)*10.45, 0, Math.cos(a)*10.45, .1); }
 const bloom = ["#ff7aa2","#ffd23e","#ffffff","#b98cff","#ff9b52"].map(c=>mat(c));
 const bed = (x0,z0,nx) => { for (let i=0;i<nx;i++) for (let k=0;k<2;k++){ const x=x0+i*.42+(k?.2:0), z=z0+k*.38; strut(HOUSE,[x,0,z],[x,.32,z],.025,leaf[0]); add(HOUSE, new T.IcosahedronGeometry(.13,0), bloom[(i+k*2)%5], x,.38,z); } };
 bed(-5.6,7.6,5); bed(-6.6,2.4,3);
 const tree = (x,z,s) => { add(HOUSE, new T.CylinderGeometry(.16*s,.24*s,1.7*s,7), bark, x,.85*s,z); add(HOUSE, new T.IcosahedronGeometry(1.25*s,1), leaf[0], x,2.4*s,z); add(HOUSE, new T.IcosahedronGeometry(.85*s,1), leaf[1], x+.4*s,3.3*s,z+.2*s); };
 tree(-3.4,-8.2,.95); tree(-8.4,-3.2,.8); tree(-6.6,-6.4,.7);

 /* the topiary: a small tyrannosaurus, on its own two feet */
 const dino = new T.Group(); dino.position.set(8,0,5); dino.rotation.y = -2.27; FIXED.dino = dino;
 const bod = new T.Group(); bod.position.y = -.55; dino.add(bod); dino.scale.setScalar(1.3); HOUSE.add(dino);
 const hedge = mat("#4c8a45",{flatShading:true}), white = mat("#ffffff", {emissive:"#fff3a0", emissiveIntensity:0}), black = mat("#1b1f27"); FIXED.dinoEyes = white; FIXED.dinoSkin = hedge; hedge.emissive.set("#2a7a45");
 const blob = (x,y,z,rx,ry,rz,m=hedge,tilt=0) => { const o = add(bod, new T.IcosahedronGeometry(1,2), m, x,y,z); o.scale.set(rx,ry,rz); o.rotation.z = tilt; return o; };
 for (const z of [-.24,.24]) { blob(.05,.95,z,.2,.42,.18); blob(.22,.68,z,.3,.12,.18); }
 blob(-.05,1.45,0,.72,.48,.42,hedge,.45);
 blob(.45,1.92,0,.3,.5,.28,hedge,-.45); blob(.82,2.35,0,.52,.3,.32); blob(.95,2.07,0,.38,.11,.24,hedge,-.25);
 const tail = add(bod, new T.ConeGeometry(.33,1.55,9), hedge, -1.05,1.22,0); tail.rotation.z = Math.PI/2+.22;
 for (const z of [-.34,.34]) { blob(.58,1.55,z,.26,.08,.08,hedge,-.5); add(bod, new T.SphereGeometry(.09,10,8), white, .95,2.47,z*.78); add(bod, new T.SphereGeometry(.045,8,6), black, 1.02,2.48,z*.94); }
 for (let i=0;i<5;i++) add(bod, new T.ConeGeometry(.05,.13,5), white, .72+i*.13, 2.14, .2, false).rotation.x = Math.PI;

 const carFrom = HOUSE.children.length;
 /* the roadster: red, soft top down, two seats and room for a duck */
 const car = new T.Group(); car.position.set(1.75,.07,7.5); car.rotation.y = Math.PI/2; car.scale.setScalar(1.02); HOUSE.add(car);
 const paint = mat("#d81f2a", {roughness:.28, metalness:.25}), dark = mat("#262a33"), hide = mat("#c9a57b"), chrome = mat("#d5dae2",{metalness:.8, roughness:.25});
 const profile = (draw, depth, m, bevel, z=0) => { const sh = new T.Shape(); draw(sh); const g = new T.ExtrudeGeometry(sh,{depth, bevelEnabled:true, bevelThickness:bevel, bevelSize:bevel, bevelSegments:4, curveSegments:12}); g.translate(0,0,-depth/2); return add(car, g, m, 0,0,z); };
 profile(q => { q.moveTo(-1.95,.42); q.lineTo(1.95,.42); q.quadraticCurveTo(2.2,.46,2.16,.66); q.quadraticCurveTo(2,.92,1.2,1); q.lineTo(.55,1.02); q.lineTo(.45,.62); q.lineTo(-.95,.62); q.lineTo(-1.05,1.04); q.quadraticCurveTo(-1.9,1.1,-2.08,.82); q.quadraticCurveTo(-2.16,.45,-1.95,.42); }, 1.5, paint, .13);
 for (const z of [-.72,.72]) profile(q => { q.moveTo(-1.05,.6); q.lineTo(.55,.6); q.lineTo(.55,1.02); q.quadraticCurveTo(-.25,.9,-1.05,1.04); q.closePath(); }, .12, paint, .05, z);
 add(car, new T.BoxGeometry(1.4,.05,1.34), dark, -.25,.7,0);
 for (const z of [-.36,.36]) { soft(car, .5,.2,.46, hide, -.45,.68,z, .08); const b = soft(car, .2,.66,.46, hide, -.78,.72,z, .08); b.rotation.z = .12; add(car, new T.SphereGeometry(.14,12,10), hide, -.86,1.44,z); }
 add(car, new T.TorusGeometry(.19,.035,8,20), dark, .25,1.05,.36).rotation.set(0,Math.PI/2-.0,0);
 const screen = add(car, new T.BoxGeometry(.05,.56,1.42), mat("#bfe3ff",{transparent:true, opacity:.45, roughness:.1}), .5,1.27,0, false); screen.rotation.z = .5;
 for (const z of [-.72,.72]) strut(car,[.64,1.02,z],[.36,1.53,z],.04,chrome); strut(car,[.36,1.53,-.72],[.36,1.53,.72],.04,chrome);
 const tyre = mat("#1b1f27");
 for (const x of [-1.38,1.38]) for (const z of [-.82,.82]) { add(car, new T.CylinderGeometry(.43,.43,.3,24), tyre, x,.43,z).rotation.x = Math.PI/2; add(car, new T.CylinderGeometry(.24,.24,.33,16), chrome, x,.43,z).rotation.x = Math.PI/2; }
 for (const z of [-.5,.5]) { add(car, new T.SphereGeometry(.15,12,10), flat("#fff6cf"), 2.1,.74,z, false); add(car, new T.BoxGeometry(.08,.14,.34), flat("#8d1016"), -2.19,.82,z, false); }
 /* the soft top folds up from behind the seats */
 const hood = new T.Group(); hood.position.set(-1.05,1.02,0); car.add(hood); FIXED.hood = hood;
 const canvas = mat("#2e2b31",{roughness:1});
 { const sh = new T.Shape(); sh.moveTo(0,0); sh.quadraticCurveTo(.12,.66,.6,.66); sh.lineTo(1.42,.53); sh.lineTo(1.42,.44); sh.lineTo(.62,.56); sh.quadraticCurveTo(.26,.54,.17,0); sh.closePath();
   const g = new T.ExtrudeGeometry(sh,{depth:1.46, bevelEnabled:true, bevelThickness:.04, bevelSize:.03, bevelSegments:2}); g.translate(0,0,-.73); add(hood, g, canvas); }
 FIXED.stowed = soft(car, .42,.2,1.5, canvas, -1.2,1,0, .09);
 FIXED.water = add(car, new T.BoxGeometry(1.42,1,1.3), mat("#49a9e8",{transparent:true, opacity:.72, roughness:.1, metalness:.2}), -.25,.72,0, false);
 const duck = new T.Group(); duck.position.set(-.1,.8,0); car.add(duck); FIXED.duck = duck;
 const yellow = mat("#ffd21f",{roughness:.4});
 add(duck, new T.SphereGeometry(.24,14,12), yellow, 0,0,0).scale.set(1.2,.8,.9); add(duck, new T.SphereGeometry(.15,14,12), yellow, .17,.24,0); add(duck, new T.ConeGeometry(.07,.16,8), mat("#ff8a1f"), .34,.22,0).rotation.z = -Math.PI/2;
 for (const z of [-.09,.09]) add(duck, new T.SphereGeometry(.03,8,6), black, .28,.29,z);

 /* charger post by the drive */
 soft(HOUSE, .42,1.5,.36, mat("#f3f4f6"), 3.75,0,6.4, .1);
 FIXED.ring = flat("#8892a0"); add(HOUSE, new T.TorusGeometry(.12,.035,8,24), FIXED.ring, 3.75,1.12,6.6, false);

 FIXED.carBits = HOUSE.children.slice(carFrom);

 /* battery cabinet and the inverter, out on their own stands, turned towards us */
 const stand = (x,z) => { const g = new T.Group(); g.position.set(x,0,z); g.rotation.y = .87; HOUSE.add(g); soft(g, 2.1,.18,1.25, stone, 0,0,0, .04); return g; };
 const cab = stand(8.15,-4.25);
 soft(cab, 1.75,3.1,.9, mat("#eef1f4",{roughness:.4, metalness:.1}), 0,.18,0, .16);
 add(cab, new T.BoxGeometry(1.2,2.35,.04), mat("#232c3d"), 0,1.65,.46, false);
 FIXED.bars = [...Array(5)].map((_,i) => ({x:0, m:add(cab, new T.BoxGeometry(1,.34,.05), flat("#19d3ac"), 0, .72+i*.44, .5, false)}));
 const inv = stand(5.7,.2);
 soft(inv, 1.6,1.75,.65, mat("#f6f7f9",{roughness:.35, metalness:.15}), 0,.18,0, .14);
 soft(inv, 1.7,.14,.75, mat("#3a4356"), 0,1.93,0, .04);
 add(inv, new T.BoxGeometry(1.05,.5,.03), mat("#1d2536"), 0,1.38,.335, false);
 FIXED.led = flat("#2fc98a"); add(inv, new T.BoxGeometry(.75,.13,.03), FIXED.led, 0,1.38,.36, false);
 for (let i=0;i<5;i++) add(inv, new T.BoxGeometry(1,.035,.03), mat("#c3c9d2"), 0,.45+i*.11,.335, false);

 /* the pylon */
 FIXED.steel = mat("#46536b", {roughness:.5, metalness:.45, emissive:"#7e93c0", emissiveIntensity:0});
 const py = new T.Group(); py.position.set(2.1,0,-8.8); py.rotation.y = .87; py.scale.setScalar(.74); HOUSE.add(py);
 const at4 = (i,y) => { const k = 1.45*(1-y/10.5); return [(i===0||i===3?-1:1)*k, y, (i<2?-1:1)*k]; };
 for (let i=0;i<4;i++){ const j=(i+1)%4; strut(py, at4(i,0), at4(i,8), .15, FIXED.steel);
  [0,2.2,4.3,6.2].forEach((y,m)=>{ const y2 = [2.2,4.3,6.2,8][m]; strut(py, at4(i,y), at4(j,y2), .065, FIXED.steel); strut(py, at4(j,y), at4(i,y2), .065, FIXED.steel); strut(py, at4(i,y2), at4(j,y2), .07, FIXED.steel); }); }
 strut(py,[0,7.9,0],[0,9.4,0],.13,FIXED.steel);
 for (const [y,w] of [[7.2,2.1],[8.5,1.6]]) { strut(py,[0,y,-w],[0,y,w],.13,FIXED.steel); for (const z of [-w,w]) { strut(py,[0,y,z],[0,y-.55,z],.05,FIXED.steel); add(py, new T.CylinderGeometry(.17,.17,.26,10), mat("#8fd3c4"), 0,y-.64,z); } }

 /* the cables, always there; they light up when something flows. Each starts or ends at the inverter */
 const y = .16, V = a => new T.Vector3(...a);
 FIXED.cables = {
  grid: [[2.4,y,-8],[3.9,y,-6.8],[3.9,y,-1.6],[5.2,.45,-.1]],
  batt: [[6.3,.45,-.1],[8.1,y,-.5],[8.1,y,-3.4],[8.15,.45,-3.9]],
  car:  [[5.6,.45,.75],[5,y,1.8],[3.85,y,6],[3.55,.3,6.55],[2.55,.75,7.2]],
  home: [[5,.45,0],[4.4,y,-.9],[3,y,-.9],[2.1,.55,-.9]],
  solar:[[1.75,3.9,1.75],[1.75,3.6,2],[1.75,y,2],[1.95,y,2.5],[4,y,2.5],[5,.45,.7]]};
 soft(HOUSE, .25,.7,.6, mat("#d9dde3"), 2.2,.2,-.9, .05);
 const casing = mat("#232a39",{roughness:.6});
 FIXED.paths = {}; FIXED.casings = {};
 for (const [k,pts] of Object.entries(FIXED.cables)) { const path = new T.CurvePath(); const v = pts.map(V);
  /* straight runs with rounded corners */
  let from = v[0]; for (let i=1;i<v.length;i++){ const b = v[i], inn = b.clone().sub(from), r = Math.min(.45, inn.length()/2);
   if (i===v.length-1) { path.add(new T.LineCurve3(from,b)); break; }
   const out = v[i+1].clone().sub(b), a = b.clone().addScaledVector(inn.normalize(),-r), c = b.clone().addScaledVector(out.clone().normalize(), Math.min(.45,out.length()/2));
   path.add(new T.LineCurve3(from,a)); path.add(new T.QuadraticBezierCurve3(a,b,c)); from = c; }
  FIXED.paths[k] = path; FIXED.casings[k] = add(HOUSE, new T.TubeGeometry(path, 120, .13, 8), casing, 0,0,0, false); }

 FIXED.glowTex = (() => { const c = document.createElement("canvas"); c.width = c.height = 64; const g = c.getContext("2d"), r = g.createRadialGradient(32,32,2,32,32,32);
  r.addColorStop(0,"rgba(255,255,255,1)"); r.addColorStop(.35,"rgba(255,255,255,.45)"); r.addColorStop(1,"rgba(255,255,255,0)"); g.fillStyle = r; g.fillRect(0,0,64,64); return new T.CanvasTexture(c); })();

 /* sun, its path, moon, stars, weather */
 const halo = (inner, outer) => { const c = document.createElement("canvas"); c.width = c.height = 128; const g = c.getContext("2d"), r = g.createRadialGradient(64,64,6,64,64,64);
  r.addColorStop(0,inner); r.addColorStop(1,outer); g.fillStyle = r; g.fillRect(0,0,128,128); return new T.CanvasTexture(c); };
 FIXED.sunBall = new T.Group(); add(FIXED.sunBall, new T.SphereGeometry(.45,24,16), flat("#ffd23e"), 0,0,0, false);
 FIXED.halo = new T.Sprite(new T.SpriteMaterial({map:halo("rgba(255,228,140,.95)","rgba(255,228,140,0)"), depthWrite:false, transparent:true})); FIXED.halo.scale.set(3.2,3.2,1); FIXED.sunBall.add(FIXED.halo); SC3.add(FIXED.sunBall);
 const mc = document.createElement("canvas"); mc.width = mc.height = 128; { const g = mc.getContext("2d"); g.shadowColor = "#fff6d0"; g.shadowBlur = 14; g.fillStyle = "#f6f1da"; g.beginPath(); g.arc(64,64,34,0,7); g.fill(); g.shadowBlur = 0; g.globalCompositeOperation = "destination-out"; g.beginPath(); g.arc(80,52,30,0,7); g.fill(); }
 FIXED.moon = new T.Sprite(new T.SpriteMaterial({map:new T.CanvasTexture(mc), transparent:true, depthWrite:false})); FIXED.moon.scale.set(3,3,1); SC3.add(FIXED.moon);
 FIXED.cloud = mat("#ffffff", {flatShading:false, transparent:true, opacity:.93});
 FIXED.clouds = [...Array(7)].map((_,i) => { const g = new T.Group(); [[0,0,0,1.15],[-1.1,-.25,.1,.8],[1.15,-.2,-.1,.85],[.35,.45,0,.8]].forEach(([x,y,z,r]) => add(g, new T.IcosahedronGeometry(r,2), FIXED.cloud, x,y,z, false)); g.scale.set(1,.7,1);
  g.userData = {u:i*4.3+2, d:6+(i%3)*2, y:13+(i%4)*.8}; SC3.add(g); return g; });
 const drops = []; for (let i=0;i<420;i++){ const a = i*2.39996, r = 11*Math.sqrt((i+.5)/420), y = (i*7.31)%13; drops.push(Math.cos(a)*r,y,Math.sin(a)*r, Math.cos(a)*r-.08,y-.55,Math.sin(a)*r); }
 const rg = new T.BufferGeometry(); rg.setAttribute("position", new T.Float32BufferAttribute(drops,3));
 FIXED.rain = new T.Group(); for (const dy of [0,13]) { const l = new T.LineSegments(rg, new T.LineBasicMaterial({color:"#e3ecff", transparent:true, opacity:.35})); l.position.y = dy; FIXED.rain.add(l); } SC3.add(FIXED.rain);
 dyn = new T.Group(); SC3.add(dyn); buildLife(); built = true;
}

const sunVec = s => new T.Vector3(s.v[0], s.v[2], -s.v[1]);           // east, up, south
/* a little sky dome standing on the roof: true compass direction, true height above the horizon */
const SUN_R = 5.9;
const sunPos = s => sunVec(s).multiplyScalar(SUN_R).add(HOUSE.localToWorld(new T.Vector3(BX,6.3,BZ)));
const hw = (x,y,z) => HOUSE.localToWorld(new T.Vector3(x,y,z));
function project(v){ const p = v.clone().project(CAM); return {x:(p.x+1)/2*W, y:(1-p.y)/2*HT}; }
function clearDyn(){ dyn.traverse(o => { o.geometry?.dispose(); [].concat(o.material||[]).forEach(m=>m.dispose()); }); dyn.clear(); flows = []; }

/* a flow is a train of light pulses: a bright head with a fading tail, running into whatever it feeds */
function pulses(key, path, kwv, colour, thin){
 const len = path.getLength(), k = Math.min(Math.abs(kwv),8), r = thin ? .09 : .17 + k*.012, TAIL = 9;
 const head = new T.SphereGeometry(r,10,8), body = flat(colour), core = flat("#ffffff");
 const n = Math.max(1, Math.round(len/(4.6-k*.28)));
 const items = [...Array(n)].map(() => [...Array(TAIL)].map((_,i) => { const o = new T.Mesh(head, i? body : core); o.scale.setScalar(1-i*.09); dyn.add(o); return o; }));
 const halos = items.map(() => { const sp = new T.Sprite(new T.SpriteMaterial({map:FIXED.glowTex, color:colour, transparent:true, depthWrite:false})); sp.scale.set(r*7,r*7,1); dyn.add(sp); return sp; });
 const arrive = new T.Sprite(new T.SpriteMaterial({map:FIXED.glowTex, color:colour, transparent:true, depthWrite:false, depthTest:false, opacity:0})); arrive.position.copy(path.getPointAt(1)); dyn.add(arrive);
 flows.push({key, path, len, items, halos, arrive, r, v:1.5+Math.min(Math.abs(kwv),13)*.3});
}
function worldPath(k, reverse){
 const pts = FIXED.paths[k].getSpacedPoints(140).map(p => HOUSE.localToWorld(p.clone())); if (reverse) pts.reverse();
 return new T.CatmullRomCurve3(pts, false, "centripetal");
}
function addFlow(k, kwv, colour, reverse){
 if (Math.abs(kwv) < .08 || world.problem) return;
 const path = worldPath(k, reverse);
 add(dyn, new T.TubeGeometry(path, 140, .165, 8), flat(colour, {transparent:true, opacity:.42, depthWrite:false}), 0,0,0, false);
 pulses(k, path, kwv, colour);
}

function update(){
 if (!built) build();
 const n = at(world.t), known = socAt(world.t) !== null, soc = known ? Math.round(socAt(world.t)) : 0, sun = sunAt(world.t), w = world.weather;
 const day = Math.max(0, Math.min(1, (sun.el+6)/12)), dim = w==="Clear"?1:w==="Cloudy"?.6:.38, night = 1-day;
 const A = FACING[world.facing];
 HOUSE.rotation.y = Math.PI - rad(A);
 FIXED.carBits.forEach(o => o.visible = env.hasCar); FIXED.casings.car.visible = env.hasCar; FIXED.casings.solar.visible = env.hasSolar;
 /* we stand north-east, so the sun's path (south) arcs behind and over the house */
 const view = rad(FACING[world.facing] - 50 + world.yaw - 28), tilt = rad(30), dist = 53, target = new T.Vector3(0,3.4,0);
 CAM.position.set(Math.sin(view)*Math.cos(tilt), Math.sin(tilt), -Math.cos(view)*Math.cos(tilt)).multiplyScalar(dist).add(target); CAM.lookAt(target);
 CAM.updateMatrixWorld(); HOUSE.updateMatrixWorld();

 const sv = sunVec(sun), up = sun.el > 0;
 FIXED.sun.position.copy(up ? sv : new T.Vector3(-.4,.7,.5)).multiplyScalar(28);
 FIXED.sun.color.copy(up ? lerpC("#ff9a52","#fff3de", Math.min(1,sun.el/18)) : col("#8ea6e8"));
 FIXED.sun.intensity = up ? .5+2.1*Math.min(1,sun.el/14)*dim : .55;
 FIXED.hemi.intensity = 1.35+.35*day; FIXED.hemi.color.copy(lerpC("#5a6ea8", w==="Clear"?"#dcecff":"#d5dbe4", day));
 FIXED.grass.color.copy(lerpC("#86b56a","#7e9a78", w==="Clear"?0:.7));
 FIXED.night = night; FIXED.panes.forEach(p => p.m.emissiveIntensity = night*.95*p.lit);
 FIXED.dinoEyes.emissiveIntensity = night*.9; FIXED.dinoSkin.emissiveIntensity = night*.22;
 FIXED.panel.emissiveIntensity = Math.min(1,n.solar/4)*.55;
 FIXED.steel.emissiveIntensity = night*.35;
 FIXED.ring.color.set(n.car>.08 ? "#ff5c98" : "#8892a0");
 FIXED.led.color.set(world.problem ? "#e04b4b" : AN[n.act][1]);
 if (w==="Rain") { if (rainT0===null) rainT0 = frameT; } else rainT0 = null;
 FIXED.bars.forEach(({m,x},i) => { const k = Math.max(0,Math.min(1,(soc-i*20)/20)); m.visible = k>0; m.scale.x = Math.max(.001,k); m.position.x = x - .5*(1-k); });

 let top, low; const e = sun.el;
 if (e>10) [top,low] = ["#4f9ae6","#d5eafd"]; else if (e>0) { top = mix("#3a4a80","#4f9ae6",e/10); low = mix("#f2a266","#d5eafd",e/10); }
 else if (e>-8) { top = mix("#3a4a80","#0b1434",-e/8); low = mix("#f2a266","#27365f",-e/8); } else [top,low] = ["#0b1434","#27365f"];
 if (w!=="Clear") { const k = w==="Rain"?.8:.6; top = mix(top, mix("#161d30","#77879e",day), k); low = mix(low, mix("#2a3349","#c3ccd8",day), k); }
 ROOT.style.background = `linear-gradient(${top}, ${low} 62%, ${mix(low,"#ffffff",.15*day)})`;
 ROOT.style.filter = world.problem ? "grayscale(.85)" : "";

 FIXED.sunBall.visible = up; FIXED.sunBall.position.copy(sunPos(sun));
 FIXED.halo.material.opacity = w==="Clear"?1:w==="Cloudy"?.55:.2;
 const toCam = new T.Vector3(); CAM.getWorldDirection(toCam); const right = new T.Vector3().crossVectors(toCam, CAM.up).normalize();
 FIXED.moon.visible = !up; FIXED.moon.position.copy(target).addScaledVector(right, world.t<12?-6.5:6.5); FIXED.moon.position.y = 13.5; FIXED.moon.material.opacity = w==="Clear"?1:.35;
 FIXED.cloud.color.copy(lerpC("#39435e", w==="Rain"?"#9aa6b8":"#ffffff", day));
 const nc = w==="Clear"?1:w==="Cloudy"?5:7; FIXED.clouds.forEach((c,i)=>c.visible = i<nc);
 FIXED.rain.visible = w==="Rain";

 clearDyn();
 /* today's sun path round the house, with a bead on each hour */
 const arc = []; let rise=null, set=null;
 for (let t=0;t<=24;t+=1/12){ const s = sunAt(t); if (s.el>0){ if (rise===null) rise=t; set=t; arc.push(sunPos(s)); } }
 const line = new T.Line(new T.BufferGeometry().setFromPoints(arc), new T.LineDashedMaterial({color:"#fff3c4", dashSize:.35, gapSize:.3, transparent:true, opacity:up?.9:.4})); line.computeLineDistances(); dyn.add(line);
 for (let h=Math.ceil(rise);h<=set;h++) add(dyn, new T.SphereGeometry(h%3?.09:.15,8,8), flat("#fff3c4",{transparent:true, opacity:up?.95:.45}), 0,0,0, false).position.copy(sunPos(sunAt(h)));

 /* energy */
 addFlow("grid", n.grid, n.grid>=0?"#a98bff":"#ff9440", n.grid<0);
 addFlow("batt", n.batt, "#22e6bd", n.batt>0);
 addFlow("car", n.car, "#ff5c98", false);
 addFlow("home", n.home, "#5cb2ff", false);
 addFlow("solar", n.solar, "#ffcc1f", false);
 const roofAt = hw(BX-.6, 5.1, BZ+1.5);
 if (up && n.solar>.08 && !world.problem) { const sp = sunPos(sun); pulses("sunlight", new T.LineCurve3(sp.clone().lerp(roofAt,.12), sp.clone().lerp(roofAt,.9)), n.solar*.5, "#ffe27a", true); }

 /* labels and leader lines over the top */
 const pan = project(hw(BX-1.4, 5.3, BZ+1.6)), wall = project(hw(-2.9,2.2,1.4)), pyl = project(hw(2.1,4.6,-8.8)), car = project(hw(1.75,1.2,8.2)), batt = project(hw(8.15,2.2,-4.25));
 const quiet = v => Math.abs(v)<.08;
 const labels = arrange([
  env.hasSolar && {go:"solar", ax:pan.x, ay:pan.y, val:kw(n.solar), sub:"Solar", c:"#ffd34d"},
  {go:"home", ax:wall.x, ay:wall.y, val:kw(n.home), sub:"Home", c:"#6fb4ff"},
  {go:"grid", ax:pyl.x, ay:pyl.y, val:kw(n.grid), sub:n.grid===null||quiet(n.grid)?"Grid":n.grid>0?"Buying":"Selling", c:n.grid<0?"#ff8a45":"#9b82ff"},
  env.hasCar && {go:"car", ax:car.x, ay:car.y, val:kw(n.car), sub:n.car>.08?"Car charging":"Car", c:"#ff6aa5"},
  {go:"battery", ax:batt.x, ay:batt.y, val:known?soc+"%":"?", sub:n.batt===null||quiet(n.batt)?"Battery":(n.batt<0?"Charging ":"Supplying ")+kw(n.batt), c:"#1fe0b8"}].filter(Boolean));
 const ends = rise===null ? "" : `<text x="180" y="24" text-anchor="middle" style="fill:#fff;font-size:12px;paint-order:stroke;stroke:#0e142466;stroke-width:3px">Sunrise ${hhmm(rise)}  ·  Sunset ${hhmm(set)}</text>`;
 let stars = ""; if (e<0) { let r=3; for (let i=0;i<50;i++){ r=(r*97+31)%359; stars += `<circle cx="${r}" cy="${(r*53+i*29)%180}" r="${i%5?.7:1.3}" fill="#fff" opacity="${w==="Clear"?.8*Math.min(1,-e/6):.15}"/>`; } }
 ROOT.starsEl.innerHTML = stars; ROOT.endsEl.innerHTML = ends;
 for (const k of Object.keys(LBL)) if (!labels.some(o => o.go===k)) delete LBL[k];
 for (const o of labels) { const l = LBL[o.go]; LBL[o.go] = l ? {...l, ...o, x:l.x, y:l.y, tx:o.x, ty:o.y} : {...o, tx:o.x, ty:o.y, a:1}; }
 ROOT.drawn = ""; drawLabels(0);
 frame(0);
}

const phase = {};
function frame(dt){
 for (const f of flows){ const gap = f.r*1.15/f.len, total = 1 + gap*9;
  phase[f.key] = ((phase[f.key]||0) + f.v*dt/f.len/total) % 1;
  let glow = 0;
  f.items.forEach((tail,n) => { const head = (phase[f.key] + n/f.items.length) % 1 * total;       // runs on past the end until the tail is in
   tail.forEach((o,i) => { const u = head - i*gap, on = u>0 && u<1; o.visible = on; if (on) { o.position.copy(f.path.getPointAt(u)); o.position.y += .07; } });
   const h = f.halos[n]; h.visible = head>0 && head<1; if (h.visible) h.position.copy(tail[0].position);
   if (head>.93 && head<1.12) glow = Math.max(glow, 1 - Math.abs(head-1)/.12); });
  f.arrive.material.opacity = Math.max(0,glow)*.85; f.arrive.scale.setScalar(f.r*(6+glow*8)); }
 FIXED.clouds.forEach(c => { const u = c.userData, x = (u.u + frameT*.35)%28 - 14; const fwd = new T.Vector3(); CAM.getWorldDirection(fwd); fwd.y = 0; fwd.normalize();
  c.position.set(0,u.y,0).addScaledVector(fwd,u.d).addScaledVector(new T.Vector3(-fwd.z,0,fwd.x),x); });
 FIXED.rain.position.y = -((frameT*11)%13);
 /* caught in the rain: the car fills, the duck floats, the top closes a bit too late; it drains when the sun is back */
 const since = rainT0===null ? null : frameT-rainT0;
 const wantShut = since!==null && since>4.5 ? 1 : 0, wantWet = since===null ? 0 : since<4.5 ? Math.min(1,since/3.5) : 1;
 shut += Math.max(-dt/1.4, Math.min(dt/1.8, wantShut-shut));
 wet += Math.max(-dt/3, Math.min(dt/3, wantWet-wet));
 const lvl = wet*.3; FIXED.water.visible = wet>.02; FIXED.water.scale.y = Math.max(.001,lvl); FIXED.water.position.y = .72 + lvl/2;
 FIXED.duck.visible = wet>.3 && shut<.5; FIXED.duck.position.y = .72 + lvl + .12 + Math.sin(frameT*3)*.03; FIXED.duck.rotation.y = Math.sin(frameT*.9)*.7;
 FIXED.hood.visible = shut>.02; FIXED.hood.rotation.z = (1-shut)*2.1; FIXED.hood.scale.set(.35+.65*shut,.35+.65*shut,1); FIXED.stowed.visible = shut<.9;
 life(dt);
 R3.render(SC3, CAM);
}
/* Labels float as the view turns, but stay off the drawing: one row in the sky, one under the garden. Every split and order is
   tried, and the one with no crossing lines and the shortest lines wins; keeping last time's choice counts in its favour, so they don't flicker. */
const ROWS = {top:74, bottom:414};
let lastPlan = "", lastRows = null, dragging = false;
const LBL = {};
const pillWidth = o => Math.max(84, o.val.length*9+20, o.sub.length*5.8+16);
const perms = a => a.length<2 ? [a] : a.flatMap((x,i) => perms([...a.slice(0,i), ...a.slice(i+1)]).map(p => [x,...p]));
function spread(row){                                             // each as near above or below its thing as the others allow
 const w = row.map(pillWidth), x = row.map((o,i) => Math.max(w[i]/2+6, Math.min(W-w[i]/2-6, o.ax)));
 for (let i=1;i<row.length;i++) x[i] = Math.max(x[i], x[i-1]+(w[i-1]+w[i])/2+8);
 for (let i=row.length-1;i>=0;i--) x[i] = Math.min(x[i], i===row.length-1 ? W-w[i]/2-6 : x[i+1]-(w[i]+w[i+1])/2-8);
 return x;
}
const side = (a,b,c) => Math.sign((b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x));
const crosses = (a,b) => side(a.s,a.e,b.s)!==side(a.s,a.e,b.e) && side(b.s,b.e,a.s)!==side(b.s,b.e,a.e);
function arrange(list){
 const lay = (row, y) => { const x = spread(row); return row.map((o,i) => ({...o, x:x[i], y})); };
 if (dragging && lastRows) { const by = Object.fromEntries(list.map(o => [o.go,o]));        // same order, just following
  return [...lay(lastRows[0].map(k=>by[k]), ROWS.top), ...lay(lastRows[1].map(k=>by[k]), ROWS.bottom)]; }
 let best = null;
 for (let mask=0; mask<(1<<list.length); mask++){
  const up = list.filter((_,i) => mask>>i&1), down = list.filter((_,i) => !(mask>>i&1));
  if (up.length<1 || down.length<1 || up.length>3 || down.length>3 || (list.length>3 && (up.length<2 || down.length<2))) continue;
  for (const a of perms(up)) { const ax = spread(a);
   for (const b of perms(down)) { const bx = spread(b);
    const lines = [...a.map((o,i) => ({o, x:ax[i], y:ROWS.top, s:{x:ax[i],y:ROWS.top+18}, e:{x:o.ax,y:o.ay}})), ...b.map((o,i) => ({o, x:bx[i], y:ROWS.bottom, s:{x:bx[i],y:ROWS.bottom-18}, e:{x:o.ax,y:o.ay}}))];
    let score = lines.reduce((t,l) => t + Math.hypot(l.e.x-l.s.x, l.e.y-l.s.y), 0);
    for (let i=0;i<lines.length;i++) for (let j=i+1;j<lines.length;j++) if (crosses(lines[i],lines[j])) score += 5000;
    const plan = a.map(o=>o.go).join()+"/"+b.map(o=>o.go).join();
    if (plan===lastPlan) score -= 120;
    if (!best || score<best.score) best = {score, plan, lines, rows:[a.map(o=>o.go), b.map(o=>o.go)]}; } } }
 lastPlan = best.plan; lastRows = best.rows;
 return best.lines.map(l => ({...l.o, x:l.x, y:l.y}));
}
function pills(list){
 return list.map(o => { const w = Math.max(84, o.val.length*9+20, o.sub.length*5.8+16), x = o.x, y = o.y, up = o.ay < y;
  return `<g class="tap" data-go="${o.go}" opacity="${(o.a??1).toFixed(2)}" style="pointer-events:auto"><path d="M${x} ${up?y-18:y+18}L${o.ax} ${o.ay}" stroke="#fff" stroke-width="1" opacity=".7" style="pointer-events:none"/><circle cx="${o.ax}" cy="${o.ay}" r="2.6" fill="${o.c}" stroke="#fff"/>
   <rect x="${x-w/2}" y="${y-18}" width="${w}" height="36" rx="11" fill="#0e1424" opacity=".8"/><rect x="${x-w/2}" y="${y-8}" width="3" height="16" rx="1.5" fill="${o.c}"/>
   <text x="${x}" y="${y-1}" text-anchor="middle" style="fill:#fff;font-size:14px;font-weight:700">${o.val}</text>
   <text x="${x}" y="${y+12}" text-anchor="middle" style="fill:#c9d2e6;font-size:11.5px">${o.sub}</text></g>`; }).join("");
}

function drawLabels(dt){
 const k = 1-Math.exp(-7*dt), list = Object.values(LBL);
 for (const l of list) {
  if (l.ty!==l.y) { l.a -= dt*6; if (l.a<=0) { l.a = 0; l.x = l.tx; l.y = l.ty; } }
  else { l.a = Math.min(1, l.a+dt*4); l.x += (l.tx-l.x)*k; if (Math.abs(l.tx-l.x)<.3) l.x = l.tx; } }
 const now = list.map(l => `${l.x.toFixed(1)},${l.y},${l.a.toFixed(2)},${l.ax.toFixed(1)},${l.ay.toFixed(1)},${l.val},${l.sub}`).join("|");
 if (now!==ROOT.drawn) { ROOT.drawn = now; ROOT.labelsEl.innerHTML = pills(list); }       // untouched when still, so taps always land
}

function sharpen(){
 const shown = ROOT.clientWidth; if (!shown) return;
 const ratio = Math.max(1, Math.min(3, (devicePixelRatio || 1) * shown / W));
 if (Math.abs(ratio - R3.getPixelRatio()) < .05) return;
 R3.setPixelRatio(ratio); R3.setSize(W,HT,false); R3.render(SC3, CAM);
}

function mount(){
 build();
 const layer = () => { const el = document.createElementNS("http://www.w3.org/2000/svg","svg"); el.setAttribute("viewBox",`0 0 ${W} ${HT}`); el.style.cssText = "position:absolute;inset:0;width:100%;height:100%"; return el; };
 ROOT.starsEl = layer(); ROOT.overEl = layer(); ROOT.overEl.style.pointerEvents = "none";
 ROOT.endsEl = document.createElementNS("http://www.w3.org/2000/svg","g"); ROOT.labelsEl = document.createElementNS("http://www.w3.org/2000/svg","g"); ROOT.overEl.append(ROOT.endsEl, ROOT.labelsEl);
 ROOT.append(ROOT.starsEl, R3.domElement, ROOT.overEl);
 if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => sharpen()).observe(ROOT);
 ROOT.addEventListener("pointerdown", e => { const x0 = e.clientX, y0 = world.yaw; dragged = false;
  const move = m => { const dx = m.clientX-x0; if (Math.abs(dx)>8) dragged = true; if (dragged) { dragging = true; world.yaw = Math.max(-80,Math.min(80,y0 - dx*.45)); update(); } };
  const stop = () => { if (dragging) { dragging = false; update(); } removeEventListener("pointermove",move); removeEventListener("pointerup",stop); removeEventListener("pointercancel",stop); };
  addEventListener("pointermove",move); addEventListener("pointerup",stop); addEventListener("pointercancel",stop); });
 ROOT.addEventListener("click", e => { const go = e.target.closest && e.target.closest("[data-go]"); if (go && !dragged) env.onTap(go.getAttribute("data-go")); });
}
/* ---------- more visitors: indoors, on the roof and round the garden. Part of the picture, joined on by the build between picture.js and
 * picture-life.js, whose helpers these use (only when an act runs, so the order of the files does not matter to them). Each act is
 * {when(conditions), make() -> step(t, dt)}; step says false when it has finished, and by then has put back whatever it borrowed. ---------- */
const FM = {}, TEX = {};
const fm = (c, o) => FM[c] || (FM[c] = flat(c, o));
const V3 = (x, y, z) => new T.Vector3(x, y, z);
const bx = (p, m, w, h, d, x, y, z) => add(p, new T.BoxGeometry(w, h, d), m, x, y, z, false);
const heading = (dx, dz) => Math.atan2(-dz, dx);                                // models face +x
const shuffle = (a) => a.map((v) => [Math.random(), v]).sort((p, q) => p[0] - q[0]).map((p) => p[1]);
/* which part of a script we are in: [number, seconds into it, 0..1 through it] */
const part = (t, lengths) => { for (let i = 0; i < lengths.length; i++) { if (t < lengths[i]) return [i, t, t / lengths[i]]; t -= lengths[i]; } return [lengths.length, t, 1]; };

/* a word or a symbol that floats in the air */
function emote(text, colour = "#ffffff", size = 1) {
 const key = text + colour;
 if (!TEX[key]) { const c = document.createElement("canvas"); c.width = 320; c.height = 80; const g = c.getContext("2d");
  g.font = "bold 52px sans-serif"; g.textAlign = "center"; g.textBaseline = "middle"; g.lineWidth = 9; g.lineJoin = "round"; g.strokeStyle = "#141c30";
  g.strokeText(text, 160, 42); g.fillStyle = colour; g.fillText(text, 160, 42); TEX[key] = new T.CanvasTexture(c); }
 const s = new T.Sprite(new T.SpriteMaterial({ map: TEX[key], transparent: true, depthWrite: false, depthTest: false }));
 s.scale.set(size * 4.2, size * 1.05, 1); LIFE.add(s); return s;
}
const drop = (s) => { s.material.dispose(); s.removeFromParent(); };
/* little things that rise, drift and vanish: notes, sparkles, hearts, steam */
function puffs() {
 const list = [];
 return {
  add(o, at, rise = .9, life = 1.6) { o.position.copy(at); list.push({ o, t: 0, rise, life, sway: between(0, 6), s: o.scale.clone() }); },
  step(dt) { for (let i = list.length - 1; i >= 0; i--) { const p = list[i]; p.t += dt; p.o.position.y += p.rise * dt; p.o.position.x += Math.sin(p.t * 4 + p.sway) * dt * .4;
     p.o.scale.copy(p.s).multiplyScalar(Math.max(.001, smooth(Math.min(p.t / .25, (p.life - p.t) / .5))));
     if (p.t >= p.life) { if (p.o.isSprite) drop(p.o); else gone(p.o); list.splice(i, 1); } } },
  clear() { list.forEach((p) => (p.o.isSprite ? drop(p.o) : gone(p.o))); list.length = 0; },
 };
}
const spark = (at, colour, r = .08) => ball(LIFE, colour, at.x, at.y, at.z, r);

/* ---- windows ---- */
const faceOf = (p) => ({ pos: p.g.getWorldPosition(new T.Vector3()), n: V3(0, 0, 1).applyQuaternion(p.g.getWorldQuaternion(new T.Quaternion())) });
/* the windows we can see just now, the squarest-on first */
function seenPanes() {
 HOUSE.updateMatrixWorld(true);
 const scored = FIXED.panes.map((p) => { const f = faceOf(p); return { p, s: f.n.dot(CAM.position.clone().sub(f.pos).normalize()) }; }).sort((a, b) => b.s - a.s);
 const good = scored.filter((x) => x.s > .35); return (good.length ? good : scored.slice(0, 2)).map((x) => x.p);
}
const upstairs = (list) => list.filter((p) => p.g.position.y > 3).concat(list)[0];
const paneAt = (p, x = 0, y = 0, out = .2) => { p.g.updateMatrixWorld(true); return LIFE.worldToLocal(p.g.localToWorld(V3(x, y, out))); };
function light(p, lit, colour) { p.lit = lit; p.m.emissive.set(colour || "#ffc56b"); p.m.emissiveIntensity = FIXED.night * .95 * lit; }
const lightsBack = () => FIXED.panes.forEach((p) => light(p, 1));
/* someone seen through a window: head, shoulders and an arm that can wave */
function figure(pane, shirt) {
 const dark = FIXED.night > .5, g = group(pane.g, 0, 0, .13);
 const skin = fm(dark ? "#3a2b30" : "#f0c3a0"), top = fm(dark ? "#2a2433" : shirt || oneOf(["#e8343f", "#2f9e8f", "#7a5bd6", "#e0962a"]));
 const head = add(g, new T.CircleGeometry(.2, 16), skin, 0, .08, 0, false);
 add(head, new T.CircleGeometry(.21, 16, 0, Math.PI), fm(dark ? "#1c1620" : "#4a3426"), 0, .04, .005, false);
 bx(g, top, .48, pane.h / 2 - .08, .01, 0, -pane.h / 4 - .06, 0);
 const arm = group(g, .24, -.18, .01); bx(arm, top, .11, .42, .01, 0, .17, 0); add(arm, new T.CircleGeometry(.08, 10), skin, 0, .42, .006, false); arm.visible = false;
 g.userData = { head, arm }; return g;
}

/* ---- people and animals out of doors ---- */
function person(shirt, legs = "#33415e", k = .95) {
 const g = group(); g.scale.setScalar(k);
 const limb = (x, y, z, len, c, r) => { const l = group(g, x, y, z); stick(l, c, [0, 0, 0], [0, -len, 0], r); return l; };
 const l = [-.13, .13].map((z) => limb(0, .82, z, .82, legs, .1));
 stick(g, shirt, [0, .84, 0], [0, 1.45, 0], .23); ball(g, "#f0c3a0", 0, 1.8, 0, .21); ball(g, "#4a3426", -.03, 1.92, 0, .22, .13, .22);
 for (const z of [-.08, .08]) ball(g, "#141821", .2, 1.83, z, .03);
 const arms = [-.29, .29].map((z) => limb(0, 1.4, z, .55, shirt, .075));
 g.userData = { legs: l, arms, k }; return g;
}
const stepOut = (p, phase, amp = 1) => { const u = p.userData; u.legs.forEach((l, i) => l.rotation.z = Math.sin(phase + i * Math.PI) * .6 * amp); u.arms.forEach((a, i) => a.rotation.z = -Math.sin(phase + i * Math.PI) * .45 * amp); };
/* walk something d along a route; it swings its legs as it goes */
const tread = (p, r, d, y = 0) => { place(p, r, Math.max(0, Math.min(r.len, d)), y); stepOut(p, d * 4.2, d > 0 && d < r.len ? 1 : 0); };
/* a four-legged animal facing +x */
function beast(fur, chest, k, { ears = .2, tail = .5, bushy = .09 } = {}) {
 const g = group(); g.scale.setScalar(k);
 ball(g, fur, 0, .5, 0, .46, .25, .23); ball(g, chest, .25, .44, 0, .23, .2, .2);
 const head = group(g, .5, .76, 0); ball(head, fur, 0, 0, 0, .22); ball(head, chest, .15, -.06, 0, .13, .1, .12); ball(head, "#141821", .28, -.04, 0, .045);
 for (const z of [-.12, .12]) { add(head, new T.ConeGeometry(.08, ears, 6), lm(fur), -.02, .2, z); ball(head, "#141821", .17, .06, z * .7, .035); }
 const tl = group(g, -.42, .58, 0); stick(tl, fur, [0, 0, 0], [-tail * .6, tail * .65, 0], bushy); ball(tl, chest, -tail * .6, tail * .65, 0, bushy * 1.2);
 const legs = [[.28, .13], [.28, -.13], [-.28, .13], [-.28, -.13]].map(([x, z]) => { const l = group(g, x, .4, z); stick(l, fur, [0, 0, 0], [0, -.38, 0], .065); return l; });
 g.userData = { head, tail: tl, legs, k }; return g;
}
const trot = (b, phase, amp = 1) => b.userData.legs.forEach((l, i) => l.rotation.z = Math.sin(phase + (i % 3 ? Math.PI : 0)) * .6 * amp);
function owlModel() {
 const g = group(); g.scale.setScalar(1.5); ball(g, "#8a6a48", 0, .34, 0, .27, .34, .26); ball(g, "#d9c3a0", .12, .28, 0, .18, .24, .19);
 const head = group(g, 0, .74, 0); ball(head, "#8a6a48", 0, 0, 0, .25, .22, .25);
 for (const z of [-.1, .1]) { ball(head, "#ffe27a", .2, .02, z, .09); ball(head, "#141821", .28, .02, z, .045); add(head, new T.ConeGeometry(.06, .18, 5), lm("#8a6a48"), 0, .22, z * 1.5); }
 ball(head, "#ff9a1f", .25, -.08, 0, .06);
 const wings = [-1, 1].map((s) => { const w = group(g, 0, .48, s * .24); ball(w, "#6e5236", -.05, -.12, s * .08, .18, .24, .05); return w; });
 g.userData = { head, wings }; return g;
}
function frogModel() {
 const g = group(); g.scale.setScalar(1.6); ball(g, "#4fae4a", 0, .2, 0, .28, .18, .23); ball(g, "#4fae4a", .2, .3, 0, .18, .13, .18);
 for (const z of [-.12, .12]) { ball(g, "#ffffff", .26, .44, z, .09); ball(g, "#141821", .33, .45, z, .045); ball(g, "#3c8c39", -.15, .09, z * 1.8, .2, .08, .08); }
 const throat = ball(g, "#d8f0a0", .3, .2, 0, .1); g.userData = { throat }; return g;
}
function snailModel() {
 const g = group(); g.scale.setScalar(3); ball(g, "#b9c27a", .05, .1, 0, .36, .09, .13); ball(g, "#c4683c", -.1, .34, 0, .25, .25, .17); ball(g, "#e0915c", -.1, .34, 0, .14, .14, .19);
 const eyes = [-.07, .07].map((z) => { const e = group(g, .34, .15, z); stick(e, "#b9c27a", [0, 0, 0], [.08, .24, 0], .025); ball(e, "#141821", .09, .26, 0, .045); return e; });
 g.userData = { eyes }; return g;
}
/* the little one's kite, its string redrawn as it flies */
function kiteModel() {
 const g = group(); const tri = (pts, c) => { const s = new T.Shape(); s.moveTo(...pts[0]); pts.slice(1).forEach((p) => s.lineTo(...p)); add(g, new T.ShapeGeometry(s), fm(c, { side: T.DoubleSide }), 0, 0, 0, false); };
 tri([[0, .8], [.5, .2], [0, .2]], "#ff5c98"); tri([[0, .8], [-.5, .2], [0, .2]], "#ffd23e"); tri([[-.5, .2], [0, -.6], [0, .2]], "#3b8ce8"); tri([[.5, .2], [0, -.6], [0, .2]], "#2fc98a");
 const bows = [1, 2, 3].map(() => ball(LIFE, "#ff9440", 0, 0, 0, .12, .07, .07));
 const geo = new T.BufferGeometry().setFromPoints([V3(0, 0, 0), V3(0, 1, 0)]); const string = new T.Line(geo, new T.LineBasicMaterial({ color: "#f4f4f4" })); string.frustumCulled = false; LIFE.add(string);
 g.userData = { bows, string }; return g;
}
function scooter() {
 const g = group(); g.scale.setScalar(1.15); const red = "#2f9e44";
 const wheels = [-.55, .6].map((x) => { const w = group(g, x, .26, 0); add(w, new T.TorusGeometry(.2, .08, 8, 18), lm("#1d212b"), 0, 0, 0); bx(w, lm("#c6cbd4"), .34, .04, .04, 0, 0, 0); return w; });
 ball(g, red, -.45, .55, 0, .36, .24, .22); bx(g, lm(red), .75, .1, .3, .05, .34, 0); stick(g, red, [.45, .34, 0], [.62, 1.15, 0], .07); stick(g, "#1d212b", [.62, 1.15, -.22], [.62, 1.15, .22], .035);
 stick(g, "#33415e", [-.3, .75, 0], [.15, .75, 0], .11); stick(g, "#33415e", [.15, .75, 0], [.3, .38, 0], .09); stick(g, "#e8343f", [-.3, .75, 0], [-.1, 1.35, 0], .2);
 ball(g, "#f0c3a0", -.06, 1.62, 0, .18); ball(g, "#e8343f", -.08, 1.7, 0, .23, .18, .23); stick(g, "#e8343f", [-.05, 1.25, .2], [.55, 1.14, .2], .065);
 const box = soft(g, .5, .34, .5, lm("#e8343f"), -.82, .78, 0, .04);
 g.userData = { wheels, box }; return g;
}
function saucer() {
 const g = new T.Group(); LIFE.add(g); const hull = ball(g, "#c6cbd4", 0, 0, 0, 1.5, .34, 1.5); hull.castShadow = false; ball(g, "#7fe3ff", 0, .26, 0, .62, .46, .62); ball(g, "#5fd06a", 0, .42, 0, .2);
 const lamps = [...Array(8)].map((_, i) => { const a = i / 8 * 6.283; return add(g, new T.SphereGeometry(.12, 8, 6), flat("#ffd23e"), Math.cos(a) * 1.32, -.1, Math.sin(a) * 1.32, false); });
 const beam = add(g, new T.ConeGeometry(1.6, 5.4, 20, 1, true), flat("#a8ffd0", { transparent: true, opacity: .28, depthWrite: false, side: T.DoubleSide }), 0, -2.8, 0, false);
 g.userData = { lamps, beam }; return g;
}
function reindeer(x) {
 const b = beast("#9a6a43", "#d9b48a", 1.1, { ears: .14, tail: .14, bushy: .07 }); b.position.x = x;
 for (const z of [-.1, .1]) { stick(b.userData.head, "#e8d9b8", [0, .16, z], [-.08, .52, z * 2.4], .03); stick(b.userData.head, "#e8d9b8", [-.05, .34, z * 1.7], [.14, .46, z * 2], .025); }
 return b;
}

/* ---- the roof and the ground, in the house's own measure ---- */
const roofRidge = (u) => V3(BX + u * BS, 8.34 * BS, BZ);                        // u: along the ridge, -4.3 .. 4.3
const chimneyTop = () => V3(BX + 2.7 * BS, 9.66 * BS, BZ - .9 * BS);
const DOOR = [BX, BZ + 3.95 * BS];                                              // on the step, in front of the door
const LEFT_GAP = [-9.6, 5.1], LEFT_IN = [-7.8, 4.1], DRIVE_END = [2, 11.4];

const MORE_ACTS = {
 /* 1. after dark: someone goes from room to room, the lights following them */
 rooms: { when: (e) => e.dark, make() {
  const rooms = shuffle(seenPanes()).slice(0, 4), each = 3.4; let who = null, at = -1;
  return (t) => {
   const n = Math.floor((t - 1) / each), u = (t - 1) / each - n;
   if (t < 1) { FIXED.panes.forEach((p) => light(p, 1 - .9 * t)); return true; }
   if (n !== at) { if (who) gone(who); who = null; at = n; if (n < rooms.length) who = figure(rooms[n]); }
   FIXED.panes.forEach((p) => light(p, p === rooms[n] && u > .08 && u < .94 ? 1.25 : .1));
   if (who) { const w = rooms[n].w / 2 - .26; who.position.x = -w + 2 * w * smooth((u - .1) / .8) * 1; who.position.y = Math.abs(Math.sin(t * 7)) * .03; who.visible = u > .1 && u < .92; }
   if (n >= rooms.length) { lightsBack(); return false; }
   return true; }; } },

 /* 2. someone comes to the window and waves at you */
 wave: { when: () => true, make() {
  const p = upstairs(shuffle(seenPanes())), who = figure(p), fx = puffs(); let hearts = 0;
  return (t, dt) => {
   const inK = smooth(t / 1.2), out = smooth((t - 5.6) / 1.2); who.position.x = (-p.w / 2) * (1 - inK) + (p.w / 2) * out; who.scale.setScalar(Math.max(.001, inK * (1 - out)));
   who.userData.arm.visible = t > 1.5 && t < 5.4; who.userData.arm.rotation.z = -.5 + Math.sin(t * 9) * .55;
   if (t > 3.2 && hearts < 3 && t > 3.2 + hearts * .5) { fx.add(emote("♥", "#ff5c98", .7), paneAt(p, .3, .4, .5)); hearts++; }
   fx.step(dt); if (t > 7.5) { gone(who); fx.clear(); return false; } return true; }; } },

 /* 3. someone is singing in the bath: steam and a few notes out of an upstairs window */
 singer: { when: (e) => e.hour >= 6 && e.hour < 10, make() {
  const p = upstairs(seenPanes()), who = figure(p, "#f0c3a0"), fx = puffs(); let next = .8;
  return (t, dt) => {
   who.position.y = Math.abs(Math.sin(t * 4)) * .09; who.userData.head.position.x = Math.sin(t * 2) * .07; who.userData.arm.visible = t % 3 > 1.6; who.userData.arm.rotation.z = -.2;
   light(p, 1.3);
   if (t > next && t < 9) { next += .55; fx.add(emote(oneOf(["♪", "♫", "♬"]), oneOf(["#ffd23e", "#9be0ff", "#ff9ac0"]), .8), paneAt(p, between(-.4, .4), .5, .4), 1, 1.8);
     const s = ball(LIFE, "#ffffff", 0, 0, 0, .16); fx.add(s, paneAt(p, between(-.5, .5), .2, .3), .7, 1.4); }
   if (t > 8.4 && t - dt <= 8.4) fx.add(emote("LAAA!", "#ffd23e", 1.3), paneAt(p, 0, .9, .6), .5, 2);
   fx.step(dt); if (t > 11) { gone(who); fx.clear(); lightsBack(); return false; } return true; }; } },

 /* 4. a kitchen disco */
 party: { when: (e) => e.dark && e.hour >= 18, make() {
  const rooms = seenPanes().slice(0, 4), guests = rooms.map((p) => figure(p)), fx = puffs(), hues = ["#ff3d7f", "#3dd6ff", "#7dff5a", "#ffd23e", "#b06bff"]; let next = .3;
  return (t, dt) => {
   const beat = Math.floor(t * 3);
   FIXED.panes.forEach((p, i) => light(p, 1.3, hues[(beat + i * 2) % hues.length]));
   guests.forEach((g, i) => { g.position.set(Math.sin(t * 4.7 + i * 2) * .22, Math.abs(Math.sin(t * 9.4 + i)) * .12, .13); g.userData.arm.visible = true; g.userData.arm.rotation.z = Math.sin(t * 9.4 + i * 3) * .9; });
   if (t > next && t < 9) { next += .45; fx.add(emote(oneOf(["♪", "♫"]), oneOf(hues), .9), paneAt(oneOf(rooms), 0, .5, .6), 1.3); }
   fx.step(dt); if (t > 10.5) { guests.forEach(gone); fx.clear(); lightsBack(); return false; } return true; }; } },

 /* 5. the curtain twitcher */
 nosy: { when: () => true, make() {
  const p = seenPanes()[0], g = group(p.g, 0, 0, .15), cloth = fm("#8e3b5a");
  const halves = [-1, 1].map((s) => ({ s, m: bx(g, cloth, p.w / 2, p.h, .02, 0, 0, .02) }));
  const eyes = group(g, 0, .12, 0); for (const x of [-.09, .09]) { add(eyes, new T.CircleGeometry(.075, 12), fm("#ffffff"), x, 0, .001, false); add(eyes, new T.CircleGeometry(.035, 10), fm("#141821"), x, 0, .003, false); }
  return (t) => {
   const shut = t < 1 ? smooth(t) : t > 8 ? 1 - smooth(t - 8) : 1;
   const gap = t < 2 ? 0 : t < 6.3 ? .17 * smooth((t - 2) / .8) : .17 * (1 - smooth((t - 6.3) / .15));
   halves.forEach(({ s, m }) => { m.scale.x = Math.max(.001, shut - gap * 2 / p.w * 1.6); m.position.x = s * (p.w / 2 - (p.w / 2) * m.scale.x / 2); });
   eyes.visible = gap > .08; eyes.position.x = t < 3.4 ? 0 : t < 4.6 ? -.07 : t < 5.8 ? .07 : 0;
   eyes.scale.y = Math.sin(t * 2.1) > .96 ? .15 : 1;
   if (t > 9.2) { gone(g); return false; } return true; }; } },

 /* 6. the window cleaner: walks in, leans the ladder, climbs, polishes, sparkles */
 cleaner: { when: (e) => e.day && !e.rain, make() {
  const p = upstairs(seenPanes()), f = faceOf(p), pos = HOUSE.worldToLocal(f.pos.clone()), n = f.n.clone().applyQuaternion(HOUSE.quaternion.clone().invert()).setY(0).normalize();
  const base = V3(pos.x + n.x * 1.5, 0, pos.z + n.z * 1.5), side = n.z < -.5 ? [[-5, 1], [-5, -4.6]] : n.x > .5 || n.z > .5 ? [[-4.5, 4.4], [1, 4.4]] : [[-5.4, 1.5]];
  const r = route([LEFT_GAP, LEFT_IN, ...side, [base.x + n.x * .1, base.z + n.z * .1]]), man = person("#2f9e8f"), size = man.userData.k;
  const top = V3(pos.x + n.x * .25, pos.y - .45, pos.z + n.z * .25), lad = group(), rails = top.clone().sub(base), L = rails.length();
  for (const z of [-.27, .27]) stick(lad, "#c9ced8", [z, 0, 0], [z, L, 0], .045);
  for (let y = .3; y < L; y += .34) stick(lad, "#c9ced8", [-.27, y, 0], [.27, y, 0], .03);
  const lean = new T.Quaternion().setFromUnitVectors(V3(0, 1, 0), rails.clone().normalize()).multiply(new T.Quaternion().setFromAxisAngle(V3(0, 1, 0), Math.atan2(n.x, n.z)));
  const bucket = group(man, .1, .55, .45); add(bucket, new T.CylinderGeometry(.17, .13, .3, 10), lm("#3b8ce8"), 0, 0, 0);
  const walk = r.len / 2.8, fx = puffs(); let next = 0;
  return (t, dt) => {
   const [i, u, k] = part(t, [walk, .9, 2.2, 4.5, 2, .8, walk]);
   lad.visible = true;
   if (i === 0) { tread(man, r, u * 2.8); lad.position.set(man.position.x - .2, .9, man.position.z); lad.quaternion.setFromAxisAngle(V3(0, 0, 1), 1.45); man.scale.setScalar(size * Math.max(.001, smooth(u * 2))); }
   else if (i === 1) { man.position.copy(base).addScaledVector(n, .35); turn(man, heading(-n.x, -n.z), dt); stepOut(man, 0, 0); lad.position.copy(base); lad.quaternion.slerp(lean, smooth(k)); }
   else if (i === 2 || i === 3 || i === 4) { const up = i === 2 ? k * .7 : i === 3 ? .7 : .7 * (1 - k); lad.position.copy(base); lad.quaternion.copy(lean);
     man.position.copy(base).lerp(top, up).addScaledVector(n, .28); man.rotation.y = heading(-n.x, -n.z); stepOut(man, i === 3 ? 0 : u * 9, i === 3 ? 0 : .5);
     if (i === 3) { man.userData.arms[1].rotation.z = 2.2 + Math.sin(t * 6) * .6; man.userData.arms[1].rotation.x = Math.cos(t * 6) * .4; if (u > next) { next = u + .28; fx.add(spark(V3(0, 0, 0), oneOf(["#ffffff", "#bfe8ff"]), .09), paneAt(p, between(-.5, .5), between(-.4, .4), .3), .15, .7); } } }
   else if (i === 5) { man.userData.arms[1].rotation.x = 0; man.position.copy(base).addScaledVector(n, .35); lad.position.copy(base); lad.quaternion.slerp(new T.Quaternion().setFromAxisAngle(V3(0, 0, 1), 1.45), smooth(k)); }
   else { const d = r.len - u * 2.8; tread(man, r, d); man.rotation.y += Math.PI; lad.position.set(man.position.x - .2, .9, man.position.z); lad.quaternion.setFromAxisAngle(V3(0, 0, 1), 1.45); man.scale.setScalar(size * Math.max(.001, smooth(d / 1.3))); }
   fx.step(dt); if (i > 6) { gone(man); gone(lad); fx.clear(); return false; } return true; }; } },

 /* 7. a cat strolls the ridge of the roof, has a wash and a stretch */
 roofcat: { when: (e) => !e.rain, make() {
  const [fur, chest] = oneOf([["#e08a35", "#f7e3c4"], ["#2b2d35", "#f4f4f2"], ["#8d8f98", "#e9e9e6"]]), cat = beast(fur, chest, 1.05, { ears: .17, tail: .75, bushy: .06 }), u = cat.userData, size = u.k;
  return (t) => {
   const [i, s, k] = part(t, [3.5, 3, 1.6, 2.6]);
   const x = i === 0 ? -4.2 + 4.6 * k : i < 3 ? .4 : .4 + 3.7 * k;
   cat.position.copy(roofRidge(x)); cat.rotation.y = i === 1 ? heading(0, 1) * smooth(s * 2) : i === 2 ? heading(0, 1) * (1 - smooth(s * 2)) : 0;
   trot(cat, t * 8, i === 0 || i === 3 ? 1 : 0); u.tail.rotation.x = Math.sin(t * (i === 1 ? 2.5 : 5)) * .5;
   u.head.position.y = i === 1 && s > .8 ? .66 + Math.abs(Math.sin(t * 9)) * .07 : .76; u.head.rotation.z = i === 1 && s > .8 ? -.5 : 0;
   cat.scale.setScalar(size * Math.max(.001, smooth(Math.min(t / .8, (10.7 - t) / .8))));
   if (i === 2) { const b = Math.sin(k * Math.PI); cat.scale.set(size * (1 + .25 * b), size * (1 - .2 * b), size); }
   if (i > 3) { gone(cat); return false; } return true; }; } },

 /* 8. an owl on the chimney, turning its head further than seems wise */
 owl: { when: (e) => e.dark, make() {
  const owl = owlModel(), u = owl.userData, perch = chimneyTop(), from = V3(-11, 10, 4), to = V3(9, 12, -6), fx = puffs(); let said = 0;
  return (t, dt) => {
   const [i, s, k] = part(t, [2.5, 6.5, 2.5]);
   if (i === 0) { owl.position.copy(from).lerp(perch, 1 - (1 - k) * (1 - k)); owl.position.y += Math.sin(k * Math.PI) * 1.5; owl.rotation.y = heading(perch.x - from.x, perch.z - from.z); }
   else if (i === 1) { owl.position.copy(perch); turn(owl, heading(.3, 1), dt, 3); u.head.rotation.y = s < 2.5 ? 0 : s < 5 ? smooth((s - 2.5) / 2.5) * Math.PI * 2 : 0; u.head.scale.y = Math.sin(t * 1.7) > .97 ? .7 : 1;
     if ((said === 0 && s > 1) || (said === 1 && s > 5.2)) { said++; fx.add(emote("hoo hoo", "#e8e0ff", .9), perch.clone().add(V3(.6, 1.4, 0)), .5, 1.8); } }
   else { owl.position.copy(perch).lerp(to, k * k); owl.position.y += Math.sin(k * Math.PI); owl.rotation.y = heading(to.x - perch.x, to.z - perch.z); }
   u.wings.forEach((w, n) => w.rotation.x = i === 1 ? 0 : (n ? -1 : 1) * (1.2 + Math.sin(t * 16) * .8));
   fx.step(dt); if (i > 2) { gone(owl); fx.clear(); return false; } return true; }; } },

 /* 9. a fox: creeps up, pounces on nothing much, and leaves with somebody's sock */
 fox: { when: (e) => e.dark || e.hour < 7, make() {
  const fox = beast("#d9641f", "#f6ead8", 1.45, { ears: .28, tail: .85, bushy: .14 }), u = fox.userData, size = u.k;
  const prey = [-4.2, 5.4], a = route([LEFT_GAP, LEFT_IN, [-6, 5.6]]), b = route([prey, [-5.6, 4.2], LEFT_IN, LEFT_GAP]);
  const sock = group(); stick(sock, "#e8343f", [0, 0, 0], [0, -.3, 0], .07); stick(sock, "#ffffff", [0, -.3, 0], [.16, -.34, 0], .07); sock.position.set(prey[0], .4, prey[1]);
  return (t) => {
   const [i, s, k] = part(t, [a.len / 2.2, 2, .8, 1.4, b.len / 3]);
   let y = 0, d = 0;
   if (i === 0) { d = s * 2.2; place(fox, a, d); trot(fox, d * 5); fox.scale.setScalar(size * Math.max(.001, smooth(d / 1.3))); }
   else if (i === 1) { fox.position.set(-6, 0, 5.6); fox.rotation.y = heading(prey[0] + 6, prey[1] - 5.6); trot(fox, 0, 0); fox.scale.set(size, size * (1 - .25 * smooth(s * 2)), size); u.tail.rotation.x = Math.sin(t * 14) * .35 * (s > .8 ? 1 : 0); }
   else if (i === 2) { fox.position.set(-6 + (prey[0] + 6) * k, Math.sin(k * Math.PI) * 1.8, 5.6 + (prey[1] - 5.6) * k); fox.rotation.z = Math.cos(k * Math.PI) * .6; fox.scale.setScalar(size); }
   else if (i === 3) { fox.position.set(prey[0], 0, prey[1]); fox.rotation.z = 0; u.head.position.y = .76 - Math.sin(k * Math.PI) * .5; }
   else { d = s * 3; place(fox, b, d, Math.abs(Math.sin(t * 8)) * .08); trot(fox, d * 5); u.head.position.y = .82; fox.scale.setScalar(size * Math.max(.001, smooth((b.len - d) / 1.3)));
     fox.updateMatrixWorld(true); sock.position.copy(LIFE.worldToLocal(u.head.localToWorld(V3(.3, -.05, 0)))); sock.visible = d < b.len - .6; }
   y = y || 0;
   if (i > 4) { gone(fox); gone(sock); return false; } return true; }; } },

 /* 10. a squirrel climbs the topiary and drops an acorn on its nose */
 squirrel: { dino: true, when: (e) => e.day && !e.rain && dinoHome(), make() {
  const d = FIXED.dino; d.updateMatrix(); const rest = d.rotation.z;
  const headTop = V3(.82, 2.0, 0).applyMatrix4(d.matrix), nose = V3(1.35, 1.75, 0).applyMatrix4(d.matrix);
  const sq = beast("#a9632c", "#f0d9bd", .9, { ears: .18, tail: .9, bushy: .17 }), size = sq.userData.k, nut = ball(LIFE, "#c08a3e", 0, 0, 0, .14, .17, .14);
  const r = route([LEFT_GAP, LEFT_IN, [-4, 6], [0, 9.4], [4, 8], [d.position.x - 1.3, d.position.z + .4]]), from = V3(d.position.x - 1.3, 0, d.position.z + .4), fx = puffs();
  return (t, dt) => {
   const [i, s, k] = part(t, [r.len / 5, .9, 2.4, .5, 1.6, .9, r.len / 5]);
   nut.visible = i >= 2 && i <= 4;
   if (i === 0) { place(sq, r, s * 5, Math.abs(Math.sin(t * 11)) * .25); trot(sq, t * 18); sq.scale.setScalar(size * Math.max(.001, smooth(s * 2))); }
   else if (i === 1) { sq.position.copy(from).lerp(headTop, k); sq.position.y += Math.sin(k * Math.PI) * 1.2; sq.rotation.y = heading(headTop.x - from.x, headTop.z - from.z); }
   else if (i === 2) { sq.position.copy(headTop); trot(sq, 0, 0); sq.userData.tail.rotation.x = Math.sin(t * 6) * .3; nut.position.copy(headTop).add(V3(.3, .75 + Math.abs(Math.sin(t * 12)) * .05, .2)); }
   else if (i === 3) { nut.position.copy(headTop).lerp(nose, k); nut.position.y += .5 * (1 - k * k); }
   else if (i === 4) { if (s - dt <= 0) fx.add(emote("BONK", "#ffd23e", 1.1), nose.clone().add(V3(0, 1.2, 0)), .6, 1.4); nut.position.copy(nose); nut.position.y = Math.max(.15, nose.y - s * s * 3); d.rotation.z = rest + Math.sin(s * 30) * .12 * Math.max(0, 1 - s); }
   else if (i === 5) { d.rotation.z = rest; sq.position.copy(headTop).lerp(from, k); sq.position.y += Math.sin(k * Math.PI) * .8; }
   else { const dd = r.len - s * 5; place(sq, r, Math.max(0, dd), Math.abs(Math.sin(t * 11)) * .25); sq.rotation.y += Math.PI; trot(sq, t * 18); sq.scale.setScalar(size * Math.max(.001, smooth(dd / 1.3))); }
   fx.step(dt); if (i > 6) { d.rotation.z = rest; gone(sq); gone(nut); fx.clear(); return false; } return true; }; } },

 /* 11. frogs out in the wet */
 frogs: { when: (e) => e.rain, make() {
  const frogs = [0, 1, 2].map((i) => { const g = frogModel(), z = between(4, 7.5); return { g, at: i * 1.1, x: -7 - i * .4, z, dz: between(-.12, .12) }; }), fx = puffs(); let next = 2;
  return (t, dt) => {
   frogs.forEach((f, i) => { const u = Math.max(0, t - f.at), hop = Math.floor(u / 1.1), k = Math.min(1, (u - hop * 1.1) / .45), x = f.x + (hop + smooth(k)) * .85;
     f.g.position.set(x, Math.sin(k * Math.PI) * .9, f.z + Math.sin(hop + i) * .3 + f.dz * u); f.g.rotation.y = Math.sin(hop * 2 + i) * .4; f.g.userData.throat.scale.setScalar(k >= 1 ? .1 + Math.max(0, Math.sin(u * 9)) * .12 : .09);
     f.g.scale.setScalar(1.6 * Math.max(.001, smooth(Math.min(u, (11 - t) / 1)))); });
   if (t > next && t < 9.5) { next += 1.6; const f = oneOf(frogs); fx.add(emote("ribbit", "#b8ff8a", .8), f.g.position.clone().add(V3(0, 1.3, 0)), .4, 1.3); }
   fx.step(dt); if (t > 11) { frogs.forEach((f) => gone(f.g)); fx.clear(); return false; } return true; }; } },

 /* 12. a snail crosses the front lawn, very slowly, and then isn't slow at all */
 snail: { when: (e) => e.rain || e.dark, make() {
  const g = snailModel(), fx = puffs(), x = 8.2; let next = 0, boom = false;
  g.rotation.y = heading(0, 1);
  return (t, dt) => {
   const slow = 11, from = -3.4, z = from + Math.min(t, slow) * .3 + (t > slow + 1.2 ? Math.pow(t - slow - 1.2, 2) * 9 : 0);      // across the view
   g.position.set(x, 0, z); g.userData.eyes.forEach((e, i) => e.rotation.z = Math.sin(t * 1.3 + i * 2) * .25 - (t > slow + 1.2 ? .8 : 0));
   g.scale.setScalar(3 * Math.max(.001, smooth(Math.min(t, (3.6 - z) / 1.5))));
   if (t < slow && t > next) { next += .7; fx.add(spark(V3(0, 0, 0), "#dff4ff", .08), V3(x, .08, z - 1.1), .02, 4); }
   if (t > slow && !boom) { boom = true; fx.add(emote("...!", "#ffffff", .9), V3(x, 2.4, z), .2, 1.1); }
   if (t > slow + 1.2) for (let i = 0; i < 2; i++) fx.add(spark(V3(0, 0, 0), oneOf(["#ff9440", "#ffd23e"]), .16), V3(x + between(-.2, .2), between(.1, .6), z - 1.1 - i * .4), .1, .5);
   fx.step(dt); if (z > 3.6 && t > slow + 2.4) { gone(g); fx.clear(); return false; } return true; }; } },

 /* 13. a dash from the car in the rain: the umbrella has other ideas */
 brolly: { when: (e) => e.rain, make() {
  const man = person("#e0962a"), size = man.userData.k, umb = group(man, .1, 1.45, .3); stick(umb, "#2a2e38", [0, 0, 0], [0, 1.05, 0], .03);
  const shade = add(umb, new T.ConeGeometry(.85, .4, 8, 1, true), lm("#d8232f", { side: T.DoubleSide }), 0, 1.1, 0);
  const r = route([[1.4, 7], [.2, 6], [BX, 4.6], DOOR]), mid = r.len * .5, fx = puffs(); let said = false;
  return (t, dt) => {
   const [i, s, k] = part(t, [mid / 2.6, 2.6, (r.len - mid) / 3.6, 1.2]);
   const d = i === 0 ? s * 2.6 : i === 1 ? mid : mid + Math.min(1, i === 2 ? k : 1) * (r.len - mid);
   tread(man, r, d); man.userData.arms[1].rotation.z = 2.5; man.scale.setScalar(size * Math.max(.001, smooth(Math.min(t, i >= 3 ? 1 - k : 1))));
   const flip = i === 1 ? smooth(s * 4) : i > 1 ? 1 : 0; shade.rotation.z = flip * Math.PI; shade.position.y = 1.1 + flip * .25; umb.rotation.z = i === 1 ? Math.sin(t * 17) * .35 * (s < 1.8 ? 1 : 0) : 0;
   if (i === 1 && !said && s > .4) { said = true; fx.add(emote("oh NO", "#ffffff", 1.1), man.position.clone().add(V3(0, 3, 0)), .3, 1.8); }
   fx.step(dt); if (i > 3) { gone(man); fx.clear(); return false; } return true; }; } },

 /* 14. mowing the lawn, until the mower decides to leave */
 mower: { when: (e) => e.day && !e.rain && e.hour >= 9, make() {
  const man = person("#3b8ce8"), size = man.userData.k, m = group(); bx(m, lm("#d8232f"), .7, .28, .6, 0, .3, 0); ball(m, "#2a2e38", .05, .52, 0, .2);
  for (const x of [-.3, .3]) for (const z of [-.33, .33]) add(m, new T.CylinderGeometry(.15, .15, .1, 10), lm("#1d212b"), x, .15, z).rotation.x = Math.PI / 2;
  stick(m, "#2a2e38", [-.34, .35, 0], [-.95, 1.05, 0], .035);
  const cut = mat("#a9d283", { transparent: true, opacity: .9 }), stripes = [], r = route([[-6.8, 4.4], [-2.6, 4.6], [-2.4, 5.6], [-6.6, 5.9]]), flee = route([[-6.6, 5.9], [-4, 7], [-.5, 8.6], [-3, 9], LEFT_IN, LEFT_GAP]), fx = puffs();
  let done = 0, told = false;
  return (t, dt) => {
   const [i, s] = part(t, [r.len / 1.5, 1.4, flee.len / 4.2, 1.5]);
   if (i === 0) { const d = s * 1.5; place(m, r, d); tread(man, r, d - 1.15); man.userData.arms.forEach((a) => a.rotation.z = 1);
     man.scale.setScalar(size * Math.max(.001, smooth(t))); m.scale.setScalar(Math.max(.001, smooth(t)));
     if (d > done) { done += .4; const at = r.at(d), patch = bx(LIFE, cut, .46, .02, .62, at.p.x, .015, at.p.z); patch.rotation.y = at.r; stripes.push(patch); } }
   else if (i === 1) { m.position.y = Math.abs(Math.sin(t * 30)) * .09; m.rotation.z = Math.sin(t * 26) * .08; stepOut(man, 0, 0); if (s - dt <= 0) fx.add(emote("BRRRM!", "#ffd23e", 1), m.position.clone().add(V3(0, 1.8, 0)), .4, 1.3); }
   else { const d = i === 2 ? s * 4.2 : flee.len; place(m, flee, d); m.rotation.z = 0; tread(man, flee, d - 2.4); man.userData.arms.forEach((a, n) => a.rotation.z = 2.4 + Math.sin(t * 15 + n * 3) * .5);
     if (!told && i === 2 && s > .5) { told = true; fx.add(emote("oi!!", "#ffffff", 1), man.position.clone().add(V3(0, 2.8, 0)), .5, 1.6); }
     m.visible = d < flee.len - .1; man.scale.setScalar(size * Math.max(.001, i === 2 ? smooth((flee.len - d + 2.4) / 1.5) : 1 - smooth(s / 1.2)));
     if (i >= 3) stripes.forEach((p) => p.scale.z = Math.max(.001, 1 - smooth(s / 1.4))); }
   fx.step(dt); if (i > 3) { gone(man); gone(m); stripes.forEach(gone); cut.dispose(); fx.clear(); return false; } return true; }; } },

 /* 15. a kite, and the one thing on the plot it can get stuck on */
 kite: { when: (e) => e.day && !e.rain, make() {
  const kid = person("#7a5bd6", "#33415e", .7), kite = kiteModel(), u = kite.userData, stand = V3(-5.2, 0, 4.6), pylon = V3(2.1, 9.6 * .74, -8.8), fx = puffs(); let told = false;
  kid.position.copy(stand);
  return (t, dt) => {
   const [i, s, k] = part(t, [6, 2, 3.5, 3]);
   const air = V3(-4.5 + Math.sin(t * 1.3) * 2.2, 7.4 + Math.sin(t * 2.6) * 1.1, 1.5 + Math.cos(t * .9) * 1.5);
   if (i === 0) { kite.position.copy(stand).add(V3(0, 1.6, 0)).lerp(air, smooth(s / 2)); }
   else if (i === 1) { kite.position.copy(air).lerp(pylon, smooth(k)); }
   else if (i === 2) { kite.position.copy(pylon); kite.position.x += Math.sin(t * 20) * .12 * (Math.sin(t * 3) > 0 ? 1 : 0); if (!told) { told = true; fx.add(emote("uh oh", "#ffffff", 1), stand.clone().add(V3(0, 2.4, 0)), .4, 2.4); } kid.position.y = s > 1.5 ? Math.abs(Math.sin(t * 9)) * .2 : 0; }
   else { kite.position.copy(pylon).add(V3(-s * 1.5, s * 2.5, s * 1.2)); kid.position.y = 0; }
   kid.rotation.y = heading(kite.position.x - stand.x, kite.position.z - stand.z); kid.userData.arms[1].rotation.z = i < 3 ? 2 + Math.sin(t * 5) * .25 : 3;
   kite.quaternion.copy(CAM.quaternion); kite.rotateZ(Math.sin(t * 3) * .25);
   u.bows.forEach((b, n) => b.position.copy(kite.position).add(V3(Math.sin(t * 6 - n) * .25, -.75 - n * .38, 0)));
   const hand = stand.clone().add(V3(0, 1.25 + kid.position.y, 0)); u.string.geometry.setFromPoints([i < 3 ? hand : kite.position.clone().add(V3(.4, -2.6, 0)), kite.position]);
   kid.scale.setScalar(kid.userData.k * Math.max(.001, smooth(Math.min(t, (14.5 - t) / .8))));
   fx.step(dt); if (i > 3) { gone(kid); gone(kite); u.bows.forEach(gone); u.string.material.dispose(); gone(u.string); fx.clear(); return false; } return true; }; } },

 /* 16. tea is here: a scooter, a box, somebody at the door */
 pizza: { when: (e) => e.hour >= 17 && e.hour < 22, make() {
  const bike = scooter(), u = bike.userData, size = bike.scale.x, inR = route([DRIVE_END, [.1, 9.2], [0, 5.4], [-.2, 3.8]]), outR = route([[-.2, 3.8], [-2, 4.4], [-.9, 6], [-.1, 9], DRIVE_END]);
  const who = person("#2f9e8f"), box = soft(LIFE, .7, .12, .7, lm("#c98a4a"), 0, 0, 0, .03), fx = puffs(); who.position.set(DOOR[0], 0, DOOR[1] - .2); who.rotation.y = heading(.3, 1);
  const v = 3, arrive = inR.len / v; let rolled = 0, yum = false;
  return (t, dt) => {
   const [i, s, k] = part(t, [arrive, 3.4, outR.len / v]);
   const home = i === 1 ? smooth(Math.min(s / .6, (3.4 - s) / .6)) : 0; who.scale.setScalar(who.userData.k * Math.max(.001, home)); who.visible = home > .02;
   box.visible = i === 1 && s > .5;
   if (i === 0) { const d = s * v; place(bike, inR, d); rolled = d; bike.scale.setScalar(size * Math.max(.001, smooth(d / 1.5))); }
   else if (i === 1) { box.position.set(-.4, 1.05, 3.1).lerp(V3(DOOR[0] + .15, 1.05, DOOR[1] + .2), smooth((s - .9) / .9)); who.userData.arms[1].rotation.z = 1.4; u.box.scale.y = s < .5 ? 1.5 : 1;
     if (!yum && s > 2) { yum = true; fx.add(emote("yum!", "#ffd23e", 1), who.position.clone().add(V3(0, 2.6, 0)), .5, 1.5); } }
   else { const d = outR.len * k; place(bike, outR, d); rolled = inR.len + d; bike.scale.setScalar(size * Math.max(.001, smooth((outR.len - d) / 1.5))); }
   u.wheels.forEach((w) => w.rotation.z = -rolled / .3);
   fx.step(dt); if (i > 2) { gone(bike); gone(who); gone(box); fx.clear(); return false; } return true; }; } },

 /* 17. visitors from further away, who are only interested in the topiary */
 ufo: { dino: true, when: (e) => e.dark && dinoHome(), make() {
  const d = FIXED.dino, rest = d.position.clone(), rot = d.rotation.y, tip = d.rotation.z, ship = saucer(), u = ship.userData, high = V3(rest.x, 8, rest.z), fx = puffs(); let said = 0;
  return (t, dt) => {
   const [i, s, k] = part(t, [3, 1, 3.5, 1.2, 2.2, 1, 2]);
   if (i === 0) ship.position.set(-16, 14, -4).lerp(high, 1 - Math.pow(1 - k, 3)); else if (i < 6) ship.position.copy(high).add(V3(Math.sin(t * 2) * .15, Math.sin(t * 3) * .2, 0)); else ship.position.copy(high).lerp(V3(18, 16, 2), k * k * k);
   ship.rotation.y += dt * 2.5; u.lamps.forEach((l, n) => l.material.color.set((Math.floor(t * 6) + n) % 3 ? "#ffd23e" : "#ff5c98")); u.beam.visible = i >= 1 && i <= 4;
   const lift = i === 2 ? smooth(k) * 4.2 : i === 3 ? 4.2 : i === 4 ? 4.2 * Math.max(0, 1 - k * k * 2.2) : 0;
   d.position.y = lift + (i === 4 && k > .68 ? Math.abs(Math.sin((k - .68) * 20)) * .5 * (1 - k) * 3 : 0); d.rotation.y = i === 2 || i === 3 ? rot + t * 3 : rot; d.rotation.z = i === 3 ? Math.sin(t * 8) * .2 : tip;
   if (said === 0 && i === 3) { said = 1; fx.add(emote("??", "#a8ffd0", 1.3), ship.position.clone().add(V3(0, 1.8, 0)), .3, 1.5); }
   if (said === 1 && i === 4 && k > .7) { said = 2; fx.add(emote("rejected!", "#ffffff", 1), V3(rest.x, 3.8, rest.z), .4, 1.8); }
   fx.step(dt); if (i > 6) { d.position.copy(rest); d.rotation.y = rot; d.rotation.z = tip; u.lamps.forEach((l) => l.material.dispose()); u.beam.material.dispose(); gone(ship); fx.clear(); return false; } return true; }; } },

 /* 18. Christmas: a sleigh on the roof and somebody down the chimney */
 santa: { when: (e) => e.dark && e.month === 11, make() {
  const sleigh = group(); soft(sleigh, 1.4, .55, .8, lm("#c8102e"), -.9, .2, 0, .14); for (const z of [-.42, .42]) stick(sleigh, "#e8c56a", [-1.8, .06, z], [.1, .06, z], .045);
  ball(sleigh, "#8a6438", -1.45, .95, 0, .34); const deer = [.7, 1.9].map((x) => { const b = reindeer(x); sleigh.add(b); return b; }); ball(deer[1].userData.head, "#ff2a2a", .3, -.03, 0, .08);
  const santa = group(sleigh, -.85, .7, 0); ball(santa, "#c8102e", 0, .25, 0, .3, .34, .3); ball(santa, "#f0c3a0", .06, .72, 0, .18); ball(santa, "#ffffff", .18, .62, 0, .14, .12, .16); add(santa, new T.ConeGeometry(.18, .4, 8), lm("#c8102e"), 0, 1.02, 0); ball(santa, "#ffffff", 0, 1.24, 0, .08);
  const land = roofRidge(-1.6), from = V3(-20, 14, 8), away = V3(20, 16, -8), chim = chimneyTop(), fx = puffs(); let ho = 0;
  return (t, dt) => {
   const [i, s, k] = part(t, [4, 1, 1.3, 2.4, 1.3, 1, 4]);
   if (i === 0) { sleigh.position.copy(from).lerp(land, 1 - (1 - k) * (1 - k)); sleigh.position.y += Math.sin(k * Math.PI) * 2; }
   else if (i < 6) sleigh.position.copy(land); else { sleigh.position.copy(land).lerp(away, k * k); sleigh.position.y += Math.sin(k * Math.PI) * 1.5; }
   deer.forEach((b) => trot(b, t * 14, i === 0 || i === 6 ? 1 : 0));
   const seat = V3(-.85, .7, 0), flue = chim.clone().sub(land);
   if (i === 2) { santa.position.copy(seat).lerp(flue.clone().add(V3(0, .1, 0)), k); santa.position.y += Math.sin(k * Math.PI) * 1.4; santa.scale.setScalar(1); }
   else if (i === 3) { santa.position.copy(flue); santa.position.y += .1 - Math.min(1, s / .5) * 1.1 + Math.max(0, (s - 1.9) / .5) * 1.1; santa.scale.setScalar(Math.max(.001, 1 - smooth(Math.min(s / .5, (2.4 - s) / .5)))); if (s > .6 && s < 1.9) fx.add(spark(V3(0, 0, 0), oneOf(["#ffd23e", "#ffffff", "#7dff5a"]), .07), chim.clone().add(V3(between(-.4, .4), .1, between(-.3, .3))), 1.2, .8); }
   else if (i === 4) { santa.scale.setScalar(1); santa.position.copy(flue).lerp(seat, k); santa.position.y += Math.sin(k * Math.PI) * 1.4; }
   else santa.position.copy(seat);
   if ((ho === 0 && i === 1) || (ho === 1 && i === 6 && s > .4)) { ho++; fx.add(emote("ho ho ho!", "#ffffff", 1.3), sleigh.position.clone().add(V3(0, 3, 0)), .5, 2); }
   fx.step(dt); if (i > 6) { gone(sleigh); fx.clear(); return false; } return true; }; } },

 /* 19. a mole, three holes and no plan */
 moles: { when: (e) => !e.rain, make() {
  const spots = shuffle([[-6.2, 4.4], [-4.4, 6.3], [-3.1, 4.6], [-5.2, 5.2]]).slice(0, 3);
  const hills = spots.map(([x, z]) => { const h = group(LIFE, x, 0, z); ball(h, "#6e5136", 0, .02, 0, .55, .26, .55); for (let i = 0; i < 6; i++) ball(h, "#5a4028", Math.cos(i) * .55, .05, Math.sin(i) * .55, .09); h.scale.setScalar(.001); return h; });
  const mole = group(); mole.scale.setScalar(1.5); ball(mole, "#4a4550", 0, .2, 0, .24, .34, .24); ball(mole, "#ff9ab0", .24, .34, 0, .09); for (const z of [-.09, .09]) { ball(mole, "#141821", .18, .47, z, .035); ball(mole, "#ff9ab0", .15, .12, z * 2.6, .1, .05, .09); }
  return (t) => {
   hills.forEach((h, i) => h.scale.setScalar(Math.max(.001, smooth((t - i * .9) / .7) * (1 - smooth((t - 11.5) / .8)))));
   const n = Math.floor((t - 2.8) / 2.2), u = (t - 2.8) / 2.2 - n;
   mole.visible = n >= 0 && n < 4;
   if (mole.visible) { const [x, z] = spots[[0, 2, 1, 2][n]]; mole.position.set(x, -.7 + .85 * smooth(Math.min(u / .2, (1 - u) / .2)), z); mole.rotation.y = heading(.4, 1) + (u > .35 && u < .55 ? .9 : u >= .55 && u < .75 ? -.9 : 0); }
   if (t > 12.5) { hills.forEach(gone); gone(mole); return false; } return true; }; } },

 /* 20. a kick-about that ends at a window */
 football: { when: (e) => e.day && !e.rain, make() {
  // a ground floor window, the one nearest the front, kicked at from an angle so the inverter doesn't hide the game
  const p = seenPanes().slice().sort((a, b) => a.g.position.y - b.g.position.y || faceOf(b).pos.z - faceOf(a).pos.z)[0], f = faceOf(p), hit = paneAt(p, 0, 0, .35), n = f.n.clone().applyQuaternion(HOUSE.quaternion.clone().invert()).setY(0).normalize();
  const spot = V3(hit.x + n.x * 2.3, 0, hit.z + n.z * 2.3 + (Math.abs(n.x) > .5 ? 2.4 : 0)), kid = person("#d8232f", "#ffffff", .7), size = kid.userData.k;
  const b = ball(LIFE, "#ffffff", 0, 0, 0, .34); for (let i = 0; i < 5; i++) ball(b, "#1d212b", Math.cos(i * 1.26) * .8, Math.sin(i * 2.1) * .6, Math.sin(i * 1.26) * .8, .3);
  kid.position.copy(spot); const rest = spot.clone().addScaledVector(n, -.6).setY(.34), fx = puffs(); let smashed = false, who = null;
  const run = route([[spot.x, spot.z], [spot.x + n.x * 1.5, spot.z + n.z * 1.5], [spot.x + n.x * 1.5 - n.z * 3, spot.z + n.z * 1.5 + n.x * 3]]);
  return (t, dt) => {
   const [i, s, k] = part(t, [3, .9, 1.8, 2.2]);
   if (i === 0) { kid.rotation.y = heading(-n.x, -n.z); const touch = (s % 1); b.position.copy(rest); b.position.y = .34 + Math.abs(Math.sin(touch * Math.PI)) * 1.3; kid.userData.legs[1].rotation.z = touch < .15 || touch > .85 ? .9 : 0; kid.scale.setScalar(size * Math.max(.001, smooth(s))); }
   else if (i === 1) { kid.userData.legs[1].rotation.z = 1.4 * Math.sin(Math.min(1, k * 3) * Math.PI); b.position.copy(rest).lerp(hit, k); b.position.y += Math.sin(k * Math.PI) * 1.2; }
   else if (i === 2) { if (!smashed) { smashed = true; fx.add(emote("CRASH!", "#ff5c5c", 1.4), hit.clone().add(V3(0, 1, 0)), .4, 1.4); for (let j = 0; j < 10; j++) fx.add(spark(V3(0, 0, 0), "#dff4ff", .07), hit.clone().add(V3(between(-.6, .6), between(-.5, .5), between(-.3, .3))), between(-1.4, .6), .9); }
     b.position.copy(hit).addScaledVector(n, Math.min(2.4, s * 2)); b.position.y = Math.max(.34, hit.y - s * s * 2.5); if (s > .8 && !who) who = figure(p); if (who) { who.userData.arm.visible = true; who.userData.arm.rotation.z = Math.sin(t * 16) * .5; } }
   else { const dd = Math.min(run.len, s * 4); tread(kid, run, dd); kid.scale.setScalar(size * Math.max(.001, smooth((run.len - dd) / 1.2))); if (who) who.userData.arm.rotation.z = Math.sin(t * 16) * .5; b.scale.setScalar(.34 * Math.max(.001, 1 - smooth((s - 1) / 1))); }
   fx.step(dt); if (i > 3) { gone(kid); gone(b); if (who) gone(who); fx.clear(); return false; } return true; }; } },
};
/* ---------- visitors: now and then something happens in the garden, one thing at a time ---------- */
const between = (a,b) => a + Math.random()*(b-a), oneOf = a => a[Math.floor(Math.random()*a.length)];
let LIFE = null, act = null, nextAct = 6, recent = [], asked = 0;
const M = {};
const lm = (c,o) => M[c] || (M[c] = mat(c,o));
function buildLife(){ LIFE = new T.Group(); HOUSE.add(LIFE); Object.assign(ACTS, MORE_ACTS); }
const ball = (p,c,x,y,z,rx,ry=rx,rz=rx) => { const o = add(p, new T.IcosahedronGeometry(1,2), lm(c), x,y,z); o.scale.set(rx,ry,rz); return o; };
const stick = (p,c,a,b,r) => strut(p,a,b,r,lm(c));
const group = (p,x=0,y=0,z=0) => { const g = new T.Group(); g.position.set(x,y,z); (p||LIFE).add(g); return g; };
const gone = g => { g.traverse(o => o.geometry?.dispose()); g.removeFromParent(); };

/* a walk through a list of [x,z] spots, corners rounded; animals are built facing +x */
function route(spots){ const v = spots.map(([x,z]) => new T.Vector3(x,0,z)).filter((p,i,a) => !i || p.distanceTo(a[i-1])>.05);
 if (v.length<2) v.push(v[0].clone().add(new T.Vector3(.01,0,0)));
 const c = new T.CatmullRomCurve3(v, false, "centripetal"); c.arcLengthDivisions = 400; const len = c.getLength();
 return {len, at(d){ const u = Math.max(0, Math.min(1, d/len)), t = c.getTangentAt(u); return {p:c.getPointAt(u), r:Math.atan2(-t.z, t.x)}; }}; }
const place = (o,r,d,y=0) => { const s = r.at(d); o.position.set(s.p.x, y, s.p.z); o.rotation.y = s.r; };
const turn = (o,to,dt,rate=6) => { const d = ((to-o.rotation.y+Math.PI)%(2*Math.PI)+2*Math.PI)%(2*Math.PI)-Math.PI; o.rotation.y += d*(1-Math.exp(-rate*dt)); };
const ease = (now,to,dt,rate=5) => now + (to-now)*(1-Math.exp(-rate*dt));
const smooth = k => { k = Math.max(0, Math.min(1,k)); return k*k*(3-2*k); };
/* grow in and out at the ends of a walk, so nothing pops into view */
const fade = (o,base,d,len) => o.scale.setScalar(base*Math.max(.001, smooth(Math.min(d, len-d)/1.3)));
const OUT = [-9.6,5.1], IN = [-7.8,4.1];                          // just outside and just inside the gap in the hedge
const lawn = () => [between(-6,-2.8), between(3.8,6.8)];                       // the open grass on the left

/* ---- the models ---- */
function duck(parent, k, body, head){ const g = group(parent); g.scale.setScalar(k);
 ball(g,body,0,.48,0,.46,.3,.32); ball(g,head,.34,.86,0,.22); ball(g,"#ff9a1f",.58,.83,0,.14,.06,.1); add(g, new T.ConeGeometry(.16,.34,7), lm(body), -.5,.58,0).rotation.z = 1.1;
 for (const z of [-.12,.12]) { ball(g,"#141821",.5,.92,z,.035); g.userData["f"+(z>0)] = stick(g,"#ff9a1f",[.02,.26,z],[.06,0,z],.05); } return g; }
function dogModel(){ const g = group(); const fur = "#c8893f", dk = "#6e4a2a"; g.scale.setScalar(1.45);
 const body = group(g); ball(body,fur,0,.72,0,.66,.36,.34); ball(body,"#f3e3c6",.34,.64,0,.34,.3,.3);
 const head = group(body,.66,1.1,0); ball(head,fur,0,0,0,.33,.3,.3); ball(head,"#f3e3c6",.28,-.07,0,.22,.15,.17); ball(head,"#141821",.49,-.04,0,.07);
 for (const z of [-.26,.26]) { ball(head,dk,-.05,.06,z,.13,.27,.08); ball(head,"#141821",.25,.1,z*.55,.045); }
 const tongue = ball(head,"#ff6d86",.36,-.24,0,.1,.04,.08);
 const tail = group(body,-.62,.86,0); stick(tail,fur,[0,0,0],[-.32,.46,0],.09);
 const legs = [[.42,.2],[.42,-.2],[-.4,.2],[-.4,-.2]].map(([x,z]) => { const l = group(body,x,.62,z); stick(l,fur,[0,0,0],[0,-.6,0],.1); ball(l,dk,.05,-.6,0,.13,.08,.11); return l; });
 g.userData = {body, head, tail, legs, tongue}; return g; }
function badgerModel(){ const g = group(); g.scale.setScalar(1.7);
 ball(g,"#6d6f76",0,.45,0,.66,.36,.38); const head = group(g,.7,.5,0); ball(head,"#f4f4f2",0,0,0,.3,.23,.24); ball(head,"#f4f4f2",.25,-.06,0,.18,.13,.14); ball(head,"#141821",.44,-.06,0,.07);
 for (const z of [-.14,.14]) { ball(head,"#22252d",.02,.07,z,.3,.1,.075); ball(head,"#f4f4f2",-.14,.24,z*1.5,.09); ball(head,"#ffffff",.2,.09,z*1.35,.035); }
 ball(g,"#e9e9e6",-.68,.45,0,.18,.12,.12);
 g.userData = {head, legs:[[.36,.2],[.36,-.2],[-.36,.2],[-.36,-.2]].map(([x,z]) => { const l = group(g,x,.32,z); stick(l,"#22252d",[0,0,0],[0,-.3,0],.11); return l; })}; return g; }
function hedgehogModel(){ const g = group(); g.scale.setScalar(2.1); const spikes = group(g);
 ball(spikes,"#6b5138",0,.3,0,.4,.3,.32);
 for (let i=0;i<70;i++){ const a=i*2.39996, u=(i+.5)/70, el = Math.asin(u*.95), n = new T.Vector3(Math.cos(el)*Math.cos(a)*.4, Math.sin(el)*.3, Math.cos(el)*Math.sin(a)*.32);
  if (n.x>.22 && n.y<.2) continue; const c = add(spikes, new T.ConeGeometry(.045,.2,5), lm(i%3?"#8a6b47":"#4d3a28"), n.x, .3+n.y, n.z, false); c.quaternion.setFromUnitVectors(new T.Vector3(0,1,0), n.normalize()); }
 const face = group(g,.36,.2,0); ball(face,"#d9b48a",0,0,0,.17,.13,.14); ball(face,"#141821",.18,-.01,0,.05); for (const z of [-.08,.08]) ball(face,"#141821",.09,.07,z,.028);
 g.userData = {face, spikes}; return g; }
function birdModel(c){ const g = group(); g.scale.setScalar(1.15);
 ball(g,c,0,.22,0,.27,.19,.18); ball(g,c,.22,.4,0,.14); ball(g,"#ffb21f",.38,.39,0,.09,.04,.04); ball(g,"#ff7a5c",.1,.18,0,.2,.14,.19);
 for (const z of [-.1,.1]) ball(g,"#141821",.3,.45,z,.028); add(g, new T.ConeGeometry(.09,.3,6), lm(c), -.36,.28,0).rotation.z = 1.35;
 const wings = [-1,1].map(s => { const w = group(g,0,.28,s*.13); ball(w,c,-.05,0,s*.2,.17,.035,.24); return w; });
 g.userData = {wings}; return g; }
function postmanModel(){ const g = group(); g.scale.setScalar(1.15); const red = "#d8232f", blk = "#1d212b";
 const wheels = [-.62,.62].map(x => { const w = group(g,x,.42,0); add(w, new T.TorusGeometry(.4,.055,8,26), lm(blk), 0,0,0); for (let i=0;i<4;i++) add(w, new T.BoxGeometry(.76,.025,.025), lm("#c6cbd4"), 0,0,0, false).rotation.z = i*.785; return w; });
 [[[-.62,.42,0],[-.2,.98,0]],[[-.2,.98,0],[.42,.96,0]],[[.42,.96,0],[.62,.42,0]],[[-.62,.42,0],[.02,.42,0]],[[.02,.42,0],[-.2,.98,0]],[[.02,.42,0],[.42,.96,0]],[[.42,.96,0],[.4,1.2,0]]].forEach(([a,b]) => stick(g,red,a,b,.045));
 stick(g,blk,[.4,1.2,-.22],[.4,1.2,.22],.035);
 const rider = group(g);
 for (const z of [-.13,.13]) { stick(rider,blk,[-.2,1.1,z],[.12,.86,z],.09); stick(rider,blk,[.12,.86,z],[.02,.46,z],.075); }
 stick(rider,"#e8343f",[-.2,1.12,0],[.06,1.66,0],.2); ball(rider,"#f0c3a0",.14,1.95,0,.18); ball(rider,red,.12,2.06,0,.21,.13,.21); ball(rider,red,.3,2.02,0,.12,.03,.14);
 const arm = group(rider,.02,1.58,.2); stick(arm,"#e8343f",[0,0,0],[.36,-.34,.02],.07);
 stick(rider,"#e8343f",[.02,1.58,-.2],[.38,1.24,-.18],.07);
 soft(rider, .42,.4,.3, lm("#c7a15a"), -.5,.9,0, .06);
 const parcel = soft(LIFE, .5,.36,.42, lm("#b98b55"), 0,0,0, .03); parcel.visible = false;
 g.userData = {wheels, arm, parcel}; return g; }

/* ---- the topiary's night out: where it is depends on the hour; it walks between places, never through the house or car ---- */
const DEN = {home:[8,5,-2.27], hedge:[-3,8.3,Math.PI], window:[-3.3,3.5,Math.PI/2], car:[-.6,7.6,0], inverter:[6.8,2.9,1.9]};
const nightSpot = () => { if (sunAt(world.t).el > -3) return "home"; const h = world.t;
 return h>=22 ? "hedge" : h>=12 ? "home" : h<2 ? "car" : h<3.5 ? "window" : h<5 ? "inverter" : "home"; };
let dino = null;                                                  // {spot, path, gone, clock}
function dinoStep(dt){
 const d = FIXED.dino, want = nightSpot();
 if (!dino) { const [x,z,r] = DEN[want]; d.position.set(x,0,z); d.rotation.y = r; dino = {spot:want, path:null, gone:0, clock:0}; return; }
 if (act && (act.name==="topiary" || ACTS[act.name].dino)) return;       // something else has hold of it
 if (want!==dino.spot && !dino.path) { const [x,z] = DEN[want];     // along the strip in front of the house
   dino.path = route([[d.position.x,d.position.z],[d.position.x,4.2],[x,4.2],[x,z]]); dino.gone = 0; dino.v = 0; dino.spot = want; }
 if (!dt) return;
 if (dino.path) { const left = dino.path.len-dino.gone; dino.v = ease(dino.v, Math.min(2, .35+left), dt, 3); dino.gone += dino.v*dt; dino.clock += dt*dino.v*2.4;
   const s = dino.path.at(dino.gone), step = Math.min(1, dino.v/1.5);
   d.position.set(s.p.x, Math.abs(Math.sin(dino.clock))*.11*step, s.p.z); turn(d, s.r, dt, 4); d.rotation.z = Math.sin(dino.clock)*.045*step;
   if (dino.gone >= dino.path.len) dino.path = null; }
 else { dino.clock += dt; d.position.y = ease(d.position.y, 0, dt); turn(d, DEN[dino.spot][2], dt, 2.5);
   d.rotation.z = ease(d.rotation.z, dino.spot==="home" ? 0 : Math.min(0, Math.sin(dino.clock*.8))*.14, dt, 3); }    // leans in for a look
}
const dinoHome = () => dino && dino.spot==="home" && !dino.path;

/* ---- the acts: each returns a step(t, dt) that says false when it has finished ---- */
const ACTS = {
 birds:{when:e=>e.day && !e.rain && dinoHome(), make(){
   FIXED.dino.updateMatrix();
   const perch = [[.82,2.11,0],[-.3,1.43,.05],[.55,.17,.55]].slice(0, 1+Math.floor(between(0,3))).map(p => new T.Vector3(...p).applyMatrix4(FIXED.dino.matrix));
   const from = new T.Vector3(between(-12,-7), between(9,12), between(2,9)), to = new T.Vector3(between(8,13), between(10,13), between(-6,4));
   const col = oneOf(["#7a5b45","#3f6fb0","#8a8f99"]), birds = perch.map((p,i) => ({g:birdModel(i? oneOf(["#7a5b45","#3f6fb0","#8a8f99"]) : col), p, at:i*.7, stay:between(4,8), hop:between(0,6)}));
   return (t) => { let left = 0;
     birds.forEach(b => { const u = t-b.at, g = b.g, fly = 3; let flap = 0, pos;
      if (u<0) { g.visible = false; left++; return; }
      if (u<fly) { const k = u/fly, e = 1-(1-k)*(1-k); pos = from.clone().lerp(b.p,e); pos.y += Math.sin(k*Math.PI)*1.6; flap = 1; turn(g, Math.atan2(-(b.p.z-from.z), b.p.x-from.x), .2); left++; }
      else if (u<fly+b.stay) { pos = b.p.clone(); const h = Math.sin((u+b.hop)*2.2); if (h>.82) pos.y += (h-.82)*1.4; g.rotation.y += Math.sin(u*.9+b.hop)*.03; left++; }
      else if (u<fly*2+b.stay) { const k = (u-fly-b.stay)/fly; pos = b.p.clone().lerp(to,k*k); pos.y += Math.sin(k*Math.PI)*1.2; flap = 1; turn(g, Math.atan2(-(to.z-b.p.z), to.x-b.p.x), .2); left++; }
      else { g.visible = false; return; }
      g.visible = true; g.position.copy(pos); g.userData.wings.forEach((w,i) => w.rotation.x = flap ? (i?1:-1)*Math.sin(u*22)*.9 : (i?.35:-.35)); });
     if (!left) birds.forEach(b => gone(b.g)); return left>0; }; }},

 dog:{when:e=>!e.rain, make(){
   const d = dogModel(), u = d.userData, size = d.scale.x; let goal = IN, mode = "enter", left = 0, goals = Math.floor(between(4,7)), v = 0, head = 1.1, lean = 0, tuck = 0, shown = 0, stride = 0;
   const bf = group(); const wings = [-1,1].map(s => { const w = group(bf); ball(w, oneOf(["#ffd23e","#ff7aa2","#9be0ff"]), 0,0,s*.14,.13,.015,.14); return w; });
   d.position.set(OUT[0],0,OUT[1]); d.rotation.y = Math.atan2(-(IN[1]-OUT[1]), IN[0]-OUT[0]);
   return (t,dt) => {
     const dx = goal[0]-d.position.x, dz = goal[1]-d.position.z, far = Math.hypot(dx,dz), moving = mode==="enter"||mode==="run"||mode==="home"||mode==="exit";
     v = ease(v, moving ? Math.min(3.6, .8+far*2) : 0, dt, 4);
     if (moving) { const go = Math.min(v*dt, far); if (far>.001) { d.position.x += dx/far*go; d.position.z += dz/far*go; turn(d, Math.atan2(-dz,dx), dt); }
       if (far<.2) { if (mode==="enter") { mode = "run"; goal = lawn(); } else if (mode==="home") { mode = "exit"; goal = OUT; }
         else if (mode==="exit") { gone(d); gone(bf); return false; } else { mode = oneOf(["sit","sniff","spin","sit"]); left = between(1.6,3); } } }
     else { left -= dt; if (mode==="spin") d.rotation.y += dt*5; if (left<=0) { if (--goals>0) { goal = lawn(); mode = "run"; } else { goal = IN; mode = "home"; } } }
     shown = mode==="exit" ? smooth(far/1.6) : Math.min(1, shown+dt*1.5); d.scale.setScalar(size*Math.max(.001,smooth(shown)));
     stride += dt*(4+v*2.6); const step = Math.min(1, (v + (mode==="spin"?2:0))/2.5);
     head = ease(head, mode==="sniff" ? .62 : 1.1, dt); lean = ease(lean, mode==="sit" ? .3 : mode==="sniff" ? -.18 : 0, dt); tuck = ease(tuck, mode==="sit" ? -1.2 : 0, dt);
     u.legs.forEach((l,i) => l.rotation.z = Math.sin(stride + (i%3?Math.PI:0))*.65*step + (i>1 ? tuck : 0));
     u.body.position.y = Math.abs(Math.sin(stride))*.08*step; u.body.rotation.z = lean;
     u.head.position.y = head; u.tail.rotation.x = Math.sin(t*(mode==="sit"?11:7))*.55; u.tongue.visible = mode!=="sniff";
     bf.visible = mode!=="exit" && t>1.5; bf.position.set(d.position.x+Math.cos(t*1.4)*1.3, 1.9+Math.sin(t*2.3)*.4, d.position.z+Math.sin(t*1.8)*1.1); wings.forEach((w,i) => w.rotation.x = (i?1:-1)*Math.abs(Math.sin(t*12)));
     return true; }; }},

 ducks:{when:e=>e.day, make(){
   const r = route([OUT, IN, [-3.5,between(4,4.6)], [-.8,4.4], [0,6], [0,9], [1.9,11]]);
   const mum = duck(null,1.45,"#8a6a48","#1f7a55"), kids = [...Array(3+Math.floor(between(0,3)))].map(() => duck(null,.82,"#ffd84a","#ffd84a"));
   const slow = Math.floor(between(0,kids.length)), stopAt = between(5,9); let d = 0, v = 0;
   return (t,dt) => { v = ease(v, t>stopAt && t<stopAt+2.4 ? 0 : 1.35, dt, 3); d += v*dt;                  // mum stops to count them
     const step = v/1.35;
     place(mum, r, d, Math.abs(Math.sin(t*6))*.05*step); mum.rotation.x = Math.sin(t*6)*.07*step; mum.visible = d<r.len-.02; fade(mum,1.45,d,r.len);
     kids.forEach((k,i) => { let back = 1.35+i*.95; if (i===slow) back += 2.2*Math.sin(Math.PI*smooth((t-3)/7));
       const kd = d-back; k.visible = kd>0 && kd<r.len-.02; place(k, r, kd, Math.abs(Math.sin(t*9+i))*.06); k.rotation.x = Math.sin(t*9+i)*.1; fade(k,.82,kd,r.len); });
     if (d - 1.35 - kids.length*.95 - 3 > r.len) { gone(mum); kids.forEach(gone); return false; } return true; }; }},

 postman:{when:e=>e.day, make(){
   const g = postmanModel(), u = g.userData, inR = route([[2,11.6],[.1,9.2],[0,5],[-.3,3.3],[-.6,2.9]]), outR = route([[-.6,2.9],[-2,3.8],[-.9,5.4],[-.1,9],[2,11.6]]), v = 2.6, arrive = inR.len/v, wait = 2.6, leave = outR.len/v, size = g.scale.x;
   return (t) => { let rolled;
     if (t<arrive) { const k = t/arrive, d = inR.len*(k + k*k - k*k*k); place(g, inR, d); rolled = d; u.arm.rotation.z = 0; g.scale.setScalar(size*Math.max(.001,smooth(d/1.5))); }
     else if (t<arrive+wait) { const k = t-arrive; u.arm.rotation.z = smooth((k-1)/.4)*(1.9+Math.sin(k*8)*.4); rolled = inR.len; turn(g, outR.at(0).r, .016, 5); u.parcel.visible = k>.7; u.parcel.position.set(-.55,0,2.45); }
     else { const k = Math.min(1,(t-arrive-wait)/leave), d = outR.len*(2*k*k - k*k*k); place(g, outR, d); rolled = inR.len+d; u.arm.rotation.z = 0; g.scale.setScalar(size*Math.max(.001,smooth((outR.len-d)/1.5)));
       if (k>=1) { g.visible = false; if (t > arrive+wait+leave+4) { gone(g); gone(u.parcel); return false; } } }
     u.wheels.forEach(w => w.rotation.z = -rolled/.46); return true; }; }},

 badger:{when:e=>!e.day, make(){
   const g = badgerModel(), u = g.userData, size = g.scale.x, r = route([OUT, IN, [-5.6,between(3.6,4.6)], [-3.4,between(4.5,5.5)], [-4.6,between(6.2,6.8)], IN, OUT]);
   const stops = [between(4,6), between(9,12)]; let d = 0, v = 0, pause = 0, n = 0, nose = 0, stride = 0;
   return (t,dt) => { const sniffing = pause>0; if (sniffing) pause -= dt; else if (n<2 && d>stops[n]) { pause = between(1.8,3); n++; }
     v = ease(v, sniffing ? 0 : 1.15, dt, 4); d += v*dt; stride += dt*v*6; nose = ease(nose, sniffing?1:0, dt, 4);
     place(g, r, d, Math.abs(Math.sin(stride))*.04); fade(g,size,d,r.len);
     u.head.position.y = .5 - nose*.24 + nose*Math.sin(t*10)*.03; u.head.rotation.y = nose*Math.sin(t*2.4)*.5;
     u.legs.forEach((l,i) => l.rotation.z = Math.sin(stride + (i%3?Math.PI:0))*.5*Math.min(1,v));
     if (d>=r.len-.01) { gone(g); return false; } return true; }; }},

 hedgehog:{when:e=>!e.day || e.rain, make(){
   const g = hedgehogModel(), u = g.userData, size = g.scale.x, r = route([OUT, IN, [-5.6,between(3.6,4.4)], [-3.4,between(4.6,5.6)], [-4.8,6.6], IN, OUT]), shy = between(4,7);
   let d = 0, v = 0, curled = 0, done = false, stride = 0;
   return (t,dt) => { if (!done && d>shy) { curled = 3; done = true; } if (curled>0) curled -= dt;
     v = ease(v, curled>0 ? 0 : .85, dt, 5); d += v*dt; stride += dt*v*10;
     place(g, r, d, Math.abs(Math.sin(stride))*.025); fade(g,size,d,r.len); u.face.scale.setScalar(Math.max(.001, ease(u.face.scale.x, curled>.6?0:1, dt, 8)));
     if (d>=r.len-.01) { gone(g); return false; } return true; }; }},

 balloon:{when:e=>e.day && !e.rain, make(){
   const g = new T.Group(); SC3.add(g); const c = oneOf([["#e5484d","#ffd23e"],["#3b8ce8","#ffffff"],["#8b5cf6","#2fc98a"]]);
   for (let i=0;i<10;i++) add(g, new T.SphereGeometry(1.05,6,14,i/10*2*Math.PI,2*Math.PI/10), lm(c[i%2]), 0,0,0, false).scale.y = 1.15;
   soft(g, .5,.4,.5, lm("#8a6438"), 0,-2.05,0, .06); for (const x of [-.22,.22]) stick(g,"#3a3f4c",[x,-1.65,0],[x*2.6,-.8,0],.02); g.scale.setScalar(.9);
   const y = between(8.5,10), way = Math.random()<.5?1:-1;
   return (t) => { const fwd = new T.Vector3(); CAM.getWorldDirection(fwd); fwd.y = 0; fwd.normalize(); const x = way*(-13 + t*1.1);
     g.position.set(0, y+Math.sin(t*.7)*.3, 0).addScaledVector(fwd,8).addScaledVector(new T.Vector3(-fwd.z,0,fwd.x), x);
     if (t*1.1>26) { gone(g); return false; } return true; }; }},

 topiary:{when:()=>true, make(){
   const d = FIXED.dino, home = d.rotation.y, size = d.scale.x, leaves = [];
   return (t,dt) => {                                                 // it only moves when you're not quite looking
     if (t<1.2) d.rotation.z = Math.sin(t*22)*.04*t;
     else if (t<3.2) { const k = (t-1.2)/2; d.position.y = Math.abs(Math.sin(k*Math.PI*2))*.9; d.rotation.y = home + Math.sin(k*Math.PI)*1.5; d.rotation.z = 0;
       if (leaves.length<14 && Math.random()<.5) { const l = ball(LIFE,"#5f9455", d.position.x+between(-.6,.6), between(1,2.6), d.position.z+between(-.6,.6), .09,.02,.06); leaves.push(l); } }
     else if (t<4) { d.position.y = 0; d.rotation.y = home; const k = (t-3.2)/.8; d.scale.set(size*(1+.12*Math.sin(k*Math.PI)), size*(1-.14*Math.sin(k*Math.PI)), size); }
     else { d.scale.setScalar(size); d.rotation.y = home; }
     leaves.forEach(l => { if (l.position.y>.04) { l.position.y -= dt*1.1; l.rotation.y += dt*5; l.position.x += Math.sin(t*4+l.position.z)*dt*.4; } });
     if (t>7) { leaves.forEach(gone); return false; } return true; }; }},
};
const conditions = () => ({day: sunAt(world.t).el > -2, dark: sunAt(world.t).el <= -2, rain: world.weather==="Rain", hour: world.t, month: new Date().getMonth()});
function start(name){ if (act) endAct(); const step = ACTS[name].make(); act = {name, step, t:0}; recent = [name, ...recent].slice(0,10); }
function endAct(){ let t = act.t, guard = 0; while (act.step(t += .5, .5) && guard++<400); act = null; }         // run it to the end, so it tidies itself away
/* asked for: every act in turn, newest first, whatever the time or weather (the topiary ones wait until it is at home) */
function surprise(){ const list = [...Object.keys(MORE_ACTS), ...Object.keys(ACTS).filter(k => !MORE_ACTS[k])].filter(k => !(ACTS[k].dino || k==="birds") || dinoHome());
 const name = list[asked++ % list.length]; start(name); return name; }
function life(dt){
 if (!LIFE) return;
 dinoStep(dt);
 if (!dt) return;
 if (act) { act.t += dt; if (!act.step(act.t, dt)) { act = null; nextAct = frameT + between(15,45); } return; }
 if (!env.visitors || frameT < nextAct) return;
 const e = conditions(), list = Object.keys(ACTS).filter(k => ACTS[k].when(e)), fresh = list.filter(k => !recent.includes(k));
 start(oneOf(fresh.length ? fresh : list));
}

mount();
return { el: ROOT, update, surprise, render: () => R3.render(SC3, CAM), frame(dt) { frameT += dt; frame(dt); drawLabels(dt); } };
}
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
})();
