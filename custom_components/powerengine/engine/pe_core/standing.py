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

CHARGE_SLOT_1 = 1           # the slot on/off register with only the first charge slot on


def slot_times(window: set[int], slots: int = 1) -> list[tuple[int, int, int, int]] | None:
    """The window (half-hours of the day, one run, maybe over midnight) as one charge slot [(sh, sm, eh, em)], or None
    when it is empty, not one run, or the inverter has no slot to hold it. A window over midnight is one slot with the
    end before the start (23:00 to 06:00): the Solis takes the times as triggers and copes with the day change (the
    owner's observation, 12 Dec 2026), so there is no gap before midnight and no second slot."""
    if not window or len(window) >= 48 or slots < 1:
        return None
    s = [t for t in sorted(window) if (t - 1) % 48 not in window]
    if len(s) != 1:
        return None
    start = s[0]
    end = (start + len(window)) % 48
    sh, sm = divmod(start * 30, 60)
    eh, em = divmod(end * 30, 60)
    return [(sh, sm, eh, em)]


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


def switched_wanted(window: set[int], current: float, self_use: str, soc: float = 100.0) -> dict | None:
    """The same for an inverter whose slots are switched on and off by one register: slot 1's charge times, current and
    target level, and only its charge slot switched on. None when the window can't be expressed."""
    slots = slot_times(window)
    if slots is None:
        return None
    sh, sm, eh, em = slots[0]
    return {"timed_charge_start_hour#1": sh, "timed_charge_start_minute#1": sm, "timed_charge_end_hour#1": eh,
            "timed_charge_end_minute#1": em, "timed_charge_current#1": current, "timed_charge_soc#1": soc,
            "storage_mode": self_use, "timed_slot_mask#1": CHARGE_SLOT_1}                    # switched on last
