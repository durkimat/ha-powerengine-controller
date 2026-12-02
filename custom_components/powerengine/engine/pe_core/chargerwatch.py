"""Watching the car charger for the faults that quietly stop smart charging, and saying so.

27-30 Nov 2026: the charger was left at Stopped after a grid event. For three days no new smart-charge slots came and
nothing said why. The car is usually full, so what the car draws says nothing; the signs used here are:

  mode       the charger's mode reads something other than the one smart charging needs
  unseen     the car is plugged in but the supplier says smart control is not available (it doesn't see the car)
  unreadable the charger's readings are unavailable (it has dropped off, if its integration says so)
  no_slots   the last NO_SLOTS requests for slots changed nothing at all (a fault none of the readings shows)

Each is said once when it has lasted its time, and again only after it has cleared and come back; while it lasts it
is also a Health finding (`findings`). While a grid event
runs (and while the mode is being put back after one) the mode is PowerEngine's own doing: nothing is judged.

`ChargerWatch` is pure: `step` is given what the readings say and returns the alerts to raise now. It remembers what it
has seen in `to_dict`, so a restart neither forgets a fault nor says it twice.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, tzinfo

SMART_MODE = "Eco+"                      # the mode smart charging needs, where the charger offers it
MODE_MIN = 10
UNSEEN_MIN = 15
UNREADABLE_MIN = 15                      # longer than the nightly reconnect (about 5 minutes)
NO_SLOTS = 3
NO_SLOTS_WITHIN = timedelta(hours=24)    # older results say nothing about now
NOT_AVAILABLE = "not_available"          # the end of the supplier's smart-control state when it can't see the car
NOT_MAPPED = "(not mapped)"              # as `Facts.plug`: no plug-status input is configured, so nothing to say
_UNREADABLE = ("", "unknown", "unavailable", "none")


@dataclass
class Alert:
    key: str
    title: str
    text: str


@dataclass
class Facts:
    now: datetime
    mode: str | None                     # the charger's mode as read
    mode_options: list[str] | None       # the modes it offers
    plug: str | None                     # the plug status as read (None or unavailable: can't be read)
    plugged: bool                        # a car is plugged in
    smart_state: str | None              # the supplier's smart-control state
    busy: bool                           # a grid event, or the mode being put back after one
    attempts: list[dict]                 # the smart-charge requests record (SmartCharger.attempts)
    charger: str = "car charger"
    supplier: str = "your supplier"


def _readable(value: str | None) -> bool:
    return str(value if value is not None else "").strip().lower() not in _UNREADABLE


def wasted_requests(attempts: list[dict], now: datetime) -> bool:
    """The last NO_SLOTS settled requests of PowerEngine's own gained and lost nothing at all. A request that only
    moved slots about (gained and lost alike) still shows the supplier is listening."""
    mine = [a for a in attempts if a.get("by") == "powerengine" and a.get("result") is not None][-NO_SLOTS:]
    if len(mine) < NO_SLOTS or now - datetime.fromisoformat(mine[-1]["time"]) > NO_SLOTS_WITHIN:
        return False
    return all(a.get("result") == "none" and not a.get("gained") and not a.get("lost") for a in mine)


class ChargerWatch:
    def __init__(self, data: dict | None = None):
        data = data if isinstance(data, dict) else {}
        self.since: dict[str, str] = dict(data.get("since") or {})
        self.said: list[str] = list(data.get("said") or [])
        self.faults: dict[str, dict] = dict(data.get("faults") or {})     # key -> title, text, since: while it lasts

    def to_dict(self) -> dict:
        return {"since": dict(self.since), "said": list(self.said),
                "faults": {k: dict(v) for k, v in self.faults.items()}}

    def findings(self, tz: tzinfo | None = None) -> list[dict]:
        """The faults standing now, for the Health tab. The title says since when, so a fault dismissed there comes
        back as a new one the next time. A warning, not a problem: it has its own notification."""
        out = []
        for f in sorted(self.faults.values(), key=lambda f: f["since"]):
            t = datetime.fromisoformat(f["since"])
            when = t.astimezone(tz) if tz else t
            out.append({"level": "warning", "title": f"{f['title']} (since {when:%d %b %H:%M})", "detail": f["text"]})
        return out

    def _lasted(self, key: str, state: bool | None, now: datetime, minutes: float) -> bool:
        """True once, when `state` has held for `minutes`. None (can't tell) changes nothing; False clears it."""
        if state is None:
            return False
        if not state:
            self.since.pop(key, None)
            self.faults.pop(key, None)
            if key in self.said:
                self.said.remove(key)
            return False
        first = self.since.setdefault(key, now.isoformat())
        if key in self.said or now - datetime.fromisoformat(first) < timedelta(minutes=minutes):
            return False
        self.said.append(key)
        return True

    def step(self, f: Facts) -> list[Alert]:
        out: list[Alert] = []
        c, now = f.charger, f.now
        if self._lasted("unreadable", None if f.plug == NOT_MAPPED else not _readable(f.plug), now, UNREADABLE_MIN):
            out.append(Alert("unreadable", "Car charger not responding",
                             f"The {c} hasn't reported for {UNREADABLE_MIN} minutes. It may have dropped off the "
                             "network: check it, and restart it if it doesn't come back."))
        smart_mode = any(str(o).lower() == SMART_MODE.lower() for o in f.mode_options or [])
        wrong = None if f.busy or not smart_mode or not _readable(f.mode) else \
            str(f.mode).strip().lower() != SMART_MODE.lower()
        if self._lasted("mode", wrong, now, MODE_MIN):
            out.append(Alert("mode", "Car charger not in its smart-charging mode",
                             f"The {c} has been set to {str(f.mode).strip()} for {MODE_MIN} minutes. Smart charging "
                             f"needs {SMART_MODE}: until it is back, new smart-charge slots may not come."))
        unseen = None
        if not f.busy and _readable(f.smart_state):
            unseen = f.plugged and str(f.smart_state).strip().lower().endswith(NOT_AVAILABLE)
        if "mode" in self.since:
            unseen = None                          # the mode explains it, and has its own message
        if self._lasted("unseen", unseen, now, UNSEEN_MIN):
            out.append(Alert("unseen", "Smart charging can't see the car",
                             f"The car has been plugged in for {UNSEEN_MIN} minutes but {f.supplier} says smart "
                             f"control isn't available. Check the {c} is online; restarting it may help."))
        if self._lasted("no_slots", wasted_requests(f.attempts, now), now, 0):
            out.append(Alert("no_slots", "Smart-charge requests are getting nothing",
                             f"The last {NO_SLOTS} requests to {f.supplier} for smart-charge slots changed nothing. "
                             f"Check the {c} and that smart charging is working in the supplier's app."))
        for a in out:
            self.faults[a.key] = {"title": a.title, "text": a.text, "since": self.since[a.key]}
        return out
