"""The inverter's six-slot layout with its slots switched on and off (newer firmware, SolaX Modbus "Solis FB00")."""

from pe_core.adapters.defined import DefinedInverter
from pe_core.adapters.definition import load_definition

ROLES = {f"timed_charge_{p}": f"number.solis_timed_charge_{p}s" for p in ("start_hour", "start_minute", "end_hour",
                                                                          "end_minute")}
ROLES.update(timed_charge_current="number.solis_timed_charge_current", storage_mode="select.solis_mode",
             timed_update_button="button.solis_update_charge_discharge_times")


class HA:
    def __init__(self):
        self.states = {e: "0" for e in ROLES.values()}
        self.states.pop("button.solis_update_charge_discharge_times")       # the new plugin has no such button
        self.states["select.solis_mode"] = "Self-Use"
        self.states["number.solis_timed_charge_discharge_on_off"] = "0"
        self.states["number.solis_timed_charge_soc"] = "20"
        self.states["number.solis_timed_charge_soc_2"] = "20"
        self.states["button.solis_update_charge_times"] = "unknown"
        self.states["button.solis_update_charge_times_2"] = "unknown"

    def get_state(self, entity_id=None, attribute=None):
        if entity_id is None:
            return dict(self.states)
        return None if attribute else self.states.get(entity_id)


def make(ha):
    return DefinedInverter(load_definition("solis"), ha, ROLES.get, 52.0)


def held(inv, ha):
    from datetime import datetime, timezone
    slots, _ = inv.slot_map(datetime(2026, 12, 13, tzinfo=timezone.utc))
    keys = inv.slot_keys(slots)
    return keys, inv.read(keys)


NIGHT = {46, 47, *range(12)}                        # 23:00 to 06:00


def test_the_standing_window_sets_slot_one_and_switches_it_on_last_and_settles():
    ha = HA()
    inv = make(ha)
    keys, have = held(inv, ha)
    assert not inv.plans_windows and inv.slot_count == 6
    writes = inv.standing_writes(keys, have, NIGHT, 100.0)
    done = {w.role: w.value for w in writes}
    assert done["timed_charge_start_hour#1"] == 23 and done["timed_charge_end_hour#1"] == 6
    assert done["timed_charge_current#1"] == 100.0 and done["timed_charge_soc#1"] == 100.0
    assert [w.role for w in writes][-2:] == ["timed_slot_mask#1", "timed_charge_button#1"] and writes[-2].value == 1
    assert "storage_mode" not in done                                      # plain Self-Use already
    assert keys["timed_charge_button#1"] == "button.solis_update_charge_times"
    assert inv.service_for(writes[-2]) == ("number/set_value", {"value": 1})
    for w in writes:
        if w.kind != "button":
            ha.states[keys[w.role]] = str(w.value)
    assert inv.standing_writes(keys, inv.read(keys), NIGHT, 100.0) == []


def test_closing_the_windows_is_one_write_and_only_when_something_is_on():
    ha = HA()
    ha.states["number.solis_timed_charge_discharge_on_off"] = "513"            # charge slot 1 and discharge slot 4
    inv = make(ha)
    keys, have = held(inv, ha)
    assert [(w.role, w.value) for w in inv.release_slots(keys, have)] == [("timed_slot_mask#1", 0)]
    assert inv.release_slots(keys, dict(have, **{"timed_slot_mask#1": "0"})) == []
    assert inv.test_roles() == ["storage_mode"]


def test_the_old_layout_is_kept_while_its_button_reads_and_the_last_answer_stands_when_nothing_does():
    ha = HA()
    ha.states = {e: "0" for e in ROLES.values()}
    inv = make(ha)
    assert inv.plans_windows and inv.slot_count == 3 and not inv._uses_switches()
    new = make(HA())
    assert new._uses_switches()
    new.ha.states["number.solis_timed_charge_discharge_on_off"] = "unavailable"     # the link is down
    assert new._uses_switches()


def test_a_number_written_as_100_point_0_is_confirmed_by_100():
    """13 Dec 2026: the slot's target level read back "100" for a written 100.0, so it was warned about and re-sent."""
    inv = make(HA())
    assert inv._read_back("100", 100.0) and inv._read_back("100.0", 100) and not inv._read_back("99", 100.0)
    assert not inv._read_back("unavailable", 100.0)


def test_the_old_update_button_is_not_reported_missing_once_the_new_entities_are_there():
    assert make(HA()).unused_roles() == {"timed_update_button"}
    old = HA()
    old.states = {e: "0" for e in ROLES.values()}
    assert make(old).unused_roles() == set()
