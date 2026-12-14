"""Layer 4: rules and limits. Which modes are allowed or forced, and the floors and caps that go with them.

One core answers for "now" (`limits_now`, from the live readings) and for every future segment (`limits_for`, from the
forecast), so the plan (layer 3) and the live decision (layer 5) can never disagree about the rules
(docs/plans/engine-v2.md, section 7). In order, the first that applies wins:

  grid event in progress   forced EVENT, down to the battery's hard floor plus a margin (not the owner's reserve)
  manual override          forced to its mode (Self-use and Export keep the reserve; Charge stops at the ceiling)
  free power               forced FREE (charge to 100%); with `free_arbitrage` Charge or Export, up to 100%
  car charging, cheap      forced Charge up to the highest grid charge, then Hold. Cheap: the live price is at or
                           below `charge_max_import_p` (with that off: the overnight window or a smart slot)
  car charging             only Hold and Charge: the battery never feeds the car
  `hold_only_car_reserve`  Hold is allowed only for the car and the reserve (below)
  level at the reserve     no discharge mode (every one of them, except a grid event)
  otherwise                Self-use, Hold, Charge, and Export when arbitrage is on; with `prefer_self_use` Hold only at
                         cheap-rate times (the overnight window, a smart slot)

Active, Passive and Pause are not rules here: v2 always decides, and `Situation.active` says whether it is sent.
"""

from __future__ import annotations

import functools
from dataclasses import replace
from datetime import datetime, timedelta

from ..forecast import SLOT, slot_start
from ..override import describe
from .settings import V2Settings
from .types import (
    CHARGE,
    CHOICE_MODES,
    EVENT,
    EXPORT,
    FREE,
    HOLD,
    SELF_USE,
    BatteryFacts,
    Limits,
    Observation,
    Segment,
    Situation,
)

LEVEL_BAND_PCT = 1.0          # points: the reserve, once reached, holds until the level is this far above it
PRICE_LAG = timedelta(seconds=90)   # after a half-hour starts, the live price may still be the last one
PRICE_EPS_P = 0.05            # p/kWh: prices this close are the same

# v1's override modes (decide.py action words) -> v2 modes
OVERRIDE_MODE = {"self_use": SELF_USE, "hold": HOLD, "grid_charge": CHARGE, "export": EXPORT}


def event_floor(facts: BatteryFacts, settings: V2Settings) -> float:
    """Where a grid event stops: the hard floor plus the margin, so the battery's own cut-off never ends it."""
    return min(100.0, facts.hard_floor_soc + settings.hard_floor_margin_pct)


def _published_p(rates, t: datetime) -> float | None:
    w = next((w for w in rates or [] if w.value is not None and w.start <= t < w.end), None)
    return None if w is None else w.value * 100


def live_price_p(readings, now: datetime) -> float | None:
    """The live import price (p/kWh) where it can be trusted for the half-hour in progress, else None. The tariff's
    live price changes before its published rates do (a new smart slot), so it is the better guide. Just after a
    half-hour starts it may still show the last one's: a price that is the previous half-hour's published one, and not
    this one's, is not trusted for PRICE_LAG."""
    if readings.import_rate is None:
        return None
    live = readings.import_rate * 100
    start = slot_start(now)
    if now - start < PRICE_LAG:
        before = _published_p(readings.rates, start - SLOT / 2)
        current = _published_p(readings.rates, now)
        if before is not None and current is not None and abs(live - before) < PRICE_EPS_P \
                and abs(current - before) >= PRICE_EPS_P:
            return None
    return live


def planned_price_p(seg: Segment) -> float:
    """The price the plan takes as the segment's own: a certain smart slot's price, else the price without one."""
    if seg.slot_prob is not None and seg.slot_prob >= 1 and seg.slot_import_p is not None:
        return seg.slot_import_p
    return seg.import_p


def price_unplanned(seg: Segment, live_p: float) -> bool:
    """Is the live price one the plan doesn't have for this segment, with a smart slot or without?"""
    known = [planned_price_p(seg)]                          # a certain slot has the one price; a possible one, two
    if seg.slot_prob is not None and seg.slot_prob < 1 and seg.slot_import_p is not None:
        known.append(seg.slot_import_p)
    return all(abs(live_p - p) >= PRICE_EPS_P for p in known)


def normal_floor(facts: BatteryFacts, settings: V2Settings) -> float:
    return max(settings.reserve_soc, facts.hard_floor_soc)


