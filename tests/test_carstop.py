"""Stopping the car charger during a grid event, and putting its mode back (pe_core/carstop.py)."""

from datetime import datetime, timedelta, timezone

from pe_core.carstop import CarStop
from pe_core.config import FEATURE_DEFAULTS, parse_config

T0 = datetime(2026, 10, 6, 18, 30, tzinfo=timezone.utc)
OPTIONS = ["Fast", "Eco", "Eco+", "Stopped"]


def at(minutes):
    return T0 + timedelta(minutes=minutes)


def test_the_setting_is_on_by_default():
    assert FEATURE_DEFAULTS["grid_event_stop_car"] is True
    assert parse_config({}).features.get("grid_event_stop_car", True) is True
    assert parse_config({"features": {"grid_event_stop_car": False}}).features["grid_event_stop_car"] is False


def test_stops_the_charger_at_the_start_and_restores_the_mode_at_the_end():
    cs = CarStop()
    assert cs.step(at(-5), False, "Eco+", OPTIONS) is None            # nothing going on
    a = cs.step(at(0), True, "Eco+", OPTIONS)
    assert a.option == "Stopped" and cs.held and cs.previous == "Eco+"
    assert cs.step(at(1), True, "Stopped", OPTIONS) is None            # already stopped: no more writes
    assert cs.step(at(30), True, "Stopped", OPTIONS) is None
    b = cs.step(at(60), False, "Stopped", OPTIONS)                     # the event is over
    assert b.option == "Eco+" and cs.held and cs.note == "restoring"   # sent, not yet taken on trust
    assert cs.step(at(61), False, "Eco+", OPTIONS) is None and cs.held
    assert cs.step(at(64), False, "Eco+", OPTIONS) is None
    assert not cs.held and cs.note == "restored" and cs.mode_before == "Eco+"
    assert cs.step(at(70), False, "Stopped", OPTIONS) is None          # confirmed: a later change is not ours


def test_restores_the_mode_it_found_not_always_eco_plus():
    cs = CarStop()
    cs.step(at(0), True, "Fast", OPTIONS)
    assert cs.step(at(60), False, "Stopped", OPTIONS).option == "Fast"


def test_a_charger_already_stopped_is_left_alone():
    cs = CarStop()
    assert cs.step(at(0), True, "Stopped", OPTIONS) is None and not cs.held
    assert cs.step(at(60), False, "Stopped", OPTIONS) is None          # and it is not 'restored' to anything


def test_a_mode_changed_by_someone_else_during_the_event_is_not_overwritten_at_the_end():
    cs = CarStop()
    cs.step(at(0), True, "Eco+", OPTIONS)
    assert cs.step(at(50), False, "Fast", OPTIONS) is None             # you set Fast yourself: it stands
    assert not cs.held


def test_keeps_stopping_again_for_the_whole_event_but_not_more_often_than_every_two_minutes():
    cs = CarStop()
    cs.step(at(0), True, "Eco+", OPTIONS)
    assert cs.step(at(1), True, "Eco+", OPTIONS) is None               # too soon after the last write
    for minute in range(3, 60, 3):                                     # set back again and again for the hour
        assert cs.step(at(minute), True, "Eco+", OPTIONS).option == "Stopped", minute
    assert cs.step(at(60), False, "Stopped", OPTIONS).option == "Eco+"   # and it is put back at the end


def test_an_unreadable_mode_changes_nothing_and_stays_held():
    cs = CarStop()
    assert cs.step(at(0), True, None, OPTIONS) is None and not cs.held
    cs.step(at(1), True, "Eco+", OPTIONS)
    assert cs.step(at(60), False, "unavailable", OPTIONS) is None and cs.held       # try again once it reads
    assert cs.step(at(61), False, "Stopped", OPTIONS).option == "Eco+"


def test_restores_when_the_setting_or_active_mode_goes_away_mid_event():
    cs = CarStop()
    cs.step(at(0), True, "Eco+", OPTIONS)
    assert cs.step(at(10), False, "Stopped", OPTIONS).option == "Eco+"  # want_stop False covers both


