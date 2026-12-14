"""Engine v2, the whole step with the real forecast and values: the car at a cheap rate.

30 Nov 2026, 19:59: the car started, then a smart slot made the live price 6.66p half a minute before the published
rates showed it. The battery, at 14%, held for as long as the plan still had 28.84p."""

from datetime import timedelta

from test_engine_v2_observe import T0, inp

from pe_core.engine_v2.engine import EngineV2
from pe_core.engine_v2.settings import V2Settings
from pe_core.engine_v2.types import CHARGE, EXPORT, HOLD

SETTINGS = V2Settings(charge_max_import_p=15.0)
DEAR, CHEAP = 0.2884, 0.0666


def step(eng, sec, price, car=True, soc=14.0):
    return eng.step(inp(T0 + timedelta(seconds=sec), import_rate=price, battery_soc=soc,
                        ev_plug="Charging" if car else "Connected", ev_power=7000.0 if car else 0.0))


def dear_rates():
    return inp(T0).readings.rates                        # the published rates stay dear throughout


def test_the_battery_stops_feeding_the_car_on_the_first_reading_and_charges_on_the_first_cheap_one():
    assert all(w.value > 0.15 for w in dear_rates())
    eng = EngineV2(SETTINGS)
    step(eng, 100, DEAR, car=False)
    out = step(eng, 110, DEAR)
    assert out.mode.mode == HOLD and out.decision.rule == "v2_car" and "above your highest price" in out.mode.why
    out = step(eng, 120, CHEAP)
    assert out.mode.mode == CHARGE and out.decision.rule == "v2_car" and out.revalued
    assert "Waiting for new prices" not in out.mode.why
    assert not step(eng, 130, CHEAP).revalued             # asked once, not every tick


def test_it_holds_only_once_the_highest_grid_charge_is_reached():
    s = V2Settings(charge_max_import_p=15.0, charge_ceiling_soc=80)
    assert step(EngineV2(s), 100, CHEAP, soc=60.0).mode.mode == CHARGE
    out = step(EngineV2(s), 100, CHEAP, soc=80.0)
    assert out.mode.mode == HOLD and out.decision.rule == "v2_car" and "80%" in out.mode.why


def test_a_car_that_starts_during_a_sale_does_not_flip_the_battery():
    """14 Dec 2026: the car, on spare power only, started about 50 s after each sale began and paused about 45 s after
    the battery turned to charging: 15 changes in 15 minutes."""
    eng = EngineV2(V2Settings(charge_max_import_p=15.0, arbitrage=True, swing=True))
    assert step(eng, 100, CHEAP, car=False, soc=96.0).mode.mode == EXPORT
    modes = [step(eng, 100 + 60 * i, CHEAP, car=i % 2 == 1, soc=90.0).mode.mode for i in range(1, 7)]
    assert modes == [EXPORT] * 6
    down = [step(eng, 500 + 60 * i, CHEAP, soc=14.0).mode.mode for i in range(60)]   # the reading falls, filtered
    turn = down.index(CHARGE)                                            # the bottom: charge, and stay charging
    assert down[:turn] == [EXPORT] * turn and down[turn:] == [CHARGE] * (60 - turn)
    assert [step(eng, 4100 + 60 * i, CHEAP, car=i % 2 == 0, soc=30.0).mode.mode for i in range(4)] == [CHARGE] * 4