def caps(facts: BatteryFacts, charge_factor: float = 1.0, house_kw: float | None = None,
         solar_kw: float | None = None, car_kw: float = 0.0) -> tuple[float | None, float | None]:
    """(charge cap, discharge cap) in kW, each only when below the battery's own limit (else None).
    Charge: the fuse (house and car first, with the sun taken off the house) and the battery's own limit. The cold
    caution caps the command only as the fallback when there is no usable battery limit: the battery (BMS) already
    slows itself when it is cold, so with its limit known the inverter is asked for what the battery allows. The
    cold factor still shapes the plan (slot charge rates), not the command."""
    if facts.bms_charge_kw is not None:
        charge = [facts.max_charge_kw, max(0.0, facts.bms_charge_kw)]
    else:
        charge = [facts.max_charge_kw * min(1.0, max(0.0, min(facts.charge_factor, charge_factor)))]
    if house_kw is not None:
        charge.append(max(0.0, facts.fuse_kw - max(0.0, house_kw - (solar_kw or 0.0)) - car_kw))
    c = min(charge)
    d = max(0.0, facts.bms_discharge_kw) if facts.bms_discharge_kw is not None else None
    return (c if c < facts.max_charge_kw - 1e-9 else None,
            d if d is not None and d < facts.max_discharge_kw - 1e-9 else None)


def _core(settings: V2Settings, facts: BatteryFacts, *, event: bool, manual: str | None, free: bool, car: bool,
          level: float | None, charge_factor: float, house_kw: float | None, solar_kw: float | None, car_kw: float,
          reserve_latched: bool = False, override_text: str = "", cheap: bool = True,
          price_p: float | None = None, event_charge_to: float | None = None,
          now_p: float | None = None, cheap_time: bool = False) -> Limits:
    s = settings
    floor = normal_floor(facts, s)
    ceiling = float(s.charge_ceiling_soc)
    charge_cap, discharge_cap = caps(facts, charge_factor, house_kw, solar_kw, car_kw)
    common = {"charge_cap_kw": charge_cap, "discharge_cap_kw": discharge_cap}

    if event and s.events:
        f = event_floor(facts, s)
        return Limits(allowed=frozenset(), forced=EVENT, floor_soc=f, ceiling_soc=100.0, rule="event",
                      reason=f"Grid event: the battery sells down to {f:.0f}% (the battery's hard floor of "
                             f"{facts.hard_floor_soc:.0f}% plus a {s.hard_floor_margin_pct:g} point margin), "
                             f"not to your {s.reserve_soc:.0f}% reserve", **common)
    if manual is not None:
        text = override_text or f"Manual override: {manual.replace('_', '-')}"
        return Limits(allowed=frozenset({manual}) & frozenset(CHOICE_MODES), forced=manual, floor_soc=floor,
                      ceiling_soc=ceiling, rule="override", reason=text, **common)
    if free and s.free_power and not s.free_arbitrage:
        return Limits(allowed=frozenset(), forced=FREE, floor_soc=floor, ceiling_soc=100.0, rule="free",
                      reason="Free-power session: the battery charges to 100%", **common)
    if car and not (free and s.free_power):
        # the car is drawing at a cheap rate: charge the battery too, as far as the highest grid charge allows
        cheap_now = now_p <= s.charge_max_import_p + 1e-9 if s.charge_max_import_p > 0 and now_p is not None \
            else s.charge_max_import_p <= 0 and cheap_time
        if cheap_now:
            at = f" at {now_p:.2f}p" if now_p is not None else ""
            return Limits(allowed=frozenset({CHARGE}), forced=CHARGE, floor_soc=floor, ceiling_soc=ceiling,
                          rule="car_charge", reason=f"The car is charging at a cheap rate{at}: the battery charges too",
                          **common)
    if event_charge_to is not None:                 # a dear charge for an announced event, up to the level it needs
        ceiling = max(floor, min(ceiling, event_charge_to))
    allowed = {SELF_USE, HOLD, CHARGE}
    if s.arbitrage:
        allowed.add(EXPORT)
    rule, reason = "normal", ""
    if free and s.free_power:                       # free power: charge it, or sell what is stored (arbitrage)
        allowed -= {SELF_USE, HOLD}
        ceiling, rule = 100.0, "free"
        reason = "Free-power session: the battery charges, or sells what it holds if that pays more"
    if s.hold_only_car_reserve:
        allowed.discard(HOLD)                       # back for the car and the reserve below
    if rule == "normal" and s.charge_max_import_p > 0 and price_p is not None and price_p > s.charge_max_import_p \
            and event_charge_to is None:
        allowed.discard(CHARGE)                     # no grid charge at a dear rate (a free session is its own rule)
    if car:
        allowed = (allowed & {CHARGE}) | {HOLD}
        rule, reason = "car", "The car is charging: the battery holds so it never feeds the car"
    if s.prefer_self_use and not cheap and rule == "normal":
        allowed.discard(HOLD)                       # by day the battery runs the house and stores spare sun
    held_below = floor + (LEVEL_BAND_PCT if reserve_latched else 0.0)
    if level is not None and level <= held_below:
        allowed -= {SELF_USE, EXPORT}
        allowed.add(HOLD)
        if rule != "car":
            rule = "reserve"
        reason = (f"The battery is at its {floor:.0f}% " + ("reserve" if floor > facts.hard_floor_soc
                                                            else "hard floor") + ": nothing may discharge it")
    return Limits(allowed=frozenset(allowed), forced=None, floor_soc=floor, ceiling_soc=ceiling, rule=rule,
                  reason=reason, **common)