def test_survives_a_restart_in_the_middle_of_an_event():
    cs = CarStop()
    cs.step(at(0), True, "Eco", OPTIONS)
    again = CarStop.from_dict(cs.to_dict())
    assert again.held and again.step(at(61), False, "Stopped", OPTIONS).option == "Eco"
    assert not CarStop.from_dict(None).held and not CarStop.from_dict({"held": "x", "previous": 3}).previous


def ended(minutes=60):
    cs = CarStop()
    cs.step(at(0), True, "Eco+", OPTIONS)
    assert cs.step(at(minutes), False, "Stopped", OPTIONS).option == "Eco+"
    return cs


def test_a_restore_that_does_not_stick_is_sent_again():
    # 27 Nov 2026 16:00:28: Eco+ sent; a second later the charger read Stopped, and stayed so for three days
    cs = ended()
    assert cs.step(at(60.01), False, "Eco+", OPTIONS) is None
    assert cs.step(at(60.02), False, "Stopped", OPTIONS) is None       # not again within two minutes
    a = cs.step(at(62), False, "Stopped", OPTIONS)
    assert a.option == "Eco+" and "again (1 of 5)" in a.text and cs.held
    assert cs.step(at(63), False, "Eco+", OPTIONS) is None
    assert cs.step(at(66), False, "Eco+", OPTIONS) is None and cs.note == "restored" and not cs.held


def test_the_mode_must_read_right_for_three_minutes_running():
    cs = ended()
    cs.step(at(61), False, "Eco+", OPTIONS)
    cs.step(at(63), False, "Stopped", OPTIONS)                         # flips back: the three minutes start again
    cs.step(at(64), False, "Eco+", OPTIONS)
    assert cs.step(at(66), False, "Eco+", OPTIONS) is None and cs.held


def test_a_restore_that_never_works_is_given_up_on_and_said_so():
    cs = ended()
    sends = [m for m in range(61, 90) if cs.step(at(m), False, "Stopped", OPTIONS) is not None]
    assert len(sends) == 5 and all(b - a >= 2 for a, b in zip(sends, sends[1:], strict=False))
    assert cs.note == "restore_failed" and not cs.held and cs.mode_before == "Eco+"


def test_a_charger_that_cannot_be_read_after_the_event_is_given_up_on_after_half_an_hour():
    cs = ended()
    assert cs.step(at(70), False, "unavailable", OPTIONS) is None and cs.held
    assert cs.step(at(91), False, "unavailable", OPTIONS) is None
    assert cs.note == "restore_failed" and not cs.held


def test_a_mode_reading_right_at_the_end_is_still_watched():
    cs = CarStop()
    cs.step(at(0), True, "Eco+", OPTIONS)
    assert cs.step(at(60), False, "Eco+", OPTIONS) is None and cs.held
    assert cs.step(at(60.1), False, "Stopped", OPTIONS).option == "Eco+"


def test_another_mode_chosen_while_the_restore_is_watched_stands():
    cs = ended()
    assert cs.step(at(61), False, "Fast", OPTIONS) is None and not cs.held and cs.note == "user_changed"


def test_a_new_event_during_the_watch_stops_the_charger_and_keeps_the_mode_to_restore():
    cs = ended()
    cs.step(at(61), False, "Eco+", OPTIONS)
    assert cs.step(at(63), True, "Eco+", OPTIONS).option == "Stopped" and cs.restore is None
    assert cs.previous == "Eco+"


def test_a_restore_being_watched_survives_a_restart():
    again = CarStop.from_dict(ended().to_dict())
    assert again.held and again.step(at(62), False, "Stopped", OPTIONS).option == "Eco+"


def test_uses_the_chargers_own_spelling_and_a_fallback():
    cs = CarStop()
    assert cs.step(at(0), True, "ECO+", ["fast", "eco", "eco+", "STOPPED"]).option == "STOPPED"
    assert cs.step(at(60), False, "STOPPED", ["fast", "eco", "eco+", "STOPPED"]).option == "eco+"
    odd = CarStop(True, "Solar only")                                  # a mode the charger no longer offers
    assert odd.step(at(0), False, "Stopped", OPTIONS).option == "Eco+"


