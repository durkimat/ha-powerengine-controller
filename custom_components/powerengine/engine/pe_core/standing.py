"""A standing overnight charge window kept in the inverter's own settings, as a fail-safe.

With remote control the inverter holds nothing between commands: if Home Assistant, the Modbus link or PowerEngine
itself stops, the inverter drops to plain Self-Use and the battery is never refilled overnight (11 Dec 2026: 44 hours
of that). One charge window over the fixed overnight hours, written once and read back, makes the inverter charge by
itself whatever happens to the control. While PowerEngine is running the window only acts when PowerEngine lets it: an
idle decision inside the window is sent as Hold (force charge at 0 W) instead of "inverter's own mode", and a charge at
full power is left to the window itself (remote control Off), watched by SlotWatch: if the battery is not charging
within a few minutes PowerEngine charges it by remote control instead.

Pure functions: the window as per-slot times, the writes that make the inverter hold it, and whether a time falls in it.
"""

from __future__ import annotations

from datetime import datetime, timedelta

CHARGE_SLOT_1 = 1           # the slot on/off register with only the first charge slot on
SLOT_CHARGING_W = 1000      # the battery taking at least this: the window is charging it
SLOT_PATIENCE = timedelta(minutes=3)    # not charging for this long: remote control takes over
SLOT_FULL_SOC = 95          # from here the charge tapers off, so little power says nothing


class SlotWatch:
    """Who does a full-power charge inside the standing window: the inverter's own charge window, or remote control.

    step() answers "slot" (send remote control Off and let the window charge), "ram" (control as usual) or "failed"
    (the window did not charge; returned once, then "ram" for the rest of that night)."""

    def __init__(self):
        self.on = False                       # the window has been left to charge
        self.failed = False                   # it did not, so not tried again until the next window
        self.idle_since: datetime | None = None

    def step(self, now: datetime, inside: bool, wanted: bool, soc: float | None, battery_w: float | None) -> str:
        """inside: now is in the window. wanted: a full-power charge is wanted and the window can do it.
        battery_w is + discharging."""
        if not inside:
            self.on, self.failed, self.idle_since = False, False, None
            return "ram"
        if not wanted or self.failed or soc is None:
            self.on, self.idle_since = False, None
            return "ram"
        if not self.on:
            if soc >= SLOT_FULL_SOC:          # it could not be checked from here
                return "ram"
            self.on, self.idle_since = True, now
            return "slot"
        if soc >= SLOT_FULL_SOC or (battery_w is not None and battery_w <= -SLOT_CHARGING_W):
            self.idle_since = None
            return "slot"
        self.idle_since = self.idle_since or now
        if now - self.idle_since >= SLOT_PATIENCE:
            self.on, self.failed, self.idle_since = False, True, None
            return "failed"
        return "slot"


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