def _cheap(seg: Segment | None) -> bool:
    """A cheap-rate time: the overnight window or a smart slot (which may or may not come). With no segment, treated
    as cheap, so a missing forecast never takes Hold away."""
    return seg is None or seg.overnight or seg.slot_prob is not None


def _cheapest_p(seg: Segment | None) -> float | None:
    """The lowest import price the segment could bring (a smart slot's price counts when a slot may happen), p/kWh;
    None with no segment, so a missing forecast never blocks a charge."""
    if seg is None:
        return None
    return min(seg.import_p, seg.slot_import_p) if seg.slot_prob and seg.slot_import_p is not None else seg.import_p


def limits_now(situation: Situation, obs: Observation, seg: Segment | None, facts: BatteryFacts,
               settings: V2Settings, readings, *, reserve_latched: bool = False, selling: bool = False) -> Limits:
    """The rules now, from the live readings. `reserve_latched` (the executor's memory of being held at the reserve)
    makes the level rise the level band above it before discharging may start again. `selling`: the cheap-time swing is
    on its way down, so a car taking spare power doesn't end the sale."""
    r = readings
    manual = None
    text = ""
    if situation.override is not None:
        manual = OVERRIDE_MODE.get(getattr(situation.override, "mode", None))
        if manual is not None:
            text = f"Manual override: {describe(situation.override)}"
    level = obs.level_filtered if obs.level_filtered is not None else obs.level_reported
    car_kw = (r.ev_power or 0.0) / 1000.0 if (obs.car_charging and r.ev_power) else (
        facts.ev_charger_kw if obs.car_charging else 0.0)
    price = live_price_p(r, obs.now)  # the car rule goes by what is being paid now
    if price is None:
        price = _cheapest_p(seg)
    car_on = obs.car_charging and situation.house_load_includes_ev
    live = functools.partial(
        _core, settings, facts, now_p=price, event=r.axle_state() == "active", manual=manual,
        free=r.free_state() == "active", level=level, charge_factor=seg.charge_factor if seg is not None else 1.0,
        house_kw=(r.house_power or 0.0) / 1000.0 if r.house_power is not None else None,
        solar_kw=(r.solar_power or 0.0) / 1000.0, car_kw=car_kw, reserve_latched=reserve_latched,
        override_text=text, cheap=_cheap(seg), price_p=_cheapest_p(seg), cheap_time=seg is not None and _cheap(seg),
        event_charge_to=seg.event_charge_to if seg is not None else None)
    lim = live(car=car_on)
    if lim.rule == "car_charge" and selling and settings.swing and settings.swing_sells_to_car \
            and not r.ev_boosting():
        # ending the sale here would stop the spare power, so the car would stop, so the sale would start again
        lim = live(car=False)
        if lim.rule == "normal":
            lim = replace(lim, rule="car_sale")
    return lim


def limits_for(seg: Segment, facts: BatteryFacts, settings: V2Settings, *,
               house_load_includes_ev: bool = True) -> Limits:
    """The same rules for a future segment, from the forecast (no live level: the reserve is a floor in the physics)."""
    hours = seg.hours or 1e-9
    return _core(settings, facts, now_p=planned_price_p(seg), event=seg.event, manual=seg.manual, free=seg.free,
                 car=seg.car_kw > 0 and house_load_includes_ev, level=None, charge_factor=seg.charge_factor,
                 house_kw=seg.load_kwh.mid / hours, solar_kw=seg.solar_kwh.mid / hours, car_kw=seg.car_kw,
                 cheap=_cheap(seg), price_p=_cheapest_p(seg), event_charge_to=seg.event_charge_to,
                 cheap_time=_cheap(seg))
