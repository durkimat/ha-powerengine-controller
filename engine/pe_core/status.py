"""Plain-English status and the values behind the dashboard's state entities.

0.1 describes what is happening; later releases add what PowerEngine decided and why.
"""

from __future__ import annotations

from datetime import datetime, tzinfo
from typing import Any

from .decide import Decision
from .entities import DEVICE_FIELDS
from .modes import ModeDecision
from .names import N
from .readings import Readings

IDLE_W = 50          # below this a flow counts as idle
MAX_STATE_LEN = 255  # HA's limit for a state string


def kw(watts: float) -> str:
    return f"{abs(watts) / 1000:.1f} kW"


def pence(gbp: float) -> str:
    p = gbp * 100
    return f"{p:.2f}".rstrip("0").rstrip(".") + "p"


def hhmm(t: datetime, tz: tzinfo | None) -> str:
    return (t.astimezone(tz) if tz else t).strftime("%H:%M")


def day_of(t: datetime, now: datetime, tz: tzinfo | None) -> str:
    """"" for today, else "tomorrow" or "25 Dec": an event can be announced weeks ahead."""
    lt, ln = (t.astimezone(tz), now.astimezone(tz)) if tz else (t, now)
    gap = (lt.date() - ln.date()).days
    return "" if gap == 0 else "tomorrow" if gap == 1 else f"{lt.day} {lt:%b}"


def _tile(t: datetime, now: datetime, tz: tzinfo | None, today: str) -> str:
    """A tile's words for an event still to come: "From 08:00" today, "Tomorrow 08:00", "25 Dec, 08:00"."""
    day = day_of(t, now, tz)
    if not day:
        return f"{today} {hhmm(t, tz)}"
    return f"Tomorrow {hhmm(t, tz)}" if day == "tomorrow" else f"{day}, {hhmm(t, tz)}"


def _on(t: datetime, now: datetime, tz: tzinfo | None) -> str:
    """What follows a time in a sentence: "", " tomorrow" or " on 25 Dec"."""
    day = day_of(t, now, tz)
    return "" if not day else f" {day}" if day == "tomorrow" else f" on {day}"


def _battery(r: Readings) -> str | None:
    if r.battery_soc is None:
        return None
    s = f"Battery {r.battery_soc:.0f}%"
    if r.battery_power is None or abs(r.battery_power) < IDLE_W:
        return s + ", idle"
    return s + (f", discharging {kw(r.battery_power)}" if r.battery_power > 0 else f", charging {kw(r.battery_power)}")


def _flows(r: Readings) -> str | None:
    parts = []
    if r.solar_power is not None:
        parts.append(f"solar {kw(r.solar_power)}")
    if r.house_power is not None:
        parts.append(f"house {kw(r.house_power)}")
    if r.ev_state() == "charging" and r.ev_power:
        parts.append(f"car charging {kw(r.ev_power)}")
    if r.grid_power is not None:
        if abs(r.grid_power) < IDLE_W:
            parts.append("grid idle")
        else:
            parts.append(f"importing {kw(r.grid_power)}" if r.grid_power > 0 else f"exporting {kw(r.grid_power)}")
    if not parts:
        return None
    text = ", ".join(parts)
    return text[0].upper() + text[1:]


def _price(r: Readings, tz: tzinfo | None) -> str | None:
    if r.import_rate is None:
        return None
    s = f"Import {pence(r.import_rate)}"
    slot = r.current_dispatch()
    if slot:
        s += f" (smart slot until {hhmm(slot.end, tz)})"
    nxt = r.next_rate_change()
    if nxt and nxt.value is not None:
        s += f", {pence(nxt.value)} from {hhmm(nxt.start, tz)}"
    if r.export_rate is not None:
        s += f"; export {pence(r.export_rate)}"
    return s


