"""The explainable 24-48 h planner.

1. Every half-hour slot starts with a default action:
   Axle event -> force-discharge; free power -> grid-charge; cheap price -> hold
   (let the grid cover the house, save the battery); car smart slot -> hold;
   otherwise self-use.
2. Simulate the battery forward. Find the first *avoidable problem*: an import
   at a price worth avoiding (the battery ran out), or an Axle event the battery
   can't fully cover.
3. Fix it by grid-charging in the cheapest earlier slot where that pays
   (price / round-trip efficiency < value of what it avoids). Repeat.

Every slot keeps a plain-English reason, so the plan can always say why.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field, replace
from datetime import datetime

from .decide import EXPORT, FORCE_DISCHARGE, GRID_CHARGE, HOLD, SELF_USE
from .forecast import Slot
from .names import N
from .tariff import cheap_threshold

DT_H = 0.5
MAX_ITERATIONS = 200
MIN_GAIN = 0.005        # GBP/kWh a charge slot must save to be worth it


@dataclass(frozen=True)
class Params:
    capacity_kwh: float = 18.0
    max_charge_kw: float = 4.8
    max_discharge_kw: float = 4.8
    efficiency: float = 0.95          # one-way (charge or discharge)
    min_reserve_soc: float = 12.0
    target_soc: float = 100.0         # normal grid-charge target
    cheap_cap_p: float = 10.0         # normal charging only at or below this price
    axle_kw: float = 4.0
    axle_value: float = 1.00          # GBP/kWh Axle pays for export during an event
    grid_event_plus_export: bool = True     # the supplier's export rate is paid on top (EDF: £1 + 15p)
    axle_enabled: bool = True
    free_enabled: bool = True
    hold_for_car: bool = True         # car in house load: don't let the battery feed it
    fuse_kw: float = 60 * 0.230 * 0.9  # import limit: 90% of the main fuse at 230 V
    ev_charger_kw: float = 7.4        # car draw assumed during planned smart slots
    fill_when_cheap: bool = True      # top up to the target in every cheap slot (a buffer against forecast error)
    arbitrage: bool = False           # sell stored energy before a cheap refill when it pays
    export_limit_kw: float = 6.0      # DNO export limit
    wear_p: float = 2.0               # battery wear per kWh cycled (p)
    min_margin_p: float = 1.0         # arbitrage must clear this per kWh after losses and wear (p)
    arbitrage_min_soc: float = 75.0   # arbitrage band, a guide not a limit: selling below this costs the penalty
    arbitrage_max_soc: float = 90.0   # ...and routine cheap top-ups stop here with arbitrage on (%)
    arbitrage_band_penalty_p: float = 2.0   # extra p/kWh counted when arbitrage goes outside the band
    arbitrage_keep_soc: float = 10.0  # hard: reach the refill with at least the reserve plus this (%)
    deep_overnight: bool = True       # inside the fixed overnight window, arbitrage may sell below the band's bottom
    switch_cost_p: float = 5.0        # optimiser: cost of changing the inverter's timed windows (EEPROM wear), p
    plan_tier: int = 4                # optimiser: how much it may do. 4 all; 3 sells only inside the overnight window;
                                      # 2 also charges only inside it; 1 no selling; 0 self-use (the low-write profiles)
    overnight_switch_cost_p: float = 3.0  # with deep_overnight: at least this per full switch inside the window, p
    ram_control: bool = False         # RAM remote control: a switch writes no EEPROM, so switch_cost_p alone
                                      # prices it (overnight_switch_cost_p is for timed windows)
    taper: tuple = ()                 # learned: ((soc_from, fraction of the charge rate), ...) near full
    dtaper: tuple = ()                # learned: ((below soc, fraction of the discharge rate), ...) near empty

    @property
    def buffer_target(self) -> float:
        """Where a routine cheap top-up stops: the grid-charge target, or the arbitrage ceiling when arbitrage is on
        (keeping the battery out of the full zone while it cycles). A forecast shortfall can still charge higher."""
        return min(self.target_soc, self.arbitrage_max_soc) if self.arbitrage else self.target_soc


@dataclass
class PlanSlot:
    slot: Slot
    action: str
    reason: str
    target_soc: float | None = None
    soc_start: float = 0.0            # %
    soc_end: float = 0.0
    grid_import: float = 0.0          # kWh
    grid_export: float = 0.0
    grid_to_battery: float = 0.0      # kWh drawn from the grid into the battery (grid-charge only)
    battery_export: float = 0.0       # kWh of grid_export that came from the battery (the rest is solar)
    cost: float = 0.0                 # GBP (negative = income)
    hours: float = DT_H               # how long this slot is simulated for: less than a half-hour only for the current
                                      # one, part-way through it (its flows and cost are then that part's)


@dataclass
class Plan:
    slots: list[PlanSlot]
    made_at: datetime
    cost: float = 0.0
    baseline_cost: float = 0.0        # same period, battery in plain self-use
    windows: list[dict] = field(default_factory=list)
    cheap_p: float | None = None      # the cheap-import threshold used (p/kWh)
    extra_kwh: float = 0.0            # energy left in the battery at the end, compared with plain self-use
    extra_value: float = 0.0          # that energy valued at the cheapest import price in the period (GBP)
    strategy: str = "rules"           # "rules" (the explainable heuristic) or "optimiser" (it chose the actions)
    alternative: dict | None = None   # the other method's plan on the same terms, for comparison

    @property
    def saving(self) -> float:
        """Cash saving plus the value of any extra charge left at the end (so topping up isn't counted as a loss)."""
        return self.baseline_cost - self.cost + self.extra_value


def _slot_p(s: Slot) -> str:
    """A smart slot's own tariff price, with how likely it is when uncertain (the plan counts the expected price)."""
    if s.slot_price is not None and s.certainty is not None and s.certainty < 0.995:
        return f"{_p(s.slot_price)}, {s.certainty * 100:.0f}% likely"
    return _p(s.slot_price if s.slot_price is not None else s.price)


def _car_slot_p(s: Slot, p: Params) -> str:
    """The price in a car smart-slot sentence where the battery only holds. A slot EDF has planned but not yet priced
    still shows the tariff's ordinary rate (30.28p at 21:17 on 29 Sep 2026, 30 s before it showed 6.99p): say so,
    rather than name a peak price as the slot's price."""
    price = _tariff_price(s)
    if price is not None and price * 100 > p.cheap_cap_p:
        return f"tariff still {_p(price)}"
    return _slot_p(s)


def _p(gbp: float | None) -> str:
    return "?" if gbp is None else (f"{gbp * 100:.2f}".rstrip("0").rstrip(".") + "p")


def _hhmm(t: datetime, tz) -> str:
    return (t.astimezone(tz) if tz else t).strftime("%H:%M")


def _day(t: datetime, now: datetime | None, tz) -> str:
    """'' for today, 'tomorrow', else a short weekday; all in local time."""
    if now is None:
        return ""
    d = (t.astimezone(tz) if tz else t).date()
    today = (now.astimezone(tz) if tz else now).date()
    delta = (d - today).days
    if delta == 0:
        return ""
    if delta == 1:
        return "tomorrow"
    return (t.astimezone(tz) if tz else t).strftime("%a")


def _when(t: datetime, now: datetime | None, tz) -> str:
    day = _day(t, now, tz)
    return f"{_hhmm(t, tz)} {day}".strip()


# --- battery physics for one slot ----------------------------------------------------

def car_slot(s: Slot, p: Params) -> bool:
    """A smart slot the car is expected to charge in, with the car inside the house load: the battery mustn't feed
    it. A smart slot the car has finished with is just cheap time (charging, holding and selling all allowed)."""
    return p.hold_for_car and s.smart_slot and s.car_expected


def car_kw(s: Slot, p: Params) -> float:
    if s.car_kw is not None:
        return max(0.0, s.car_kw)
    return p.ev_charger_kw if s.smart_slot and s.car_expected else 0.0


def charge_limit_kw(s: Slot, p: Params, soc: float | None = None) -> float:
    """The battery's own charge rate for this slot: the inverter limit, slowed near full (learned taper) and when
    the battery is cold (cold-battery caution)."""
    kw = p.max_charge_kw * s.charge_factor
    if soc is not None:
        for soc_from, frac in p.taper:
            if soc >= soc_from:
                kw = min(kw, p.max_charge_kw * frac)
    return kw


def discharge_limit_kw(p: Params, soc: float | None = None, dt_h: float = DT_H) -> float:
    """The battery's own discharge rate for a slot starting at `soc`: the rate, slowed as the battery runs low
    (learned discharge taper, judged at the slot's midpoint at full rate)."""
    kw = p.max_discharge_kw
    if soc is None or not p.dtaper:
        return kw
    mid = soc - 50.0 * kw * dt_h / max(p.capacity_kwh, 0.1)
    for below, frac in p.dtaper:
        if mid < below:
            kw = min(kw, p.max_discharge_kw * frac)
    return kw


def grid_charge_kw(s: Slot, p: Params, dt_h: float = DT_H, soc: float | None = None) -> float:
    """Battery grid-charge power allowed in this slot: the battery's charge rate, reduced to keep total import under
    the fuse.

    House (net of solar) and car come first; the battery gets what is left.
    """
    house_kw = max(0.0, (s.load_kwh - s.solar_kwh) / dt_h) if dt_h else 0.0
    headroom = p.fuse_kw - house_kw - car_kw(s, p)
    return max(0.0, min(charge_limit_kw(s, p, soc), headroom))


def step(ps: PlanSlot, soc: float, p: Params, dt_h: float | None = None) -> float:
    """Apply ps.action for `dt_h` hours starting at `soc` (%). Fills in flows and cost; returns end SoC.

    Without `dt_h` the slot's own duration applies (`ps.hours`, a half-hour unless it is the current, part-run one):
    then the slot's house load and solar, which are for a whole half-hour, are cut to that part. With `dt_h` given,
    the slot's energies are taken as already for that duration."""
    s = ps.slot
    if dt_h is None:
        dt_h = ps.hours
        if dt_h != DT_H:
            frac = dt_h / DT_H
            s = replace(s, load_kwh=s.load_kwh * frac, solar_kwh=s.solar_kwh * frac)
    cap = p.capacity_kwh
    stored = soc / 100 * cap
    floor = p.min_reserve_soc / 100 * cap
    net = s.load_kwh - s.solar_kwh                     # + house needs energy
    imp = exp = 0.0
    axle_export = 0.0
    ps.grid_to_battery = 0.0
    battery_export = 0.0

    def charge_from_surplus(surplus: float, limit_soc: float = 100.0) -> float:
        nonlocal stored
        room = max(0.0, limit_soc / 100 * cap - stored)
        into = min(surplus, charge_limit_kw(s, p, soc) * dt_h, room / p.efficiency)
        stored += into * p.efficiency
        return surplus - into

    if ps.action == GRID_CHARGE:
        target = ps.target_soc if ps.target_soc is not None else p.target_soc
        room = max(0.0, target / 100 * cap - stored)
        into = min(grid_charge_kw(s, p, dt_h, soc) * dt_h, room / p.efficiency)
        stored += into * p.efficiency
        ps.grid_to_battery = into
        flow = net + into
        imp, exp = max(0.0, flow), max(0.0, -flow)
    elif ps.action == EXPORT:
        room_kw = min(discharge_limit_kw(p, soc, dt_h), p.export_limit_kw + max(0.0, net) / dt_h)
        out = min(room_kw * dt_h, max(0.0, stored - floor) * p.efficiency)
        stored -= out / p.efficiency
        flow = net - out                                # the battery covers the house first, the rest is sold
        imp, exp = max(0.0, flow), max(0.0, -flow)
        battery_export = min(exp, out)
    elif ps.action == FORCE_DISCHARGE:
        out = min(min(p.axle_kw, discharge_limit_kw(p, soc, dt_h)) * dt_h, max(0.0, stored - floor) * p.efficiency)
        stored -= out / p.efficiency
        flow = net - out                                # + import, - export
        imp = max(0.0, flow)
        exp_total = max(0.0, -flow)
        axle_export = min(exp_total, out)
        exp = exp_total - axle_export
        battery_export = axle_export
    else:                                               # SELF_USE or HOLD
        if net > 0:
            if ps.action == SELF_USE:
                out = min(net, discharge_limit_kw(p, soc, dt_h) * dt_h, max(0.0, stored - floor) * p.efficiency)
                stored -= out / p.efficiency
                imp = net - out
            else:
                imp = net
        elif ps.action == SELF_USE:
            exp = charge_from_surplus(-net)
        else:
            exp = -net                                  # hold: the inverter is held at 0 W, so surplus solar is sold

    price = s.price if s.price is not None else 0.0
    export_price = s.export if s.export is not None else 0.0
    ps.grid_import, ps.grid_export = imp, exp + axle_export
    ps.battery_export = battery_export
    ps.cost = imp * price - exp * export_price - axle_export * axle_rate(p, export_price)
    ps.soc_start = soc
    ps.soc_end = stored / cap * 100
    return ps.soc_end


def simulate(slots: list[PlanSlot], soc: float, p: Params) -> float:
    for ps in slots:
        soc = step(ps, soc, p)
    return sum(ps.cost for ps in slots)


# --- the planner -----------------------------------------------------------------

MANUAL_REASON = {SELF_USE: "the battery covers the house", HOLD: "the grid runs the house",
                 GRID_CHARGE: "charge from the grid", EXPORT: "sell from the battery"}


def manual_slot(s: Slot, p: Params) -> PlanSlot:
    """A half-hour the owner's override fixes (docs/plans/mode-override.md). A charge heads for the charge target."""
    return PlanSlot(s, s.manual, f"manual override: {MANUAL_REASON[s.manual]}",
                    target_soc=p.target_soc if s.manual == GRID_CHARGE else None)


def _default(s: Slot, p: Params, tz) -> PlanSlot:
    if p.axle_enabled and s.axle:
        return PlanSlot(s, FORCE_DISCHARGE, f"{N('event')} event: export for {axle_words(p, s.export)}")
    if s.manual:
        return manual_slot(s, p)
    if p.free_enabled and s.free:
        return PlanSlot(s, GRID_CHARGE, "free-electricity session: fill the battery", target_soc=100.0)
    cheap = s.price is not None and s.price * 100 <= p.cheap_cap_p
    if cheap and p.fill_when_cheap:
        why = (f"cheap import ({_p(_tariff_price(s))}): top up to {p.buffer_target:.0f}% as a buffer in case the "
               "forecast is wrong")
        return PlanSlot(s, GRID_CHARGE, why, target_soc=p.buffer_target)
    if car_slot(s, p):
        return PlanSlot(s, HOLD, f"car smart-charge slot ({_car_slot_p(s, p)}): the battery mustn't feed the car")
    if cheap:
        why = f"cheap import ({_p(_tariff_price(s))}): the grid covers the house, the battery is saved for later"
        return PlanSlot(s, HOLD, why)
    return PlanSlot(s, SELF_USE, "the battery covers the house")


def axle_rate(p: Params, export: float | None) -> float:
    """GBP per kWh exported during an Axle event: Axle's payment, plus the export rate when the supplier pays it too."""
    return p.axle_value + ((export or 0.0) if p.grid_event_plus_export else 0.0)


def axle_words(p: Params, export: float | None) -> str:
    """'£1.15/kWh (£1 Axle + 15p export)' or '£1/kWh'."""
    total = axle_rate(p, export)
    pounds = f"£{total:.2f}".replace(".00", "")
    if p.grid_event_plus_export and export:
        return f"{pounds}/kWh (£{p.axle_value:g} {N('event')} + {export * 100:g}p export)"
    return f"{pounds}/kWh"


def _first_problem(plan: list[PlanSlot], p: Params, start: int, eff2: float):
    """(index, value GBP/kWh, kind) of the first avoidable shortfall at or after `start`."""
    for i in range(start, len(plan)):
        ps = plan[i]
        at_floor = ps.soc_end <= p.min_reserve_soc + 0.05
        if ps.action == FORCE_DISCHARGE and at_floor:
            wanted = p.axle_kw * ps.hours
            delivered = (ps.soc_start - ps.soc_end) / 100 * p.capacity_kwh * p.efficiency
            if delivered < wanted - 0.01:
                return i, axle_rate(p, ps.slot.export), "axle"
        if ps.action == SELF_USE and ps.grid_import > 0.01 and at_floor and ps.slot.price is not None:
            return i, ps.slot.price, "import"
    return None


def _add_arbitrage(plan: list[PlanSlot], soc: float, p: Params, now: datetime, tz=None) -> None:
    """Sell stored energy just before a cheap refill, when it pays and the house doesn't go short.

    For each cheap period in the plan, walk back from its start through the self-use half-hours before it and
    turn them into exports (latest first), as long as:
      - selling beats buying it back: export price - refill price / round trip - wear >= the minimum margin;
      - the battery still reaches the refill with the reserve plus a margin (so the house isn't pushed onto the
        peak rate by a forecast that's a little out);
      - no half-hour before the refill ends up importing more than it did.
    """
    rte = p.efficiency ** 2
    def cheap(k: int) -> bool:
        return plan[k].slot.price is not None and plan[k].slot.price * 100 <= p.cheap_cap_p
    starts = [i for i in range(1, len(plan)) if cheap(i) and not cheap(i - 1)]
    for i in starts:
        buy = plan[i].slot.price
        refill = _hhmm(plan[i].slot.start, tz)
        keep = p.min_reserve_soc + p.arbitrage_keep_soc          # hard: the house must still be covered
        for j in range(i - 1, -1, -1):
            c = plan[j]
            if c.action != SELF_USE or c.slot.manual or c.slot.axle or c.slot.free or car_slot(c.slot, p) \
                    or c.slot.export is None:
                break
            margin_p = (c.slot.export - buy / rte) * 100 - p.wear_p
            if margin_p < p.min_margin_p:
                break
            before_imports = [ps.grid_import for ps in plan[j:i]]
            why = (f"sell at {_p(c.slot.export)}, buy back at {_p(buy)} from {refill} "
                   f"(about {margin_p:.1f}p/kWh after losses and wear)")
            plan[j] = replace(c, action=EXPORT, reason=why)
            simulate(plan, soc, p)
            worse = any(ps.grid_import > b + 0.01 for ps, b in zip(plan[j:i], before_imports, strict=True)
                        if ps.action != EXPORT)
            # below the band is allowed when it still pays with the band penalty on top (a guide, not a limit)
            below_band = min(ps.soc_end for ps in plan[j:i]) < p.arbitrage_min_soc - 0.05
            if below_band and margin_p - p.arbitrage_band_penalty_p < p.min_margin_p:
                worse = True
            if plan[i - 1].soc_end < keep or worse:
                plan[j] = c                                  # undo, and stop for this refill
                simulate(plan, soc, p)
                break


def make_plan(slots: list[Slot], soc: float, p: Params, now: datetime, tz=None, auto_cheap: bool = False,
              wear_p: float = 2.0, strategy: str = "rules", prev_action: str | None = None,
              stick: float = 0.0, first_h: float | None = None) -> Plan:
    """The plan. strategy "optimiser": the optimiser chooses each half-hour's action (lowest cost, arbitrage band
    and safety rules included) and the rule-based plan supplies the explanations where they agree.

    `first_h`: hours of the first slot still to run (a plan made part-way through it), or None for a whole
    half-hour. The first slot is then planned for that part only: its energy, cost and end charge (so a charge's
    target) are for the rest of the half-hour, and the sale of a slot already begun is judged on what is left."""
    if first_h is not None and first_h >= DT_H:
        first_h = None
    rules = _rules_plan(slots, soc, p, now, tz, auto_cheap, wear_p, first_h)
    if strategy != "optimiser" or not slots:
        return rules
    from .optimiser import optimise
    p_used = replace(p, cheap_cap_p=rules.cheap_p) if rules.cheap_p is not None else p
    opt = optimise(slots, soc, p_used, wear=p.wear_p / 100, prev_action=prev_action, stick=stick, first_h=first_h)
    if not opt:
        return rules
    plan = _overlay(rules, opt, soc, p_used, now, tz)
    end_value = opt["end_value_p"] / 100

    def net(pl):
        return pl.cost - pl.slots[-1].soc_end / 100 * p.capacity_kwh * end_value
    plan.alternative = {"method": "rules", "soc": [round(ps.soc_end, 1) for ps in rules.slots],
                        "costs_more_by": round(net(rules) - net(plan), 2),
                        "half_hours_differ": sum(1 for a, b in zip(rules.slots, plan.slots, strict=True)
                                                 if a.action != b.action)}
    return plan


def _overlay(rules: Plan, opt: dict, soc: float, p: Params, now: datetime, tz) -> Plan:
    """The optimiser's actions with plain-English reasons (the rule-based reason where both agree)."""
    src = rules.slots
    acts, socs = opt["actions"], opt["soc"]
    cheap = [ps.slot.price is not None and ps.slot.price * 100 <= p.cheap_cap_p for ps in src]
    out: list[PlanSlot] = []
    for i, ps in enumerate(src):
        a = acts[i]
        target = min(100.0, math.ceil(socs[i])) if a == GRID_CHARGE else None
        # the rule-based reason where both agree (it's richer), except for charging, whose level now differs
        reason = ps.reason if a == ps.action and a != GRID_CHARGE else _why(i, a, src, acts, cheap, p, now, tz)
        if ps.slot.manual and a == ps.action:                  # the owner's choice: its own words and target
            out.append(ps)
            continue
        out.append(replace(ps, action=a, reason=reason, target_soc=target))
    simulate(out, soc, p)
    if _solar_only_charges(out, cheap, p) | _solar_only_holds(out, cheap, p):
        simulate(out, soc, p)
    plan = Plan(slots=out, made_at=now, cheap_p=rules.cheap_p, cost=sum(x.cost for x in out),
                baseline_cost=rules.baseline_cost, strategy="optimiser")
    base_end = rules.slots[-1].soc_end - rules.extra_kwh / p.capacity_kwh * 100 if rules.slots else 0.0
    prices = [x.slot.price for x in out if x.slot.price is not None]
    plan.extra_kwh = (out[-1].soc_end - base_end) / 100 * p.capacity_kwh if out else 0.0
    plan.extra_value = plan.extra_kwh * min(prices) if prices else 0.0
    plan.windows = windows(out, tz, now)
    return plan


SOLAR_ONLY_KWH = 0.05      # grid energy into the battery below which a charge is "solar surplus only"


def _solar_only_charges(out: list[PlanSlot], cheap: list[bool], p: Params) -> bool:
    """Drop a grid-charge that needs no grid energy, when the slot is not cheap.

    With the forecast's solar surplus covering the whole charge (or nothing to charge at all), "grid-charge" and
    self-use / hold fill the battery the same in the plan, and the optimiser could pick either. But a forced charge is
    not the same in the house: it draws the full charge power whatever the sun does, so with less sun than forecast
    the shortfall was bought at the peak rate to sell later at the export rate (29 Sep 2026: 30.28p in,
    15p out). Self-use (surplus to charge) or hold (nothing to charge) only ever use the surplus that is really
    there. The sentence for it said "charge at 30.28p" although no grid energy was in the plan. Cheap slots,
    free-power slots and a car's cheap smart slot keep their forced charge. Returns whether it changed anything (the
    caller then re-simulates)."""
    from .optimiser import car_cheap_charge
    changed = False
    for i, ps in enumerate(out):
        s = ps.slot
        if ps.action != GRID_CHARGE or s.manual or cheap[i] or (p.free_enabled and s.free) or car_cheap_charge(s, p):
            continue
        house = _house_import(ps)
        if ps.grid_import > house + SOLAR_ONLY_KWH:
            continue                                   # the plan does buy this energy, at a price it weighed
        if ps.grid_to_battery > SOLAR_ONLY_KWH:
            out[i] = replace(ps, action=SELF_USE, target_soc=None,
                             reason="the battery covers the house; any solar surplus goes into it")
        else:
            out[i] = replace(ps, action=HOLD, target_soc=None, reason="keep the charge for later")
        changed = True
    return changed


def _solar_only_holds(out: list[PlanSlot], cheap: list[bool], p: Params) -> bool:
    """Turn a hold that imports nothing, at a dear rate, into self-use.

    Where the forecast's solar covers the house, hold and self-use look the same in the plan (the surplus charges the
    battery, nothing is imported), so the optimiser may pick hold. But a hold forbids the battery to cover the house:
    with less sun than forecast the shortfall is bought from the grid at the dear rate (4 Oct 2026: forecast 2 kW,
    actual 0.4 kW, battery at 84% held while the house bought at 28.84p). Self-use only draws on the battery when the
    sun falls short. A hold that does import (the plan weighed that cost to keep the charge for a dearer slot), a
    cheap slot and a car's slot keep it. Returns whether it changed anything."""
    from .optimiser import car_cheap_charge
    changed = False
    for i, ps in enumerate(out):
        s = ps.slot
        if ps.action != HOLD or s.manual or cheap[i] or car_slot(s, p) or car_cheap_charge(s, p):
            continue
        if ps.grid_import > SOLAR_ONLY_KWH:
            continue
        out[i] = replace(ps, action=SELF_USE, target_soc=None,
                         reason="the battery covers the house; any solar surplus goes into it")
        changed = True
    return changed


def _house_import(ps: PlanSlot) -> float:
    """What the slot would import for the house alone (no battery charge), in kWh."""
    s = ps.slot
    frac = ps.hours / DT_H if ps.hours != DT_H else 1.0
    return max(0.0, (s.load_kwh - s.solar_kwh) * frac)


def _why(i: int, a: str, src: list[PlanSlot], acts: list[str], cheap: list[bool], p: Params, now, tz) -> str:
    s = src[i].slot

    def bought(x: Slot) -> str:
        return "for nothing" if p.free_enabled and x.free else f"at {_p(_tariff_price(x))}"

    if a == GRID_CHARGE and p.free_enabled and s.free:
        return "fill the battery while it costs nothing"
    if a == GRID_CHARGE and car_slot(s, p) and p.fill_when_cheap and (_tariff_price(s) or 1) * 100 <= p.cheap_cap_p:
        top = 100 if s.overnight else p.buffer_target
        return f"car smart-charge slot ({_slot_p(s)}): charge the battery too, up to {top:.0f}%"
    if a == GRID_CHARGE:
        for j in range(i + 1, len(src)):
            if p.axle_enabled and src[j].slot.axle and acts[j] == FORCE_DISCHARGE:
                return (f"charge at {_p(_tariff_price(s))} for the {N('event')} event at "
                        f"{_when(src[j].slot.start, now, tz)}: {axle_words(p, src[j].slot.export)}")
            if acts[j] == EXPORT and src[j].slot.export is not None:
                return (f"charge at {_p(_tariff_price(s))} to sell at {_p(src[j].slot.export)} from "
                        f"{_when(src[j].slot.start, now, tz)}")
            if acts[j] == SELF_USE and src[j].slot.price is not None and s.price is not None \
                    and src[j].slot.price > s.price + 0.005:
                return (f"charge at {_p(_tariff_price(s))} to use instead of buying at "
                        f"{_p(_tariff_price(src[j].slot))} from {_when(src[j].slot.start, now, tz)}")
        return f"cheap import ({_p(_tariff_price(s))}): store it for later"
    if a == EXPORT:
        for j in range(i + 1, len(src)):
            if acts[j] == GRID_CHARGE and cheap[j]:
                return (f"sell at {_p(s.export)}, buy back {bought(src[j].slot)} from "
                        f"{_when(src[j].slot.start, now, tz)}")
        return f"sell at {_p(s.export)}: stored energy is worth more sold than used"
    if a == HOLD:
        if car_slot(s, p):
            return f"car smart-charge slot ({_car_slot_p(s, p)}): the battery mustn't feed the car"
        if cheap[i]:
            return f"cheap import ({_p(_tariff_price(s))}): the grid covers the house, the battery is saved for later"
        for j in range(i + 1, len(src)):
            if acts[j] in (SELF_USE, EXPORT) and src[j].slot.price is not None and s.price is not None \
                    and src[j].slot.price > s.price + 0.005:
                return f"keep the charge for {_when(src[j].slot.start, now, tz)} ({_p(_tariff_price(src[j].slot))})"
        return "keep the charge for later"
    if a == SELF_USE:
        return "the battery covers the house"
    return src[i].reason


def _rules_plan(slots: list[Slot], soc: float, p: Params, now: datetime, tz=None, auto_cheap: bool = False,
                wear_p: float = 2.0, first_h: float | None = None) -> Plan:
    if auto_cheap:
        p = replace(p, cheap_cap_p=cheap_threshold([s.price for s in slots], p.cheap_cap_p, p.efficiency ** 2, wear_p))
    plan = [_default(s, p, tz) for s in slots]
    eff2 = p.efficiency ** 2
    baseline = [PlanSlot(s, FORCE_DISCHARGE if (p.axle_enabled and s.axle) else SELF_USE, "") for s in slots]
    if first_h is not None and plan:
        plan[0].hours = baseline[0].hours = first_h
    baseline_cost = simulate(baseline, soc, p)

    simulate(plan, soc, p)
    scan_from, skipped = 0, set()
    for _ in range(MAX_ITERATIONS):
        prob = _first_problem(plan, p, scan_from, eff2)
        if prob is None:
            break
        i, value, kind = prob
        best = None
        for j in range(i):
            c = plan[j]
            if c.action not in (SELF_USE, HOLD) or c.slot.manual or c.slot.price is None or j in skipped:
                continue
            if c.soc_end >= 99.9:
                continue
            if kind == "import" and c.slot.price * 100 > p.cheap_cap_p:
                continue
            if c.slot.price / eff2 >= value - MIN_GAIN:
                continue
            if best is None or c.slot.price < plan[best].slot.price:
                best = j
        if best is None:
            scan_from = i + 1                           # can't fix this one economically
            continue
        c = plan[best]
        when = _when(plan[i].slot.start, now, tz)
        if kind == "axle":
            reason = (f"top up for the {N('event')} event at {when} (charging at {_p(c.slot.price)} to earn "
                      f"{axle_words(p, plan[i].slot.export)})")
            target = 100.0
        else:
            reason = f"cheapest time ({_p(c.slot.price)}) to avoid buying at {_p(value)} from {when}"
            target = p.target_soc
        plan[best] = replace(c, action=GRID_CHARGE, reason=reason, target_soc=target)
        simulate(plan, soc, p)

    if p.arbitrage:
        _add_arbitrage(plan, soc, p, now, tz)

    result = Plan(slots=plan, made_at=now, cheap_p=p.cheap_cap_p, cost=sum(ps.cost for ps in plan),
                  baseline_cost=baseline_cost)
    if plan and baseline:
        extra_kwh = (plan[-1].soc_end - baseline[-1].soc_end) / 100 * p.capacity_kwh
        prices = [s.price for s in slots if s.price is not None]
        result.extra_kwh = extra_kwh
        result.extra_value = extra_kwh * min(prices) if prices else 0.0
    result.windows = windows(plan, tz, now)
    return result


# --- presenting the plan -------------------------------------------------------------

def _tariff_price(s: Slot) -> float | None:
    """The price actually on the tariff (a smart slot's own price, not the certainty-weighted one the plan counts)."""
    return s.slot_price if s.slot_price is not None else s.price


def _manual(ps: PlanSlot) -> bool:
    """Is this half-hour the owner's override (not an event that took the slot over)?"""
    return bool(ps.slot.manual) and ps.action == ps.slot.manual


def windows(plan: list[PlanSlot], tz=None, now: datetime | None = None) -> list[dict]:
    """Merge consecutive slots with the same action and reason into windows.

    Back-to-back grid-charge slots merge even when their reasons differ (each names the shortfall it fixes); the
    window keeps the first reason, which is the earliest shortfall. A grid-charge window's target is the level the
    plan actually reaches, not the configured ceiling.
    """
    out: list[dict] = []
    for ps in plan:
        key = (ps.action, ps.reason, ps.target_soc, _manual(ps), ps.slot.free)
        same = out and (out[-1]["_key"] == key or (ps.action == GRID_CHARGE and out[-1]["action"] == GRID_CHARGE
                                                  and out[-1].get("manual", False) == _manual(ps)
                                                  and out[-1].get("free", False) == ps.slot.free))
        if same:
            w = out[-1]
            w["end"] = ps.slot.end
            w["prices"].append(_tariff_price(ps.slot))
            w["soc_end"] = ps.soc_end
            w["cost"] += ps.cost
        else:
            out.append({"_key": key, "start": ps.slot.start, "end": ps.slot.end, "action": ps.action,
                        "reason": ps.reason, "target_soc": ps.target_soc, "prices": [_tariff_price(ps.slot)],
                        "soc_start": ps.soc_start, "soc_end": ps.soc_end, "cost": ps.cost,
                        "estimated": ps.slot.price_estimated, **({"manual": True} if _manual(ps) else {}),
                        **({"free": True} if ps.slot.free else {})})
    for w in out:
        prices = [x for x in w.pop("prices") if x is not None]
        w.pop("_key")
        lo, hi = (min(prices), max(prices)) if prices else (None, None)
        w["price"] = _p(lo) if lo == hi else f"{_p(lo)}–{_p(hi)}"
        if w.get("free"):
            w["price"] = "free"
        w["from"], w["to"] = _hhmm(w["start"], tz), _hhmm(w["end"], tz)
        w["day"] = _day(w["start"], now, tz)
        end_day = _day(w["end"], now, tz)
        if end_day != w["day"] and w["to"] != "00:00":         # a window running past midnight
            w["to"] = f"{w['to']} {end_day or 'today'}"
        if w["action"] == GRID_CHARGE and w["target_soc"] is not None:
            w["target_soc"] = float(round(w["soc_end"]))
        w["start"], w["end"] = w["start"].isoformat(), w["end"].isoformat()
        w["soc_start"], w["soc_end"] = round(w["soc_start"]), round(w["soc_end"])
        w["cost"] = round(w["cost"], 2)
    return out


ACTION_WORDS = {SELF_USE: "Self-use", GRID_CHARGE: "Grid-charge", HOLD: "Hold", FORCE_DISCHARGE: "Force-discharge",
                EXPORT: "Export"}


def headline(plan: Plan) -> str:
    """The next significant thing the plan does, in one sentence."""
    ws = plan.windows
    if not ws:
        return "No plan yet."
    now_w = ws[0]
    if now_w.get("free"):
        until = now_w["to"]
        for w in ws[1:]:
            if not w.get("free"):
                break
            until = w["to"]
        return f"Free power now until {until}: nothing you import costs anything."
    nxt = next((w for w in ws[1:] if w["action"] in (GRID_CHARGE, FORCE_DISCHARGE, EXPORT)), None)
    if now_w["action"] in (GRID_CHARGE, FORCE_DISCHARGE, EXPORT) or nxt is None:
        nxt = now_w
    verb = ACTION_WORDS[nxt["action"]]
    if nxt["action"] == GRID_CHARGE and nxt["target_soc"]:
        verb += f" to {nxt['target_soc']:.0f}%"
    day = f"{nxt['day'].capitalize()} " if nxt.get("day") else ""
    when = "Now" if nxt is now_w else f"{day}{nxt['from']}–{nxt['to']}"
    saving = plan.saving
    tail = f" Plan saves £{saving:.2f} vs plain self-use over this period." if saving > 0.005 else ""
    # an export's reason already names its sell and buy-back prices; the window's own (import) price would confuse
    price = "" if nxt["action"] in (EXPORT, FORCE_DISCHARGE) else f" ({nxt['price']})"
    return f"{when}: {verb.lower() if when != 'Now' else verb}{price}: {nxt['reason']}.{tail}"


WINDOWS_BUDGET = 6000      # bytes of sensor.pe_plan's attributes for the windows list (HA drops history over 16 KB)


def windows_within(ws: list[dict], budget: int = WINDOWS_BUDGET) -> tuple[list[dict], int]:
    """The soonest windows that fit `budget` bytes of compact JSON, and how many later ones were left out. A choppy
    plan can have 40+ windows at ~280 bytes each, which took sensor.pe_plan over HA's limit on 28 Sep 2026."""
    out, used = [], 2
    for w in ws:
        n = len(json.dumps(w, separators=(",", ":"), default=str)) + 1
        if out and used + n > budget:
            break
        out.append(w)
        used += n
    return out, len(ws) - len(out)


def params_from(cfg, readings=None) -> Params:
    """Planner parameters from the config (fixed values) and safety settings."""
    def static(role, default):
        spec = cfg.inputs.get(role) or {}
        try:
            return float(spec["value"]) if "value" in spec else default
        except (TypeError, ValueError):
            return default
    s, f = cfg.safety, cfg.features
    ram = cfg.system.get("control_method") == "ram_remote"
    cap = s.get("ram_max_power_w", 5000) / 1000 if ram else None       # the inverter's remote-control ceiling
    max_dis = static("battery_max_discharge_power", 4800) / 1000
    max_chg = static("battery_max_charge_power", 4800) / 1000
    if cap:
        max_dis, max_chg = min(max_dis, cap), min(max_chg, cap)
    rte = min(100.0, max(50.0, static("battery_round_trip", 90.25)))      # 90.25% = 95% each way
    return Params(
        efficiency=round((rte / 100) ** 0.5, 4),
        capacity_kwh=static("battery_capacity", 18.0),
        max_charge_kw=max_chg,
        max_discharge_kw=max_dis,
        min_reserve_soc=s["min_reserve_soc"],
        target_soc=s["grid_charge_target_soc"],
        cheap_cap_p=s["cheap_threshold_p"],
        axle_kw=max_dis,                 # Axle pays per kWh: plan events at full discharge power (0.9.55)
        axle_enabled=bool(f.get("grid_events")),
        grid_event_plus_export=bool(f.get("grid_event_plus_export", True)),
        free_enabled=bool(f.get("free_power_days")),
        hold_for_car=bool(cfg.system.get("house_load_includes_ev", True)),
        fuse_kw=s.get("main_fuse_a", 60) * 0.230 * 0.9,
        fill_when_cheap=bool(f.get("fill_when_cheap", True)),
        arbitrage=bool(f.get("arbitrage", False)),
        deep_overnight=bool(f.get("deep_overnight", True)),
        arbitrage_min_soc=s.get("arbitrage_min_soc", 75),
        arbitrage_max_soc=s.get("arbitrage_max_soc", 90),
        arbitrage_band_penalty_p=s.get("arbitrage_band_penalty_p", 2.0),
        switch_cost_p=s.get("ram_switch_cost_p", 0.5) if ram else s.get("window_switch_cost_p", 5.0),
        overnight_switch_cost_p=s.get("overnight_switch_cost_p", 3.0),
        ram_control=ram,
        export_limit_kw=s.get("export_limit_kw", 6.0),
        wear_p=s.get("battery_wear_p", 2.0),
        min_margin_p=s.get("arbitrage_min_margin_p", 1.0),
        ev_charger_kw=s.get("ev_charger_kw", 7.4),
    )


def slot_certainty_rows(slots: list[Slot], tz=None) -> list[dict]:
    """Planned smart slots merged into windows, with their certainty and the price the plan used."""
    out: list[dict] = []
    for s in slots:
        if not s.smart_slot or s.certainty is None:
            continue
        if out and out[-1]["_end"] == s.start and out[-1]["certainty"] == round(s.certainty * 100):
            out[-1]["_end"] = s.end
            out[-1]["to"] = _hhmm(s.end, tz)
            continue
        local = s.start.astimezone(tz) if tz else s.start
        out.append({"_end": s.end, "day": local.strftime("%a"), "from": _hhmm(s.start, tz), "to": _hhmm(s.end, tz),
                    "certainty": round(s.certainty * 100), "slot_p": round((s.slot_price or 0) * 100, 2),
                    "expected_p": round((s.price or 0) * 100, 2)})
    for row in out:
        row.pop("_end")
    return out


NEXT_WORDS = {SELF_USE: "self-use", GRID_CHARGE: "charge", HOLD: "hold", EXPORT: "sell"}


def _next_word(action: str) -> str:
    return f"{N('event')} export" if action == FORCE_DISCHARGE else NEXT_WORDS.get(action, action)


def next_text(plan: Plan | None, n: int = 2) -> str:
    """'sell 16:00–19:00, then charge 23:30–05:00 tomorrow': the next changes after the running one, windows with
    the same action run together."""
    if plan is None or not plan.windows:
        return ""
    merged: list[dict] = []
    for w in plan.windows:
        if merged and merged[-1]["action"] == w["action"]:
            merged[-1] = {**merged[-1], "to": w["to"]}
        else:
            merged.append(dict(w))
    parts = []
    for w in merged[1:1 + n]:
        day = f" {w['day']}" if w.get("day") else ""
        parts.append(f"{_next_word(w['action'])} {w['from']}–{w['to']}{day}")
    return ", then ".join(parts)


def plan_entity_states(plan: Plan | None, extra: dict | None = None) -> dict:
    """key -> (state, attributes) for the plan_* entities."""
    if plan is None:
        return {"plan": ("unknown", {}), "plan_headline": ("No plan yet.", {"text": "No plan yet."})}
    ser = {"t": [], "soc": [], "price_p": [], "solar_kwh": [], "load_kwh": [], "charge_kwh": [], "discharge_kwh": [],
           "solar_export_kwh": [], "action": []}
    for ps in plan.slots:
        ser["t"].append(ps.slot.start.isoformat())
        ser["soc"].append(round(ps.soc_end, 1))
        tp = _tariff_price(ps.slot)
        ser["price_p"].append(None if tp is None else round(tp * 100, 2))
        ser["solar_kwh"].append(round(ps.slot.solar_kwh, 2))
        ser["load_kwh"].append(round(ps.slot.load_kwh, 2))
        ser["charge_kwh"].append(round(ps.grid_to_battery, 2))
        ser["discharge_kwh"].append(round(ps.battery_export, 2))          # battery export (Axle, arbitrage)
        ser["solar_export_kwh"].append(round(max(0.0, ps.grid_export - ps.battery_export), 2))
        ser["action"].append(ps.action)
    if any(_manual(ps) for ps in plan.slots):          # the override's half-hours, shaded on the chart
        ser["manual"] = [100 if _manual(ps) else 0 for ps in plan.slots]
    text = headline(plan)
    est = next((ps.slot.start.isoformat() for ps in plan.slots if ps.slot.price_estimated), None)
    nxt = plan.windows[1] if len(plan.windows) > 1 else None
    shown, more = windows_within(plan.windows)
    attrs = {"windows": shown, "windows_more": more, "series": ser, "cost": round(plan.cost, 2),
             "strategy": plan.strategy,
             "alternative": plan.alternative,
             "baseline_cost": round(plan.baseline_cost, 2), "saving": round(plan.saving, 2),
             "extra_kwh": round(plan.extra_kwh, 1), "cheap_p": plan.cheap_p, "extra_value": round(plan.extra_value, 2),
             "horizon_end": plan.slots[-1].slot.end.isoformat() if plan.slots else None,
             "estimated_prices_from": est}
    attrs.update(extra or {})
    return {
        "plan": (plan.made_at.isoformat(timespec="seconds"), attrs),
        "plan_headline": (text[:254], {"text": text}),
        "plan_next": ((next_text(plan) or "no change planned")[:254], {}),
        "plan_next_mode": (nxt["action"] if nxt else "none", {"reason": nxt["reason"] if nxt else None}),
        "plan_next_start": (nxt["start"] if nxt else "unknown", {}),
        "plan_next_target_soc": (nxt["target_soc"] if nxt and nxt["target_soc"] is not None else "unknown", {}),
    }
