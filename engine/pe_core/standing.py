"""A standing overnight charge window kept in the inverter's own settings, as a fail-safe.

With remote control the inverter holds nothing between commands: if Home Assistant, the Modbus link or PowerEngine
itself stops, the inverter drops to plain Self-Use and the battery is never refilled overnight (11 Dec 2026: 44 hours
of that). One charge window over the fixed overnight hours, written once and read back, makes the inverter charge by
itself whatever happens to the control. While PowerEngine is running it never lets that window act on its own: an idle
decision inside the window is sent as Hold (force charge at 0 W) instead of "inverter's own mode".

Pure functions: the window as per-slot times, the writes that make the inverter hold it, and whether a time falls in it.
"""

from __future__ import annotations

from datetime import datetime


def slot_times(window: set[int], slots: int = 2) -> list[tuple[int, int, int, int]] | None:
    """The window (half-hours of the day, one run, maybe over midnight) as charge slots [(sh, sm, eh, em)], or None when
    it is empty, not one run, or needs more slots than `slots`. A window can't span midnight in one slot, so one that
    does takes two: the start to 23:59 and 00:00 to the end."""
    if not window or len(window) >= 48:
        return None
    s = [t for t in sorted(window) if (t - 1) % 48 not in window]
    if len(s) != 1:
        return None
    start = s[0]
    end = (start + len([t for t in window])) % 48
    sh, sm = divmod(start * 30, 60)
    eh, em = divmod(end * 30, 60)
    if end > start or end == 0:
        out = [(sh, sm, 23, 59) if end == 0 else (sh, sm, eh, em)]
    else:
        out = [(sh, sm, 23, 59), (0, 0, eh, em)]
    return out if len(out) <= slots else None


def in_window(now_local: datetime, window: set[int]) -> bool:
    return (now_local.hour * 2 + now_local.minute // 30) in window


def wanted(window: set[int], keys: dict, current: float, self_use: str,
           button_role: str = "timed_update_button") -> dict | None:
    """role-key -> value for the inverter to hold the window: the charge slots set, every other slot closed, the charge
    current at `current`, plain Self-Use. `keys` are the slot keys the engine uses ("timed_charge_start_hour#1" ...).
    None when the window can't be expressed."""
    slots = slot_times(window, sum(1 for k in keys if k.startswith("timed_charge_start_hour#")))
    if slots is None:
        return None
    want = {k: 0 for k in keys if "#" in k and button_role not in k}
    for n, (sh, sm, eh, em) in enumerate(slots, start=1):
        want.update({f"timed_charge_start_hour#{n}": sh, f"timed_charge_start_minute#{n}": sm,
                     f"timed_charge_end_hour#{n}": eh, f"timed_charge_end_minute#{n}": em})
    want["timed_charge_current"] = current
    want["storage_mode"] = self_use
    return want
