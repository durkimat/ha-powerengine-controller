"""Cheap time swings between a top and a bottom (the `swing` setting)."""

from dataclasses import replace
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace as NS

from pe_core.engine_v2.execute import Executor
from pe_core.engine_v2.settings import V2Settings
from pe_core.engine_v2.types import CHARGE, EXPORT, HOLD, SELF_USE, Limits

T = datetime(2026, 12, 13, 14, 30, tzinfo=timezone.utc)      # half way down the day's line: bottom 55
FACTS = NS(max_charge_kw=5.0, max_discharge_kw=5.0, eta_charge=0.88, eta_discharge=0.88, capacity_kwh=18.0)
LIM = Limits(allowed=frozenset({CHARGE, EXPORT, HOLD, SELF_USE}))
ON = V2Settings(arbitrage=True, swing=True)


def _pick(ex, level, when=T, price=6.66, lim=LIM, free=False):
    vr = NS(forecast=NS(segments=[NS(start=when, end=when + timedelta(hours=1), free=free)]))
    pick = ex._swing(when, lim, NS(import_p=price, export_p=15.0), vr, level, FACTS)
    if pick is not None:
        ex.mode = pick.mode
    return None if pick is None else pick.mode


def test_off_by_default():
    assert not V2Settings().swing and V2Settings().price_wait_s == 0


def test_turns_only_at_the_top_and_the_bottom():
    ex = Executor(ON)
    assert [_pick(ex, x) for x in (70, 90, 96, 80, 56, 55, 70, 90, 96)] == [
        CHARGE, CHARGE, EXPORT, EXPORT, EXPORT, CHARGE, CHARGE, CHARGE, EXPORT]


def test_left_to_the_plan_when_selling_does_not_pay_or_the_power_is_free():
    assert _pick(Executor(ON), 70, price=28.8) is None
    assert _pick(Executor(ON), 70, price=0.0, free=True) is None
    assert _pick(Executor(replace(ON, arbitrage=False)), 70) is None


def test_a_short_price_rise_does_not_count():
    ex = Executor(ON)
    assert _pick(ex, 70) == CHARGE
    assert _pick(ex, 70, T + timedelta(minutes=5), price=28.8) == CHARGE
    assert _pick(ex, 70, T + timedelta(minutes=7), price=28.8) is None


def test_the_car_only_charges():
    car = Limits(allowed=frozenset({CHARGE, HOLD}))
    assert _pick(Executor(ON), 70, lim=car) == CHARGE
    assert _pick(Executor(ON), 96, lim=car) is None


def test_every_sale_is_at_least_the_minimum():
    ex = Executor(replace(ON, swing_start_soc=92, swing_end_soc=92))
    assert [_pick(ex, x) for x in (90, 96, 90, 82, 81, 90)] == [CHARGE, EXPORT, EXPORT, EXPORT, CHARGE, CHARGE]


def test_full_for_the_morning():
    def at(hh, mm, level):
        return _pick(ex, level, datetime(2026, 12, 14, hh, mm, tzinfo=timezone.utc))

    ex = Executor(ON)
    assert at(3, 0, 96) == EXPORT
    assert at(4, 30, 63) == CHARGE            # 1.5 h left, 33 points to fill: turn now
    assert at(5, 45, 96) == CHARGE            # full with a quarter of an hour left: no tiny sale


def test_the_state_is_kept_over_a_restart():
    ex = Executor(ON)
    assert _pick(ex, 96) == EXPORT
    assert _pick(Executor(ON, ex.state()), 80) == EXPORT
