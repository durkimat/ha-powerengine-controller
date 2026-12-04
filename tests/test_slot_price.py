"""The slot price experiment (pe_core/adapters/kraken.py): one price worked out from the smart slots."""
from datetime import datetime, timedelta, timezone

import pytest

from pe_core.adapters import kraken
from pe_core.parsing import Window

DAY = datetime(2026, 12, 3, tzinfo=timezone.utc)


def rates():
    return [Window(DAY + timedelta(minutes=30 * i), DAY + timedelta(minutes=30 * (i + 1)),
                   0.0666 if i < 12 else 0.2884) for i in range(48)]


def states(planned, state="on"):
    return lambda role: {"state": state, "attributes": {"planned_dispatches": planned}}


def slot(a, b, source="SMART"):
    return {"start": (DAY + timedelta(hours=a)).isoformat(), "end": (DAY + timedelta(hours=b)).isoformat(),
            "source": source}


@pytest.fixture
def on(monkeypatch):
    monkeypatch.setattr(kraken, "SLOT_PRICE", 1)
    monkeypatch.setattr(kraken.KrakenTariff, "_differ_since", None)
    return kraken.KrakenTariff("edf")


def at(r, hour):
    return next(w.value for w in r if w.start <= DAY + timedelta(hours=hour) < w.end)


def test_off_by_default():
    r = rates()
    assert kraken.KrakenTariff("edf").slot_price(states([slot(14, 15)]), r, 0.2884, DAY + timedelta(hours=14)) == \
        (r, 0.2884)


def test_slots_and_off_peak_set_the_price_ahead_and_now(on):
    now = DAY + timedelta(hours=14, seconds=5)
    out, live = on.slot_price(states([slot(14, 15), slot(17, 18, "BOOST")]), rates(), 0.2884, now)
    assert live == 0.0666 and at(out, 14.5) == 0.0666 and at(out, 15) == 0.2884 and at(out, 17) == 0.2884
    assert at(out, 23.5) == 0.0666 and at(out, 3) == 0.0666


def test_the_suppliers_price_wins_after_two_minutes_of_disagreeing(on):
    now = DAY + timedelta(hours=14)
    s = states([slot(14, 15)])
    assert on.slot_price(s, rates(), 0.2884, now)[1] == 0.0666
    assert on.slot_price(s, rates(), 0.2884, now + timedelta(seconds=121))[1] == 0.2884
    assert on.slot_price(s, rates(), 0.0666, now + timedelta(seconds=130))[1] == 0.0666
    assert on.slot_price(s, rates(), 0.2884, now + timedelta(seconds=140))[1] == 0.0666


def test_unreadable_slots_leave_the_suppliers_figures(on):
    r = rates()
    assert on.slot_price(states([], "unavailable"), r, 0.2884, DAY) == (r, 0.2884)


def test_a_slot_that_ends_at_the_half_hour_is_given_a_grace_while_the_car_is_there(on, monkeypatch):
    monkeypatch.setattr(kraken, "SLOT_GRACE_S", 360)
    planned = [slot(14, 14.5)]

    def states_with(available):
        return lambda role: {"state": "off", "attributes": {"planned_dispatches": planned,
                                                            "pe_smart_available": available}}
    soon = DAY + timedelta(hours=14.5, seconds=100)
    assert on.slot_price(states_with(True), rates(), 0.2884, soon)[1] == 0.0666
    assert on.slot_price(states_with(False), rates(), 0.2884, soon)[1] == 0.2884
    assert on.slot_price(states_with(True), rates(), 0.2884, soon + timedelta(minutes=5))[1] == 0.2884
