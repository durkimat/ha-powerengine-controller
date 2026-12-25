"""The Kraken tariff adapter: rates, smart-charge dispatches, free-electricity sessions and the smart-charge request.

The attribute shapes here belong to the Home Assistant "Octopus Energy" integration (BottlecapDave), which also
serves EDF (both suppliers run on Kraken). `name` is "edf" or "octopus" and only changes what the supplier is called
(`display_names`); the parsing is the same.

The `read_*` methods are pure: each takes `state`, a function `role -> {"state": ..., "attributes": {...}} | None`
(the accessor `pe_core.readings.read()` builds from the config's mappings), and returns exactly what `read()` puts
in `Readings`. The `TariffAdapter` protocol methods are thin wrappers over them that read through the
`HomeAssistant` door using the entity mapped to each role. The policy (when to ask for slots, back-off, settling)
stays in `pe_core.smartcharge`; this class only says which entities and values a request writes.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from ..parsing import State, Window, _is_on, _num, _rate, free_chain, parse_time, parse_windows
from .base import Dispatch, GridEvent, HomeAssistant
from .registry import register
from .vocabulary import DISPATCH, DISPATCH_SHORT, GRID_EVENT, SMART_CHARGE, SUPPLIER, TARIFF

StateFn = Callable[[str], State | None]

# An optimisation test (pe_core/compare/experiments.py), off in the running engine: PowerEngine's own import price, now
# and ahead, worked out from the smart slots, the off-peak hours and the tariff's two rates, so that the slot list and
# the price can't disagree. The supplier's live price checks it: after SLOT_PRICE_CHECK_S apart, theirs is used.
SLOT_PRICE = 0
SLOT_PRICE_CHECK_S = 120
OFF_PEAK_HOURS = (23, 6)                    # EDF smart charging: local time
OFF_PEAK_ZONE = "Europe/London"
BUMP_SOURCES = ("boost", "bump-charge", "bump_charge")
# A slot that "ends" at a half-hour while the car is there is usually given again at the supplier's next poll (about 3
# minutes later). With a grace above zero, the half-hour just begun still counts as in the slot for that long.
SLOT_GRACE_S = 0

SUPPLIERS = {
    "edf": {SUPPLIER: "EDF", TARIFF: "EDF tariff", DISPATCH: "EDF smart slot", DISPATCH_SHORT: "EDF slot",
            SMART_CHARGE: "EDF smart charge", GRID_EVENT: "EDF free-electricity session"},
    "octopus": {SUPPLIER: "Octopus", TARIFF: "Octopus tariff", DISPATCH: "Octopus intelligent dispatch",
                DISPATCH_SHORT: "Octopus dispatch", SMART_CHARGE: "Octopus intelligent charging",
                GRID_EVENT: "Octopus saving session"},
}

STATUS = {"edf": "verified", "octopus": "community"}   # site_options: what has run on a real home

# the ready-by times offered when the entity doesn't list its own options (EDF currently offers mornings only)
DEFAULT_READY_BY_OPTIONS = [f"{h:02d}:{m:02d}" for h in range(4, 12) for m in (0, 30)][:15]


def supplier_of(entity_id: str | None) -> str:
    """"edf" if the entity comes from the EDF Energy integration, else "octopus"."""
    return "edf" if entity_id and "edf_energy" in entity_id else "octopus"


class KrakenTariff:
    """Reads a Kraken-based supplier's tariff data (Octopus Energy integration). See module docstring."""

    def __init__(self, name: str = "edf", role_entity: Callable[[str], str | None] | None = None):
        if name not in SUPPLIERS:
            raise ValueError(f"unknown Kraken supplier {name!r}; expected one of {sorted(SUPPLIERS)}")
        self.name = name
        self.role_entity = role_entity

    def display_names(self) -> dict[str, str]:
        return dict(SUPPLIERS[self.name])

    # --- pure readers (what read() puts into Readings) -----------------------------------

    @staticmethod
    def _attr(state: StateFn, role: str, name: str) -> Any:
        s = state(role)
        return ((s or {}).get("attributes") or {}).get(name)

    def read_import_rate(self, state: StateFn) -> float | None:
        return _rate(state("import_rate_now"))

    def read_export_rate(self, state: StateFn) -> float | None:
        return _rate(state("export_rate"))

    def read_standing_charge(self, state: StateFn) -> float | None:
        """GBP/day, converted from pence when the sensor says it is in pence."""
        sc = state("standing_charge")
        value = _num((sc or {}).get("state"))
        unit = ((sc or {}).get("attributes") or {}).get("unit_of_measurement")
        if value is not None and unit in ("p", "p/day"):
            value /= 100
        return value

    def read_rates(self, state: StateFn) -> list[Window]:
        """Today's and tomorrow's half-hourly import rates."""
        return (parse_windows(self._attr(state, "import_rates_today", "rates"))
                + parse_windows(self._attr(state, "import_rates_tomorrow", "rates")))

    def read_dispatches(self, state: StateFn) -> tuple[list[Window], list[Window]]:
        """(planned, completed) smart-charge dispatches; each window's value is `charge_in_kwh`."""
        return (parse_windows(self._attr(state, "smart_dispatches", "planned_dispatches"), ("charge_in_kwh",)),
                parse_windows(self._attr(state, "smart_dispatches", "completed_dispatches"), ("charge_in_kwh",)))

    def slot_price(self, state: StateFn, rates: list[Window], live: float | None,
                   now: datetime) -> tuple[list[Window], float | None]:
        """(rates, live price) as the smart slots have them; the supplier's own when the experiment is off, the slots
        can't be read, there aren't two rates to choose between, or the supplier has disagreed for too long."""
        raw = state("smart_dispatches")
        attrs = (raw or {}).get("attributes") or {}
        if not SLOT_PRICE or str((raw or {}).get("state")) not in ("on", "off") or "planned_dispatches" not in attrs:
            return rates, live
        paid = [w.value for w in rates if w.value]
        if not paid or max(paid) - min(paid) < 0.005:
            return rates, live
        cheap, dear = min(paid), max(paid)
        items = [d for key in ("planned_dispatches", "started_dispatches") for d in attrs.get(key) or []
                 if str((d or {}).get("source") or "").lower() not in BUMP_SOURCES]
        slots = parse_windows(items)
        zone = ZoneInfo(OFF_PEAK_ZONE)
        first, last = OFF_PEAK_HOURS
        started = now.replace(minute=0 if now.minute < 30 else 30, second=0, microsecond=0)
        state_of = str(((state("smart_state") or {}).get("state")) or "").upper()
        there = attrs.get("pe_smart_available", not state_of.endswith("NOT_AVAILABLE") and state_of != "")
        grace = bool(SLOT_GRACE_S and there and (now - started).total_seconds() < SLOT_GRACE_S
                     and any(s.start < started and s.end >= started for s in slots))
        out, ours = [], None
        for w in rates:
            if w.end <= now or w.value == 0:                       # past, or free: as published
                value = w.value
            else:
                hour = w.start.astimezone(zone).hour
                inside = hour >= first or hour < last or any(s.start < w.end and s.end > w.start for s in slots) \
                    or (grace and w.start <= now < w.end)
                value = cheap if inside else dear
            out.append(Window(w.start, w.end, value))
            if w.start <= now < w.end:
                ours = value
        if ours is None or live is None:
            return rates, live
        if abs(ours - live) < 0.005 or grace:                  # in the grace the supplier's price is behind too
            self.__class__._differ_since = None
            return out, ours
        since = self.__class__._differ_since = self.__class__._differ_since or now
        if (now - since).total_seconds() > SLOT_PRICE_CHECK_S:
            return rates, live
        return out, ours

    _differ_since: datetime | None = None

    def held_price(self, state: StateFn, rates: list[Window], live: float | None, now: datetime,
                   wait_s: float) -> tuple[list[Window], float | None]:
        """(rates, live price) with a cheap time that has just ended not yet believed: for `wait_s` from the start of
        a half-hour that follows a cheap one (a cheap rate, or a smart slot), that half-hour is still cheap."""
        started = now.replace(minute=0 if now.minute < 30 else 30, second=0, microsecond=0)
        paid = [w.value for w in rates if w.value]
        if (now - started).total_seconds() >= wait_s or not paid or max(paid) - min(paid) < 0.005:
            return rates, live
        cheap = min(paid)
        before = started - timedelta(seconds=1)
        attrs = (state("smart_dispatches") or {}).get("attributes") or {}
        items = [d for key in ("planned_dispatches", "started_dispatches") for d in attrs.get(key) or []
                 if str((d or {}).get("source") or "").lower() not in BUMP_SOURCES]
        was = any(w.start <= before < w.end and w.value == cheap for w in rates) \
            or any(s.start < started <= s.end for s in parse_windows(items))
        if not was:
            return rates, live
        out = [Window(w.start, w.end, cheap) if w.start <= now < w.end and w.value else w for w in rates]
        return out, cheap if live else live

    def read_offpeak(self, state: StateFn) -> bool | None:
        off = state("offpeak_now")
        return _is_on(off) if off else None

    def read_free_sessions(self, state: StateFn,
                           now: datetime | None = None) -> tuple[bool, datetime | None, datetime | None]:
        """(active now, session start, session end) for free-electricity sessions. The next-session sensors show one
        session at a time; the events list (when mapped) shows them all, so back-to-back sessions are joined into one
        run and the end is the end of the night, not of its first hour."""
        active = _is_on(state("free_power_active"))
        start = parse_time((state("free_power_next_start") or {}).get("state"))
        end = parse_time((state("free_power_next_end") or {}).get("state"))
        listed = parse_windows(self._attr(state, "free_power_events", "events"))
        if not listed:
            return active, start, end
        now = now or datetime.now(timezone.utc)
        if start and end:
            listed.append(Window(start, end))
        run = free_chain(listed, now)
        if run is None:
            return active, start, end
        return active or run.start <= now < run.end, run.start, run.end

    def free_windows(self, state: StateFn) -> tuple[Window, ...]:
        """Every free-electricity session the events list shows, including ones already over today."""
        return tuple(parse_windows(self._attr(state, "free_power_events", "events")))

    # --- the smart-charge request (which entities and values to write) -------------------

    @staticmethod
    def ready_by_options(state_all: dict | None) -> list[str]:
        """The ready-by times the entity offers (its `options` attribute), else the usual morning times."""
        return ((state_all or {}).get("attributes") or {}).get("options") or list(DEFAULT_READY_BY_OPTIONS)

    @staticmethod
    def ready_by_call(entity_id: str, value: str) -> tuple[str, dict]:
        """The service call that sets the car's ready-by time to `value` ("HH:MM")."""
        if entity_id.startswith("select."):
            return "select/select_option", {"entity_id": entity_id, "option": value}
        return "time/set_value", {"entity_id": entity_id, "time": f"{value}:00"}

    @staticmethod
    def charge_target_call(entity_id: str | None, current_state: Any) -> tuple[str, dict] | None:
        """The service call that puts the charge target back to 100%, or None if there is no such entity or it is
        already at 100."""
        if entity_id and str(current_state) not in ("100", "100.0"):
            return "number/set_value", {"entity_id": entity_id, "value": 100}
        return None

    # --- the TariffAdapter protocol (thin wrappers) --------------------------------------

    def _state_fn(self, ha: HomeAssistant) -> StateFn:
        if self.role_entity is None:
            raise RuntimeError("KrakenTariff needs a role_entity function to read through Home Assistant")

        def state(role: str) -> State | None:
            eid = self.role_entity(role)
            return ha.get_state(eid, attribute="all") if eid else None
        return state

    def import_rates(self, ha: HomeAssistant, now: datetime) -> list[Window]:
        return self.read_rates(self._state_fn(ha))

    def export_rate(self, ha: HomeAssistant, now: datetime) -> float | None:
        return self.read_export_rate(self._state_fn(ha))

    def dispatches(self, ha: HomeAssistant, now: datetime) -> list[Dispatch]:
        planned, _ = self.read_dispatches(self._state_fn(ha))
        return [Dispatch(w.start, w.end, abs(w.value) if w.value is not None else None) for w in planned]

    def grid_events(self, ha: HomeAssistant, now: datetime) -> list[GridEvent]:
        """Kraken's grid events come from the Axle adapter, not the tariff, so there are none here."""
        return []


register("tariff", "edf", lambda role_entity=None: KrakenTariff("edf", role_entity))
register("tariff", "octopus", lambda role_entity=None: KrakenTariff("octopus", role_entity))