# --- the app's use of it ------------------------------------------------------------------

def _app(monkeypatch, tmp_path, features=None, mode="active", ev_mode="Eco+", entity="select.zappi_charge_mode"):
    import sys
    import types

    from pe_core.readings import Readings
    sys.modules.pop("powerengine", None)
    import powerengine
    a = powerengine.PowerEngine.__new__(powerengine.PowerEngine)
    a.cfg = parse_config({"inputs": {"ev_charge_mode": {"entity": entity}}, "features": features or {}})
    a._demo = None
    a.mode = types.SimpleNamespace(effective=mode)
    a._save_path = lambda: str(tmp_path / "config.yaml")
    a._test_running = lambda: False
    a.calls, a.logs = [], []
    a.call_service = lambda svc, **kw: a.calls.append((svc, kw))
    a.log = lambda msg, **kw: a.logs.append(msg)
    a.get_state = lambda eid, attribute=None: OPTIONS if attribute == "options" else None
    a.readings = lambda active, mode_text: Readings(now=T0, axle_active=active, ev_mode=mode_text)
    return a


def test_app_stops_and_restores_the_charger_and_keeps_it_across_a_restart(monkeypatch, tmp_path):
    a = _app(monkeypatch, tmp_path)
    a._car_stop_step(a.readings(False, "Eco+"))
    assert a.calls == []                                               # no event: nothing touched
    a._car_stop_step(a.readings(True, "Eco+"))
    assert a.calls == [("select/select_option", {"entity_id": "select.zappi_charge_mode", "option": "Stopped"}),
                       ("logbook/log", {"name": "PowerEngine", "message": a.calls[1][1]["message"]})]
    a.calls.clear()
    a._car_stop_step(a.readings(True, "Stopped"))
    assert a.calls == []                                               # already stopped: no repeat writes
    a._car_stop = None                                                 # the app restarts mid-event...
    a._car_stop_step(a.readings(False, "Stopped"))                     # ...and the event ends
    assert a.calls[0] == ("select/select_option", {"entity_id": "select.zappi_charge_mode", "option": "Eco+"})
    a.calls.clear()
    a._car_stop = None
    a._car_stop_step(a.readings(False, "Eco+"))
    assert a.calls == []                                               # nothing left to undo


def test_app_leaves_the_charger_alone_when_it_should(monkeypatch, tmp_path):
    for kw in ({"features": {"grid_event_stop_car": False}}, {"features": {"axle": False}}, {"mode": "passive"},
               {"entity": "sensor.zappi_charge_mode"}):
        a = _app(monkeypatch, tmp_path, **kw)
        a._car_stop_step(a.readings(True, "Eco+"))
        assert a.calls == [], kw


def test_app_says_so_when_the_charger_cannot_be_put_back(monkeypatch, tmp_path):
    a = _app(monkeypatch, tmp_path)
    said, logged = [], []
    a._deliver = lambda msg, now=None: said.append(msg) or True
    a._logbook = lambda text: logged.append(text)
    run = {"start": at(0).isoformat(), "end": at(60).isoformat(), "done": False}
    a._run = run
    a._save_event_run = lambda: None

    def step(minute, active, mode_text):
        r = a.readings(active, mode_text)
        r.now = at(minute)
        if active:
            r.axle_start, r.axle_end = at(0), at(60)
        a._car_stop_step(r)

    step(0, True, "Eco+")
    step(60, False, "Stopped")                             # the readings no longer show the event
    assert run["car"] == "restoring" and said == []
    for minute in range(61, 80):
        step(minute, False, "Stopped")
    assert run["car"] == "restore_failed" and run["car_mode"] == "Eco+"
    assert [m.kind for m in said] == ["health"] and "check its charge mode" in said[0].text
    sends = [kw["option"] for svc, kw in a.calls if svc == "select/select_option"]
    assert sends == ["Stopped"] + ["Eco+"] * 6             # the stop, the restore and five more
