"""A generic inverter driver, configured by a definition file (`devices/<name>.yaml`).

`DefinedInverter` implements the `InverterAdapter` protocol (and the wider surface the app uses: slot map, reads,
RAM remote control, supervised tests, the clock) from a `Definition`. What is data lives in the file: entity
patterns, option names, slot layout, limits, staged parts, the clock roles, display names, capabilities. What is
algorithm stays in Python and is chosen by name in the file (`behaviour:`):

  timed_slots  timed_hhmm      window times as hour/minute numbers with an update button
                               (pe_core/control.py: the rolling window; pe_core/schedule.py: the three-slot plan)
  ram          override_select a mode select plus force-power numbers (pe_core/ramcontrol.py: the command for a
                               decision, the refresh and the following check; pe_core/rctest.py: the tests)
  clock        drift_button    the clock sensor's drift and a sync button (pe_core/clock.py)

Pure translation only, like the adapter it replaces: it reads Home Assistant solely through the `HomeAssistant`
object it is given and does no logging or journalling. The neutral role names ("timed_charge_start_hour",
"rc_mode", "storage_mode" ...) are the app's own vocabulary and are the same for every inverter; a definition says
which entities and which option words they stand for on its inverter.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from time import monotonic
from typing import Any

from .. import clock, ramcontrol, standing
from ..control import KINDS, SELF_USE_MODE, Write, desired, switched_writes, window_end, writes_needed
from ..control import release as _rolling_release
from ..decide import Decision
from ..rctest import find_entities, missing_roles
from ..schedule import BUTTON_ROLE, desired_state, slot_entities
from ..schedule import writes_for as _slot_writes_for
from ..testwrite import decision as _test_decision
from ..testwrite import end_time as _test_end_time
from .base import ControlMethod, HomeAssistant, InverterCapabilities
from .definition import RC_ROLES, Definition, load_definition

LOOK_AGAIN_SOON_S = 30      # slots not found just after a start: look again this soon, for the next few minutes
LOOK_AGAIN_WINDOW_S = 300

SLOT_PARTS = ("start_hour", "start_minute", "end_hour", "end_minute", "current")
STORAGE_MODE = "storage_mode"           # the neutral role of the inverter's storage-mode select
RAM, TIMED = "ram_remote", "timed_windows"


@dataclass(frozen=True)
class SlotContext:
    """What `writes_for` needs to work out the three-slot writes for a decision."""

    pers: list
    have: dict
    now_local: datetime
    max_charge_w: float
    max_discharge_w: float


class DefinedInverter:
    """Translates decisions into one inverter's settings, as its definition file describes them."""

    def __init__(self, definition: Definition, ha: HomeAssistant, role_entity, volts: float = 52.0,
                 max_charge_w: float | None = None, max_discharge_w: float | None = None,
                 ram_max_w: float | None = None):
        self.definition = definition
        d = definition.data
        self.d = d
        self.name = d["name"]
        self.ha = ha
        self.role_entity = role_entity
        self.volts = volts
        caps = d["capabilities"]
        self.max_charge_w = caps["max_charge_w"] if max_charge_w is None else max_charge_w
        self.max_discharge_w = caps["max_discharge_w"] if max_discharge_w is None else max_discharge_w
        ram = d.get("ram") or {}
        self.ram_max_w = ram.get("max_power_w") if ram_max_w is None else ram_max_w
        self._slots = d.get("timed_slots") or {}
        self._ram = ram
        self._clock = d.get("clock") or {}
        self._slot_cache = None
        self._lost_since = None
        self._rc_cache = None
        self._switched = False
        self._switch_first = None               # the slot on/off register, once found
        self._switch_looked = None              # when it was last looked for and not there
        self._switch_cache = None               # (the mapped roles, the slot map), once all is found

    @property
    def slot_count(self) -> int:
        """How many charge windows (and discharge windows) the inverter has: three on Solis, six on its newer layout."""
        return int((self.d["slot_switches"] if self._switched else self._slots).get("count", 3))

    @property
    def plans_windows(self) -> bool:
        """Whether PowerEngine can drive the plan through this inverter's timed windows (not on the slot-switch
        layout, where only the standing window and closing the slots are done)."""
        return not self._switched

    @property
    def button_role(self) -> str:
        """The control role whose button sends the window times ("timed_update_button" unless the definition says)."""
        return self._slots.get("button_role", BUTTON_ROLE)

    def unused_roles(self) -> set[str]:
        """Control roles that may be mapped but that the layout in use has no use for (the old update button once the
        six-slot entities have replaced it), so their going unavailable is not a fault."""
        return {self.button_role} if self._slots and self._uses_switches() else set()

    def app_option(self, shown):
        """One of the app's remote-control words (Off, Force charge, Force discharge) for what the inverter's mode
        select shows, or `shown` unchanged when it is not one of the definition's options (the reverse of the
        mapping applied when a mode is written; the same words on Solis)."""
        for app, real in (self._ram.get("options") or {}).items():
            if real == shown:
                return app
        return shown

    # --- reading ---------------------------------------------------------------------------

    def slot_map(self, now: datetime) -> tuple[dict | None, bool]:
        """{slot n: {role: entity}} when all the inverter's timed slots exist (slot n's entities are slot 1's plus
        the definition's suffix), else None, and whether the app should log its "windows 2 and 3 not found" warning
        right now (once per loss, not on every recheck)."""
        if not self._slots:
            return None, False
        if self._uses_switches():
            return self._switched_map(now)
        first = {role: self.role_entity(role) for role in self._slots["first_slot_roles"]}
        if not all(first.values()):
            return None, False
        key = tuple(sorted(first.items()))
        cached = self._slot_cache
        recheck = self._slots["recheck_seconds"]
        if cached and cached[1] is None and self._lost_since is not None \
                and (now - self._lost_since).total_seconds() < LOOK_AGAIN_WINDOW_S:
            recheck = min(recheck, LOOK_AGAIN_SOON_S)         # just lost, as at a Home Assistant start: look soon
        if cached and cached[0] == key and (cached[1] is not None or (now - cached[2]).total_seconds() < recheck):
            return cached[1], False
        m = slot_entities(first, lambda e: self.ha.get_state(e) is not None, self._slots["count"],
                          self._slots["suffix"])
        warn = m is None and not (cached and cached[1] is None)
        if warn:
            self._lost_since = now
        self._slot_cache = (key, m, now)       # found: kept; not found: looked for again after `recheck`
        return m, warn

    # --- the slot-switch layout ---------------------------------------------------------------

    def _switch_entity(self, ids: list, domain: str, tail: str) -> str | None:
        prefer = self.d["slot_switches"].get("prefer", "")
        return find_entities(ids, {"e": (domain, tail)}, prefer).get("e")

    def _all_ids(self) -> list:
        try:
            return list((self.ha.get_state() or {}).keys())
        except Exception:
            return []

    def _uses_switches(self) -> bool:
        """Which layout Home Assistant offers now. Decided by the slot on/off register while it reads, or by the old
        update button while that reads; with neither readable (the link is down) the last answer stands."""
        spec = self.d.get("slot_switches")
        if not spec:
            return False
        eid = self._switch_first
        if eid is None and (self._switch_looked is None or monotonic() - self._switch_looked >= LOOK_AGAIN_SOON_S):
            eid = self._switch_first = self._switch_entity(self._all_ids(), spec["mask"]["domain"],
                                                           spec["mask"]["tail"])
            self._switch_looked = monotonic()
        state = self.ha.get_state(eid) if eid else None
        button = self.role_entity(self.button_role)
        old = self.ha.get_state(button) if button else None
        if state not in (None, "unknown", "unavailable"):
            self._switched = True
        elif old is not None and old != "unavailable":
            self._switched = False
        elif eid:
            self._switched = True
        return self._switched

    def _switched_map(self, now: datetime) -> tuple[dict | None, bool]:
        """{1: {role: entity}} for the slot-switch layout: everything the standing window sets and the on/off register.
        None until all of it is there."""
        spec = self.d["slot_switches"]
        key = tuple(self.role_entity(f"timed_charge_{p}") for p in SLOT_PARTS)
        if self._switch_cache and self._switch_cache[0] == key:
            return self._switch_cache[1], False
        ids = self._all_ids()
        m: dict = {1: {f"timed_charge_{part}": self.role_entity(f"timed_charge_{part}") for part in SLOT_PARTS}}
        for role, what in (("timed_charge_soc", "soc"), ("timed_charge_button", "button"), ("timed_slot_mask", "mask")):
            m[1][role] = self._switch_entity(ids, spec[what]["domain"], spec[what]["tail"])
        if all(e for slot in m.values() for e in slot.values()):
            self._lost_since = None
            self._switch_cache = (key, m)
            return m, False
        warn = self._lost_since is None
        self._lost_since = self._lost_since or now
        return None, warn

    def slot_keys(self, slots: dict) -> dict:
        keys = {f"{role}#{n}": eid for n, m in slots.items() for role, eid in m.items()}
        for role in ((STORAGE_MODE,) if self._switched else (*self._slots["currents"], STORAGE_MODE)):
            keys[role] = self.role_entity(role)
        return keys

    def read(self, entities: dict) -> dict:
        """Current state of `entities` (role/key -> entity id), skipping the write-only update button."""
        skip = self._slots.get("write_only_match")
        return {k: self.ha.get_state(e) for k, e in entities.items()
                if e and not (skip and skip in k) and "_button#" not in k}

    # --- RAM remote control -----------------------------------------------------------------

    def rc_entities(self, now: datetime) -> dict:
        """The remote-control entities, found by name (looked up at most every `lookup_minutes`, kept only once
        all of them are found)."""
        if not self._ram:
            return {}
        cached = self._rc_cache
        if cached and now - cached[0] < timedelta(minutes=self._ram["lookup_minutes"]) \
                and len(cached[1]) == len(RC_ROLES):
            return cached[1]
        try:
            ids = list((self.ha.get_state() or {}).keys())
        except Exception:
            ids = []
        spec = {role: (e["domain"], e["tail"]) for role, e in self._ram["entities"].items()}
        found = find_entities(ids, spec, self._ram["prefer"])
        self._rc_cache = (now, found)
        return found

    def firmware_detected(self) -> str | None:
        """The firmware the inverter reports, when the definition names an entity for it (else None)."""
        spec = self.d.get("firmware_entity")
        if not spec:
            return None
        try:
            ids = list((self.ha.get_state() or {}).keys())
            eid = find_entities(ids, {"firmware": (spec["domain"], spec["tail"])}, self._ram.get("prefer", "")).get(
                "firmware")
            state = self.ha.get_state(eid) if eid else None
        except Exception:
            return None
        text = str(state).strip() if state is not None else ""
        return None if text.lower() in ("", "none", "unknown", "unavailable") else text

    def rc_missing(self, rc: dict) -> list[str]:
        """Which of the RC roles weren't found."""
        return [r for r in RC_ROLES if not rc.get(r)]

    def ram_command(self, action: str, power_w: float | None, max_charge_w: float, max_discharge_w: float,
                    cap_w: float | None = None) -> ramcontrol.Command:
        return ramcontrol.command_for(action, power_w, max_charge_w, max_discharge_w, cap_w)

    def ram_off_command(self) -> ramcontrol.Command:
        return ramcontrol.Command("Off")

    def _real_option(self, option: str) -> str:
        """The inverter's own name for one of the app's RC options (the same word on Solis)."""
        return self._ram.get("options", {}).get(option, option)

    def service_for(self, write) -> tuple[str, dict]:
        """The HA service call for one write: select or number, never a button (RAM control has none). A remote-
        control mode goes out under the inverter's own option name."""
        role = write.role if hasattr(write, "role") else write["role"]
        kind = write.kind if hasattr(write, "kind") else write["kind"]
        value = write.value if hasattr(write, "value") else write["value"]
        if kind == "select":
            return "select/select_option", {"option": self._real_option(value) if role == "rc_mode" else value}
        return "number/set_value", {"value": value}

    # --- supervised test writes -------------------------------------------------------------

    def test_roles(self) -> list[str]:
        """Every control role a supervised test (timed-window or RC) needs mapped."""
        if self._uses_switches():
            return [STORAGE_MODE]                       # no timed-window tests on this layout, only remote control
        return list(self._slots["test_roles"])

    def test_window(self, req: dict, now_local: datetime, max_c: float, max_d: float) -> dict:
        """The timed-window settings for a supervised (non-RC) test."""
        return self._localise(desired(_test_decision(req), now_local, _test_end_time(now_local, req["minutes"]),
                                      self.volts, max_c, max_d))

    def rc_test_problem(self, rc: dict, action: str) -> str | None:
        """Why an RC test can't start: entities not found, or the mode select doesn't offer the option."""
        gone = missing_roles(rc, action)
        if gone:
            return "remote-control entities not found in HA: " + ", ".join(gone)
        opts = self.ha.get_state(rc.get("rc_mode"), attribute="options") if rc.get("rc_mode") else None
        option = self._real_option(self._ram["tests"][action])
        if isinstance(opts, list) and option not in opts:
            return f"{rc['rc_mode']} has no '{option}' option"
        return None

    def rc_test_writes(self, test: str, power: float) -> tuple[str, str, list]:
        """(power role, option, writes) to start an RC test: the force power, then the mode."""
        roles = self._ram["power_roles"]
        prole = roles["discharge"] if test == "rc_discharge" else roles["charge"]
        option = self._ram["tests"][test]
        return prole, option, [Write(prole, power, "number"), Write("rc_mode", option, "select")]

    # --- inverter clock ----------------------------------------------------------------------

    def clock_entities(self) -> tuple[str | None, str | None]:
        if not self._clock:
            return None, None
        return self.role_entity(self._clock["clock_role"]), self.role_entity(self._clock["sync_role"])

    def clock_status(self, now: datetime, tz, retries: int = 0) -> dict:
        """drift (s, + = inverter ahead), when it was last synced, whether a sync is due, and the raw reading."""
        eid, button = self.clock_entities()
        st = (self.ha.get_state(eid, attribute="all") or {}) if eid else {}
        read_at = st.get("last_updated") or st.get("last_changed")
        read_at = datetime.fromisoformat(read_at) if read_at else None
        drift = clock.drift_seconds(st.get("state"), read_at, tz)
        synced = clock.last_sync(self.ha.get_state(button), tz) if button else None
        due = clock.sync_due(drift, synced, now, retries)
        return {"drift": drift, "synced": synced, "due": due, "inverter_time": st.get("state")}

    def clock_sync_write(self) -> Write:
        return Write(self._clock["sync_role"], None, "button")

    # --- the storage-mode word ----------------------------------------------------------------

    def _self_use(self) -> str:
        return self._slots.get("self_use_option", SELF_USE_MODE)

    def _localise(self, want: dict) -> dict:
        """The plain-Self-Use storage mode under this inverter's own option name (a no-op on Solis)."""
        if self._self_use() != SELF_USE_MODE and want.get(STORAGE_MODE) == SELF_USE_MODE:
            want = dict(want, **{STORAGE_MODE: self._self_use()})
        return want

    def _localise_writes(self, writes: list) -> list:
        if self._self_use() == SELF_USE_MODE:
            return writes
        return [replace(w, value=self._self_use()) if w.role == STORAGE_MODE and w.value == SELF_USE_MODE else w
                for w in writes]

    # --- three-slot strategy ----------------------------------------------------------------

    def slot_writes(self, pers: list, have: dict, now_local: datetime, action: str, power_w: float | None,
                    max_charge_w: float, max_discharge_w: float) -> tuple[dict, list]:
        want = self._localise(desired_state(pers, have, now_local, action, power_w, self.volts, max_charge_w,
                                            max_discharge_w, self.slot_count))
        return want, _slot_writes_for(want, have, self.button_role)

    def release_slots(self, entities: dict, have: dict) -> list:
        """The writes that close all the charge/discharge windows and set Self-Use."""
        if self._switched:
            return switched_writes({STORAGE_MODE: self._self_use(), "timed_slot_mask#1": 0}, have)
        skip = self._slots["write_only_match"]
        want = {k: 0 for k in entities if "#" in k and skip not in k}
        want[STORAGE_MODE] = self._self_use()
        return _slot_writes_for(want, have, self.button_role)

    def standing_writes(self, entities: dict, have: dict, window: set, current: float) -> list | None:
        """The writes that leave the inverter with one standing charge window over `window` (half-hours of the day)
        at `current` amps, everything else closed, or None when this inverter can't hold it (no spare slot, a window
        that isn't one run)."""
        if self._switched:
            want = standing.switched_wanted(window, current, self._self_use())
            return None if want is None else switched_writes(want, have)
        want = standing.wanted(window, entities, current, self._self_use(), self.button_role)
        if want is None:
            return None
        return _slot_writes_for(self._localise(want), have, self.button_role)

    def charge_current_max(self) -> float | None:
        """The most the inverter's timed-charge current setting accepts (the entity's own limit), if known."""
        eid = self.role_entity("timed_charge_current")
        try:
            return float(self.ha.get_state(eid, attribute="max")) if eid else None
        except (TypeError, ValueError):
            return None

    # --- rolling single-window strategy ------------------------------------------------------

    def rolling(self, decision: Decision, now_local: datetime, current_end: datetime | None,
                block_end: datetime | None, strategy: str, max_charge_w: float,
                max_discharge_w: float) -> tuple[str | None, datetime | None, dict]:
        kind = KINDS.get(decision.action)
        end = window_end(now_local, current_end, strategy, block_end) if kind else None
        want = self._localise(desired(decision, now_local, end, self.volts, max_charge_w, max_discharge_w))
        return kind, end, want

    def release_rolling(self) -> dict:
        return self._localise(_rolling_release())

    # --- confirming writes -------------------------------------------------------------------

    def _read_back(self, state: Any, value: Any) -> bool:
        """Whether a read `state` confirms a write of `value` (HA reports a number as "N" or "N.0", whichever way it was
        written). Plain
        Self-Use is also confirmed by the options the definition lists as meaning the same (the Solis settles on
        "No Timed Charge/Discharge" once its timed windows are closed)."""
        if str(state) in (str(value), f"{value}.0"):
            return True
        if isinstance(value, (int, float)):
            try:
                return abs(float(state) - value) < 0.01
            except (TypeError, ValueError):
                return False
        return str(value) == self._self_use() and str(state) in self._slots.get("self_use_equivalents", ())

    def confirmed(self, entity_id: str, value: Any) -> bool:
        """Whether `entity_id` has read back `value`."""
        return self._read_back(self.ha.get_state(entity_id), value)

    def verify(self, writes: list, ha: HomeAssistant, entities: dict | None = None) -> list[str]:
        """Read back `writes` from `ha`; return one message per mismatch. `entities` resolves a write's role to
        its entity id (needed for slot keys like "timed_charge_start_hour#2"); without it, `role_entity` is used
        (the rolling window's roles, which map onto entities directly)."""
        msgs = []
        for w in writes:
            role = w.role if hasattr(w, "role") else w["role"]
            kind = w.kind if hasattr(w, "kind") else w["kind"]
            value = w.value if hasattr(w, "value") else w["value"]
            if kind == "button":
                continue
            entity = entities.get(role) if entities is not None else self.role_entity(role)
            if not entity:
                continue
            state = ha.get_state(entity)
            if not self._read_back(state, value):
                msgs.append(f"{role} did not read back (wanted {value}, have {state})")
        return msgs

    def write_storage(self, write) -> str:
        """"staged" for window times the integration keeps in HA until the update button sends them, else
        "eeprom" (a real inverter write, including a button press)."""
        role = write.role if hasattr(write, "role") else write["role"]
        s = (role or "").lower()
        return "staged" if any(part in s for part in self._slots.get("staged_parts", ())) else "eeprom"

    # --- capabilities / protocol conformance --------------------------------------------------

    def display_names(self) -> dict[str, str]:
        return dict(self.d["display_names"])

    def capabilities(self) -> InverterCapabilities:
        caps = self.d["capabilities"]
        methods = []
        if caps["supports_ram"]:                                    # RAM first: the preferred method
            methods.append(ControlMethod(name=RAM, storage=self._ram.get("storage", "ram"),
                                         failsafe_min=self._ram["failsafe_min"], max_power_w=self.ram_max_w))
        if caps["supports_timed_slots"] and self.plans_windows:
            methods.append(ControlMethod(name=TIMED, storage=self._slots.get("storage", "eeprom"),
                                         failsafe_min=None, max_power_w=None))
        return InverterCapabilities(methods=tuple(methods), actions=frozenset(caps["actions"]),
                                    max_charge_w=self.max_charge_w, max_discharge_w=self.max_discharge_w,
                                    never_touch=tuple(caps["never_touch"]))

    def writes_for(self, decision: Decision, now: datetime, context: SlotContext) -> list:
        """Protocol conformance: the three-slot writes for `decision` given `context`. Not used by the app yet
        (which calls `slot_writes`/`rolling` directly, since it needs the `want` dict too, for the diagnostics
        display)."""
        _want, writes = self.slot_writes(context.pers, context.have, context.now_local, decision.action,
                                         decision.power_w, context.max_charge_w, context.max_discharge_w)
        return writes

    def release(self) -> list:
        """Protocol conformance: the writes that hand the inverter back to Self-Use via the rolling window's
        settings, from an empty `have` (so every field is written). Not used by the app yet, which calls
        `release_slots`/`release_rolling` directly since it has real `have` state to diff against."""
        return self._localise_writes(writes_needed(self.release_rolling(), {}, self.button_role))


def defined_factory(name: str):
    """A registry factory for the inverter definition called `name`: `factory(ha, role_entity, ..., firmware=None)`."""
    def factory(ha, role_entity, *args, firmware: str | None = None, **kwargs):
        return DefinedInverter(load_definition(name, firmware), ha, role_entity, *args, **kwargs)
    factory.__name__ = f"{name}_inverter"
    return factory


__all__ = ["DefinedInverter", "SlotContext", "defined_factory"]
