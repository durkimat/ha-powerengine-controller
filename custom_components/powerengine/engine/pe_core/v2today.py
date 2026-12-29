"""Engine v2's expected path in the shapes engine v1's plan has, for the Today chart and "Next in the plan".

While v2 is in control v1 still plans, but v1's plan is not what will run: these show v2's instead. Pure.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from types import SimpleNamespace

from pe_core.engine_v2.types import CHARGE, EVENT, EXPORT, FREE, HOLD, SELF_USE
from pe_core.planner import next_text

# v2 mode -> the plan action the chart and the words know
ACTIONS = {CHARGE: "grid_charge", FREE: "grid_charge", EXPORT: "export", EVENT: "force_discharge", HOLD: "hold",
           SELF_USE: "self_use"}
HALF = timedelta(minutes=30)


def _overlap(a: datetime, b: datetime, start: datetime, end: datetime) -> float:
    return max(0.0, (min(b, end) - max(a, start)).total_seconds())


def _level(path: dict, t: datetime) -> float | None:
    mid = path.get("mid") or []
    if not mid:
        return None
    x = (t - datetime.fromisoformat(path["start"])).total_seconds() / (path["step_min"] * 60)
    x = min(len(mid) - 1.0, max(0.0, x))
    i = int(x)
    return mid[i] + (x - i) * (mid[min(i + 1, len(mid) - 1)] - mid[i])


def _price_p(seg) -> float:
    """What a kWh bought in this stretch costs, in pence: nothing in free power, a likely smart slot's price."""
    if seg.free:
        return 0.0
    if seg.slot_import_p is not None and (seg.slot_prob or 0.0) >= 0.5:
        return seg.slot_import_p
    return seg.import_p


def plan_slots(vr, facts, now: datetime) -> list:
    """One entry per half-hour from the running one, like the planner's PlanSlots (as far as today_view reads them).
    Grid energy is worked back from how far the expected level moves, the house, the car and the sun."""
    segs = vr.forecast.segments if vr is not None else ()
    if not segs:
        return []
    start = now.replace(minute=0 if now.minute < 30 else 30, second=0, microsecond=0)
    out = []
    while start < segs[-1].end:
        end = start + HALF
        a = max(start, now)
        solar = load = car = 0.0
        best, most = None, 0.0
        for s in segs:
            sec = _overlap(a, end, s.start, s.end)
            if sec <= 0:
                continue
            part = sec / (s.end - s.start).total_seconds()
            solar += s.solar_kwh.mid * part
            load += s.load_kwh.mid * part
            car += s.car_kw * sec / 3600
            if sec > most:
                best, most = s, sec
        soc0, soc1 = _level(vr.path, a), _level(vr.path, end)
        if best is None or soc1 is None:
            start = end
            continue
        moved = (soc1 - soc0) / 100 * facts.capacity_kwh
        battery = moved / facts.eta_charge if moved > 0 else moved * facts.eta_discharge   # + drawn, - supplied
        net = load + car - solar + battery
        kinds: dict[str, float] = {}
        for it in vr.timeline:
            sec = _overlap(a, end, it.start, it.end)
            if sec > 0:
                kinds[it.mode] = kinds.get(it.mode, 0.0) + sec
        mode = max(kinds, key=kinds.get) if kinds else SELF_USE
        slot = SimpleNamespace(start=start, slot_price=None, price=_price_p(best) / 100, free=best.free,
                               solar_kwh=solar, load_kwh=load)
        out.append(SimpleNamespace(slot=slot, action=ACTIONS.get(mode, "self_use"), soc_end=soc1,
                                   grid_import=max(0.0, net), grid_export=max(0.0, -net)))
        start = end
    return out


def next_changes(vr, now: datetime, tz) -> str:
    """"sell 23:43–01:30 tomorrow, then charge 01:30–03:44 tomorrow": what follows the running mode."""
    if vr is None:
        return ""
    today = now.astimezone(tz).date()
    windows = []
    for it in vr.timeline:
        if it.end <= now:
            continue
        a, b = it.start.astimezone(tz), it.end.astimezone(tz)
        ahead = (a.date() - today).days
        windows.append({"action": ACTIONS.get(it.mode, "self_use"), "from": f"{a:%H:%M}", "to": f"{b:%H:%M}",
                        "day": "" if ahead <= 0 else "tomorrow" if ahead == 1 else f"{a:%a}"})
    return next_text(SimpleNamespace(windows=windows))