def _events(r: Readings, tz: tzinfo | None) -> list[str]:
    out = []
    if r.axle_state() == "active":
        out.append(f"{N('event')} event in progress" + (f" until {hhmm(r.axle_end, tz)}" if r.axle_end else ""))
    elif r.axle_state() == "scheduled":
        end = f"–{hhmm(r.axle_end, tz)}" if r.axle_end else ""
        out.append(f"{N('event')} event at {hhmm(r.axle_start, tz)}{end}{_on(r.axle_start, r.now, tz)}")
    if r.free_state() == "active":
        out.append("Free power now" + (f" until {hhmm(r.free_end, tz)}" if r.free_end else ""))
    elif r.free_state() == "scheduled":
        out.append(f"Free power from {hhmm(r.free_start, tz)}{_on(r.free_start, r.now, tz)}")
    nxt = r.next_dispatch()
    if not r.current_dispatch() and nxt:
        out.append(f"Next smart slot {hhmm(nxt.start, tz)}")
    return out


def summary(r: Readings | None, mode: ModeDecision, tz: tzinfo | None = None,
            decision: Decision | None = None) -> str:
    """One paragraph: mode, the decision and why, then what is happening now."""
    if mode.effective == "unconfigured" or r is None:
        return f"{'WAITING FOR INPUTS' if mode.waiting else 'UNCONFIGURED'}. {mode.reason}"
    prefix = "PASSIVE." if mode.effective == "passive" else "ACTIVE."
    lead = [decision.sentence(passive=mode.effective == "passive").rstrip(".")] if decision else []
    parts = lead + [p for p in (_battery(r), _flows(r), _price(r, tz)) if p] + _events(r, tz)
    if r.problems:
        parts.append("No reading for: " + ", ".join(p.replace("_", " ") for p in r.problems))
    return prefix + " " + ". ".join(parts) + "."


def short(text: str) -> str:
    return text if len(text) <= MAX_STATE_LEN else text[: MAX_STATE_LEN - 1] + "…"


def free_loads_detail(loads: list[tuple[str, str | None]] | None) -> str:
    """What the switches run for free power are doing: "Immersion heater on, Towel rail off". Empty when none."""
    def word(state: str | None) -> str:
        s = (state or "").strip().lower()
        return s if s in ("on", "off") else "not reporting"
    return ", ".join(f"{name} {word(state)}" for name, state in loads or [])


