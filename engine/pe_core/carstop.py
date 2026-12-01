"""Stop the car charger during a grid event, and put its mode back afterwards.

A grid event pays for energy sent to the grid. A car charging at the same time takes that energy itself (6 Oct 2026: a
Zappi drew 7.2 kW through a one-hour event, the battery's 5 kW went into the car and the house, and the meter exported
almost nothing). So while an event runs the charger is set to Stopped, and when it ends the mode it had is restored.

`CarStop` is pure: `step` is told what is wanted and what the charger's mode reads now, and returns the mode to set (or
None). The app does the reading, the writing and the saving. It remembers what it changed (`held`, `previous`), so:

* it never stops a charger that was already stopped, and never restores one it did not stop;
* it restores the mode it found (not always Eco+), and only if the charger still reads Stopped (if you or the
  charger changed it since, that choice stands);
* putting the mode back is not taken on trust: it is watched until it has read right for CONFIRM_S, sent again if the
  charger reads Stopped, and given up on (and said so) after RESTORE_TRIES more sends or RESTORE_LIMIT_S
  (27 Nov 2026: Eco+ was sent when the event ended, the charger read Stopped a second later and stayed so for three
  days). A Stopped you set yourself in those few minutes can't be told from that, so it is put back too;
* if something sets the mode back during the event it stops it again, not more often than every couple of minutes,
  for as long as the event runs (27 Oct 2026: the Zappi went back to Eco+ within seconds of each stop and the old
  cap of three retries gave up six minutes in). To keep a mode of your own, turn `grid_event_stop_car` off.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

STOPPED = "stopped"
FALLBACK = "Eco+"                       # when the mode before the event can't be offered back
MIN_GAP_S = 120
CONFIRM_S = 180                         # the restored mode must read right this long to count as restored
RESTORE_TRIES = 5                       # sends after the first, MIN_GAP_S apart
RESTORE_LIMIT_S = 1800                  # not confirmed by then (a charger that can't be read, say): give up
_UNREADABLE = ("", "unknown", "unavailable", "none")


@dataclass
class Action:
    option: str                         # the charge mode to select
    text: str                           # for the log


def _match(options: list[str] | None, wanted: str | None) -> str | None:
    """The option that reads as `wanted` (case and spaces ignored), as the charger spells it."""
    key = (wanted or "").replace(" ", "").lower()
    for o in options or []:
        if str(o).replace(" ", "").lower() == key:
            return str(o)
    return None


class CarStop:
    def __init__(self, held: bool = False, previous: str | None = None, restore: dict | None = None):
        self.held = held
        self.restore = restore             # while putting the mode back: since, sent, tries, good_since (ISO times)
        self.previous = previous
        self.again = 0
        self.last: datetime | None = None
        self.note: str | None = None       # what happened this event, for the finish announcement
        self.mode_before: str | None = None  # ...and the mode it found: "restored" gives the mode put back

    def to_dict(self) -> dict:
        out = {"held": self.held, "previous": self.previous}
        if self.restore is not None:
            out["restore"] = dict(self.restore)
        return out

    @classmethod
    def from_dict(cls, data) -> CarStop:
        data = data if isinstance(data, dict) else {}
        previous = data.get("previous")
        restore = data.get("restore")
        return cls(bool(data.get("held")), previous if isinstance(previous, str) else None,
                   dict(restore) if isinstance(restore, dict) and restore.get("since") else None)

    def step(self, now: datetime, want_stop: bool, mode: str | None, options: list[str] | None = None) -> Action | None:
        """The mode to set now, or None. `mode` is what the charger reads; `options` the modes it offers."""
        cur = (mode or "").strip()
        unreadable = cur.lower() in _UNREADABLE
        stopped = _match(options, STOPPED) or "Stopped"
        is_stopped = cur.lower() == STOPPED
        if want_stop:
            self.restore = None            # another event: stop again, and put the same mode back after it
            if unreadable:
                return None
            if not self.held:
                if is_stopped:
                    self.note = "already_stopped"
                    return None                    # already stopped by someone else: leave it as it is
                self.held, self.previous, self.again, self.last = True, cur, 0, now
                self.note, self.mode_before = "stopped", cur
                return Action(stopped, f"grid event: the car charger was {cur}, now stopped until the event ends")
            if (not is_stopped
                    and (self.last is None or (now - self.last).total_seconds() >= MIN_GAP_S)):
                self.again += 1
                self.last = now
                return Action(stopped, f"grid event: the car charger changed to {cur}; stopped again")
            return None
        if not self.held:
            return None                            # nothing of ours to undo
        option = _match(options, self.previous) or _match(options, FALLBACK) or self.previous or FALLBACK
        if self.restore is None:
            if unreadable:
                return None                        # can't tell yet: stay held
            if not is_stopped and cur.lower() != option.lower():
                return self._release("user_changed")      # someone changed it since: that choice stands
            self.restore = {"since": now.isoformat(), "sent": None, "tries": 0, "good_since": None}
            self.note, self.mode_before = "restoring", option
            if not is_stopped:
                self.restore["good_since"] = now.isoformat()     # reads right already: still watched
                return None
            self.restore["sent"] = now.isoformat()
            return Action(option, f"grid event over: putting the car charger back to {option}")
        return self._confirm(now, cur, unreadable, is_stopped, option)

    def _release(self, note: str) -> None:
        self.held, self.previous, self.restore, self.note = False, None, None, note
        return None

    def _confirm(self, now: datetime, cur: str, unreadable: bool, is_stopped: bool, option: str) -> Action | None:
        """Watch a restore: done once the mode has read right for CONFIRM_S."""
        st = self.restore

        def age(key: str) -> float:
            return (now - datetime.fromisoformat(st[key])).total_seconds()

        if not unreadable and not is_stopped:
            if cur.lower() != option.lower():
                return self._release("user_changed")
            st["good_since"] = st.get("good_since") or now.isoformat()
            if age("good_since") >= CONFIRM_S:
                self.mode_before = option
                self._release("restored")
            return None
        st["good_since"] = None
        due = st.get("sent") is None or age("sent") >= MIN_GAP_S
        if age("since") >= RESTORE_LIMIT_S or (is_stopped and due and st["tries"] >= RESTORE_TRIES):
            self.mode_before = option
            self._release("restore_failed")
            return None
        if not (is_stopped and due):
            return None
        st["sent"], st["tries"] = now.isoformat(), st["tries"] + 1
        return Action(option, f"the car charger still reads Stopped: sending {option} again ({st['tries']} of "
                              f"{RESTORE_TRIES})")
