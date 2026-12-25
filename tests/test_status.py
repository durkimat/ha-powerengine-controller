from datetime import timedelta

from fixtures import AXLE_19_20, BST, CONFIG, NOW, STATES, S, get_state

from pe_core.modes import ModeDecision
from pe_core.readings import read
from pe_core.status import MAX_STATE_LEN, entity_states, pence, summary

PASSIVE = ModeDecision("passive", "passive", "Passive")


def test_passive_summary_reads_naturally():
    text = summary(read(CONFIG, get_state(), NOW), PASSIVE, BST)
    assert text.startswith("PASSIVE. Battery")
    assert "Battery 71%, discharging 1.0 kW" in text
    assert "exporting 0.2 kW" in text
    assert "Import 30.28p, 6.99p from 00:00; export 15p" in text
    assert "Next smart slot 21:00" in text


def test_unconfigured_summary_gives_reason():
    m = ModeDecision("unconfigured", "unconfigured", "2 required input(s) not ready: battery_soc, grid_power")
    assert summary(None, m) == "UNCONFIGURED. 2 required input(s) not ready: battery_soc, grid_power"


def test_events_in_summary():
    st = {**STATES, **AXLE_19_20}
    assert "Axle event at 19:00–20:00" in summary(read(CONFIG, get_state(st), NOW), PASSIVE, BST)


def test_entity_states_cover_every_state_entity():
    from pe_core.entities import STATE_ENTITIES
    out = entity_states(read(CONFIG, get_state(), NOW), PASSIVE, BST)
    # plus one dynamic sensor per configured solar plant (main, garage), not in the static STATE_ENTITIES list
    assert ({e.key for e in STATE_ENTITIES} - {"state_decision", "state_activity", "state_control_method",
                                              "state_status", "state_override", "state_engine"}
            | {"state_solar_main_power", "state_solar_garage_power"}) == set(out)
    assert out["state_import_rate"][1]["pence"] == 30.28
    assert out["state_ev"][0] == "Plugged in"
    assert out["state_smart_charge"][0] == "Slot planned"
    assert out["state_smart_charge"][1]["detail"] == "from 21:00"
    assert all(len(str(state)) <= MAX_STATE_LEN for state, _ in out.values())


def test_pence_formatting():
    assert pence(0.15) == "15p" and pence(0.069930) == "6.99p"


def test_decision_leads_the_summary():
    from pe_core.config import parse_config
    from pe_core.decide import decide
    r = read(CONFIG, get_state(), NOW)
    d = decide(r, parse_config({}))
    text = summary(r, PASSIVE, BST, d)
    assert text.startswith("PASSIVE. Would self-use: nothing better to do at 30.28p")
    out = entity_states(r, PASSIVE, BST, d, since="17:50")
    assert out["state_decision"][0] == "self_use" and out["state_decision"][1]["since"] == "17:50"


def test_an_event_on_a_later_day_says_which_day():
    from datetime import timedelta

    from pe_core.status import _on, _tile
    now = NOW.astimezone(BST).replace(hour=12, minute=0)
    today, tomorrow = now.replace(hour=18), now.replace(hour=8) + timedelta(days=1)
    later = now.replace(hour=8) + timedelta(days=9)
    day = f"{later.day} {later:%b}"
    assert _tile(today, now, BST, "From") == "From 18:00"
    assert _tile(tomorrow, now, BST, "From") == "Tomorrow 08:00"
    assert _tile(later, now, BST, "Event at") == f"{day}, 08:00"
    assert (_on(today, now, BST), _on(tomorrow, now, BST), _on(later, now, BST)) == ("", " tomorrow", f" on {day}")


def test_the_free_power_tile_says_what_the_switches_run_for_free_power_are_doing():
    from pe_core.status import free_loads_detail
    assert free_loads_detail([("Immersion heater", "on")]) == "Immersion heater on"
    both = free_loads_detail([("Immersion heater", "off"), ("Towel rail", "on")])
    assert both == "Immersion heater off, Towel rail on"
    assert free_loads_detail([("Immersion heater", "unavailable")]) == "Immersion heater not reporting"
    assert free_loads_detail(None) == "" and free_loads_detail([]) == ""
    now = NOW
    st = {**STATES, "binary_sensor.free_now": S("on"), "sensor.free_start": S((now - timedelta(hours=1)).isoformat()),
          "sensor.free_end": S((now + timedelta(hours=1)).isoformat())}
    r = read(CONFIG, get_state(st), now)
    loads = [("Immersion heater", "on")]
    on = entity_states(r, PASSIVE, BST, None, None, loads)["state_free_power"]
    assert on[0] == "Free power now" and on[1]["detail"] == "Immersion heater on"
    ends = (now + timedelta(hours=1)).astimezone(BST).strftime("%H:%M")
    none = entity_states(r, PASSIVE, BST, None, None, None)["state_free_power"][1]       # no switches listed
    assert none["detail"] == f"until {ends}"
    later = read(CONFIG, get_state(STATES), NOW)                                                       # no session now
    assert "detail" not in entity_states(later, PASSIVE, BST, None, None, loads)["state_free_power"][1]


def test_the_import_rate_reads_nothing_while_power_is_free():
    end = NOW + timedelta(hours=1)
    st = {**STATES, "binary_sensor.free_now": S("on"), "sensor.free_start": S((NOW - timedelta(hours=1)).isoformat()),
          "sensor.free_end": S(end.isoformat())}
    state, attrs = entity_states(read(CONFIG, get_state(st), NOW), PASSIVE, BST)["state_import_rate"]
    assert state == 0 and attrs["pence"] == 0 and attrs["free"] is True
    assert attrs["until"] == end.astimezone(BST).strftime("%H:%M")
    paid = entity_states(read(CONFIG, get_state(), NOW), PASSIVE, BST)["state_import_rate"][1]
    assert paid["pence"] == 30.28 and "free" not in paid
