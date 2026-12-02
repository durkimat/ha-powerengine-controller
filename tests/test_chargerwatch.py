"""Watching the car charger for faults that quietly stop smart charging (pe_core/chargerwatch.py)."""

from datetime import datetime, timedelta, timezone

from pe_core.chargerwatch import NOT_MAPPED, ChargerWatch, Facts, wasted_requests

T0 = datetime(2026, 11, 27, 18, 0, tzinfo=timezone.utc)
OPTIONS = ["Fast", "Eco", "Eco+", "Stopped"]
CAPABLE, UNSEEN = "SMART_CONTROL_CAPABLE", "SMART_CONTROL_NOT_AVAILABLE"


def facts(minute, **kw):
    base = dict(now=T0 + timedelta(minutes=minute), mode="Eco+", mode_options=OPTIONS, plug="EV Connected",
                plugged=True, smart_state=CAPABLE, busy=False, attempts=[], charger="Zappi", supplier="EDF")
    base.update(kw)
    return Facts(**base)


def run(w, minutes, **kw):
    return [(m, a.key) for m in minutes for a in w.step(facts(m, **kw))]


def test_a_healthy_full_car_says_nothing():
    w = ChargerWatch()
    for state in (CAPABLE, "SMART_CONTROL_IN_PROGRESS"):
        assert run(w, range(0, 600, 5), smart_state=state) == []
    assert run(w, range(600, 700, 5), plug="EV Disconnected", plugged=False, smart_state=UNSEEN) == []   # normal


def test_a_mode_other_than_eco_plus_is_said_once_after_ten_minutes_plugged_in_or_not():
    for kw in ({}, {"plugged": False, "plug": "EV Disconnected"}):
        w = ChargerWatch()
        assert run(w, range(0, 60), mode="Stopped", smart_state=UNSEEN, **kw) == [(10, "mode")]    # only the mode
    w = ChargerWatch()
    a = [x for m in range(0, 11) for x in w.step(facts(m, mode="Fast"))]
    assert "set to Fast" in a[0].text and "Eco+" in a[0].text


def test_it_is_said_again_only_after_it_has_cleared_and_come_back():
    w = ChargerWatch()
    assert run(w, range(0, 30), mode="Stopped") == [(10, "mode")]
    assert run(w, range(30, 40)) == []
    assert run(w, range(40, 60), mode="Stopped") == [(50, "mode")]


def test_a_grid_event_or_a_restore_in_progress_is_not_judged_and_unreadable_readings_change_nothing():
    w = ChargerWatch()
    assert run(w, range(0, 60), mode="Stopped", busy=True, smart_state=UNSEEN) == []
    w = ChargerWatch()
    assert run(w, range(0, 5), mode="Stopped") == []
    assert run(w, range(5, 8), mode="unavailable") == []                     # not taken as cleared
    assert run(w, range(8, 15), mode="Stopped") == [(10, "mode")]


def test_a_plugged_in_car_the_supplier_cannot_see_is_said_after_fifteen_minutes():
    w = ChargerWatch()
    assert run(w, range(0, 4), smart_state=UNSEEN) == []                     # the usual couple of minutes
    assert run(w, range(4, 6)) == []
    assert run(w, range(6, 40), smart_state=UNSEEN) == [(21, "unseen")]


def test_a_charger_that_stops_reporting_is_said_but_not_the_nightly_reconnect():
    w = ChargerWatch()
    assert run(w, range(0, 6), plug="unavailable", plugged=False) == []
    assert run(w, range(6, 10)) == []
    assert run(w, range(10, 40), plug=None, plugged=False) == [(25, "unreadable")]
    assert run(ChargerWatch(), range(0, 40), plug=NOT_MAPPED, plugged=False) == []


def request(minute, result="none", gained=0, lost=0, by="powerengine"):
    return {"time": (T0 + timedelta(minutes=minute)).isoformat(), "by": by, "result": result,
            "gained": gained, "lost": lost}


def test_three_requests_that_change_nothing_at_all_are_said():
    now = T0 + timedelta(minutes=200)
    three = [request(0), request(30), request(90)]
    assert wasted_requests(three, now) and not wasted_requests(three[:2], now)
    # 1 Dec: three requests that only moved slots about (2/2, 1/1, 1/1) are not this fault
    assert not wasted_requests([request(0, gained=2, lost=2), request(30, gained=1, lost=1),
                                request(90, gained=1, lost=1)], now)
    assert not wasted_requests(three + [request(100, "slots", gained=3)], now)
    assert wasted_requests(three + [request(100, None)], now)                # one still waiting is not counted
    assert not wasted_requests(three, now + timedelta(days=2))               # old news
    w = ChargerWatch()
    assert [a.key for a in w.step(facts(100, attempts=three))] == ["no_slots"]
    assert w.step(facts(101, attempts=three)) == []


def test_what_has_been_seen_survives_a_restart():
    w = ChargerWatch()
    run(w, range(0, 5), mode="Stopped")
    again = ChargerWatch(w.to_dict())
    assert run(again, range(5, 20), mode="Stopped") == [(10, "mode")]
    assert run(ChargerWatch(again.to_dict()), range(20, 40), mode="Stopped") == []


def test_a_standing_fault_is_a_health_warning_until_it_clears_and_survives_a_restart():
    w = ChargerWatch()
    assert w.findings() == []
    run(w, range(0, 11), mode="Stopped")
    (f,) = w.findings()
    assert f["level"] == "warning" and f["title"].endswith("(since 27 Nov 18:00)") and "Stopped" in f["detail"]
    assert ChargerWatch(w.to_dict()).findings() == w.findings()
    run(w, range(11, 20), mode="unavailable")                                   # can't tell: it stands
    assert len(w.findings()) == 1
    run(w, range(20, 22))                                                       # back on Eco+: gone
    assert w.findings() == []
    run(w, range(30, 45), mode="Stopped")
    assert w.findings()[0]["title"].endswith("18:30)")                          # a new one, so not still dismissed