def entity_states(r: Readings | None, mode: ModeDecision, tz: tzinfo | None = None,
                  decision: Decision | None = None, since: str | None = None,
                  free_loads: list[tuple[str, str | None]] | None = None) -> dict[str, tuple[Any, dict]]:
    """key -> (state, attributes) for every state_* entity (except the activity log). `free_loads` is each switch
    run for free power (its name and what it reads), shown on the free power tile while a session is on."""
    text = summary(r, mode, tz, decision)
    out: dict[str, tuple[Any, dict]] = {"state_summary": (short(text), {"text": text})}
    if decision is not None:
        out["state_decision"] = (decision.action, {
            "sentence": decision.sentence(passive=mode.effective != "active"),
            "rule": decision.rule, "reason": decision.reason,
            "target_soc": decision.target_soc, "power_w": decision.power_w,
            "since": since, "passive": mode.effective != "active",
        })
    if r is None:
        return out

    def num(v, digits=0):
        return "unknown" if v is None else round(v, digits)

    out["state_battery_soc"] = (num(r.battery_soc), {})
    out["state_battery_power"] = (num(r.battery_power), {"convention": "+ discharging, - charging"})
    out["state_grid_power"] = (num(r.grid_power), {"convention": "+ importing, - exporting"})
    out["state_solar_power"] = (num(r.solar_power), {"plants": {k: num(v) for k, v in r.solar_by_plant.items()},
                                                     "forecast_today_kwh": r.forecast_today_kwh,
                                                     "forecast_tomorrow_kwh": r.forecast_tomorrow_kwh})
    for pid, p in r.solar_by_plant.items():             # one sensor per enabled plant, for the Energy flow card
        out[f"state_solar_{pid}_power"] = (num(p), {})
    for did, fields in r.devices.items():                # read-only devices: one sensor per mapped input
        for fname, value in fields.items():
            out[f"state_dev_{did}_{DEVICE_FIELDS[fname][0]}"] = (num(value), {})
    out["state_house_power"] = (num(r.house_power), {"including_car": num(r.house_power_raw)})
    out["state_ev_power"] = (num(r.ev_power), {})
    total = None if r.house_power is None else r.house_power + (r.ev_power or 0)
    out["state_load_power"] = (num(total), {"house": num(r.house_power), "car": num(r.ev_power)})

    nxt = r.next_rate_change()
    slot = r.current_dispatch()
    out["state_import_rate"] = (num(r.import_rate, 5), {
        "pence": None if r.import_rate is None else round(r.import_rate * 100, 2),
        "until": hhmm(nxt.start, tz) if nxt else None,
        "next_rate_pence": None if not nxt or nxt.value is None else round(nxt.value * 100, 2),
        "in_smart_slot": slot is not None,
        "offpeak_now": r.offpeak_now,
    })
    if r.free_state() == "active":     # nothing imported costs anything, whatever the tariff says
        after = None if r.free_end is None else next(
            (w.value for w in r.rates if w.start <= r.free_end < w.end), None)
        out["state_import_rate"] = (0, {
            **out["state_import_rate"][1], "pence": 0, "free": True,
            "until": None if r.free_end is None else hhmm(r.free_end, tz),
            "next_rate_pence": None if after is None else round(after * 100, 2),
        })
    out["state_export_rate"] = (num(r.export_rate, 5), {
        "pence": None if r.export_rate is None else round(r.export_rate * 100, 2)})

    ev = {"unplugged": "Unplugged", "plugged_in": "Plugged in", "charging": "Charging"}[r.ev_state()]
    out["state_ev"] = (ev, {"plug": r.ev_plug, "charger": r.ev_status, "mode": r.ev_mode,
                            "session_kwh": r.ev_session_kwh, "power_w": num(r.ev_power)})

    nxt_slot = r.next_dispatch()
    # fixed words for the state, so the dashboard can colour the tile while a slot is on; the time is in `detail`
    if slot:
        smart, detail = "In slot", f"until {hhmm(slot.end, tz)}"
    elif nxt_slot:
        smart, detail = "Slot planned", f"from {hhmm(nxt_slot.start, tz)}"
    else:
        smart, detail = "No slots planned", "none"
    out["state_smart_charge"] = (smart, {"detail": detail,
                                         "slots": [{"start": w.start.isoformat(), "end": w.end.isoformat(),
                                                    "kwh": w.value} for w in r.dispatches]})

    ax = r.axle_state()
    coming = _tile(r.axle_start, r.now, tz, "Event at") if r.axle_start else "Scheduled"
    ax_text = {"idle": "No event", "scheduled": coming, "active": "Event in progress"}[ax]
    out["state_axle"] = (ax_text, {"status": ax, "start": r.axle_start.isoformat() if r.axle_start else None,
                                   "end": r.axle_end.isoformat() if r.axle_end else None})
    fp = r.free_state()
    coming = _tile(r.free_start, r.now, tz, "From") if r.free_start else "Scheduled"
    fp_text = {"none": "None scheduled", "scheduled": coming, "active": "Free power now"}[fp]
    free_attrs = {"status": fp, "start": r.free_start.isoformat() if r.free_start else None,
                  "end": r.free_end.isoformat() if r.free_end else None}
    if fp == "active":          # the tile's second line: what the switches are doing, else when the session ends
        ends = f"until {hhmm(r.free_end, tz)}" if r.free_end else "now"
        free_attrs["detail"] = free_loads_detail(free_loads) or ends
    out["state_free_power"] = (fp_text, free_attrs)
    return out
