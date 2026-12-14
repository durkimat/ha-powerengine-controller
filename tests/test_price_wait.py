"""A cheap time that ends at a half-hour is believed only after `price_wait_s`."""

from datetime import datetime, timedelta, timezone

from pe_core.adapters.kraken import KrakenTariff
from pe_core.parsing import Window

T = datetime(2026, 12, 13, 7, 0, tzinfo=timezone.utc)
HALF = timedelta(minutes=30)
RATES = [Window(T - HALF, T, 0.0666), Window(T, T + HALF, 0.28841), Window(T + HALF, T + 2 * HALF, 0.28841)]


def _held(after, rates=RATES, attrs=None, wait=150, live=0.28841):
    return KrakenTariff().held_price(lambda role: {"attributes": attrs or {}}, rates, live, T + after, wait)


def test_waits_then_believes():
    rates, live = _held(timedelta(seconds=7))
    assert live == 0.0666 and [w.value for w in rates] == [0.0666, 0.0666, 0.28841]
    assert _held(timedelta(seconds=150))[1] == 0.28841
    assert _held(timedelta(minutes=31))[1] == 0.28841          # the half-hour before was not cheap


def test_a_slot_that_ended_counts_as_cheap_before():
    dear = [Window(T - HALF, T + HALF, 0.28841), Window(T + HALF, T + 2 * HALF, 0.0666)]
    slot = {"planned_dispatches": [{"start": (T - HALF).isoformat(), "end": T.isoformat()}]}
    assert _held(timedelta(seconds=7), dear, slot)[1] == 0.0666
    assert _held(timedelta(seconds=7), dear)[1] == 0.28841
    slot["planned_dispatches"][0]["source"] = "bump-charge"
    assert _held(timedelta(seconds=7), dear, slot)[1] == 0.28841


def test_no_wait_set():
    assert _held(timedelta(seconds=7), wait=0)[1] == 0.28841
