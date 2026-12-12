from datetime import datetime, timedelta, timezone

from pe_core.frozen import FrozenWatch

T0 = datetime(2026, 12, 9, 10, 50, tzinfo=timezone.utc)


def feed(w, minute, **vals):
    return w.observe(T0 + timedelta(minutes=minute), vals)


def test_a_live_house_is_never_frozen():
    w = FrozenWatch()
    for m in range(0, 30):
        assert feed(w, m, house_load_power=2400 + m, grid_power=100, battery_power=-2300) == {}


def test_every_reading_still_for_ten_minutes_is_frozen_and_naming_them_all():
    w = FrozenWatch()
    assert feed(w, 0, house_load_power=2431, grid_power=15, battery_power=-2400) == {}
    assert feed(w, 9, house_load_power=2431, grid_power=15, battery_power=-2400) == {}
    out = feed(w, 10, house_load_power=2431, grid_power=15, battery_power=-2400)
    assert set(out) == {"house_load_power", "grid_power", "battery_power"}
    assert out["grid_power"] >= timedelta(minutes=10)


def test_one_reading_still_moving_means_the_link_is_alive():
    w = FrozenWatch()
    for m in range(0, 15):
        assert feed(w, m, house_load_power=2431, grid_power=15, battery_power=-2400 - m) == {}


def test_an_idle_zero_house_load_is_not_frozen_and_unreadable_values_start_again():
    w = FrozenWatch()
    assert feed(w, 0, house_load_power=0, grid_power=0) == {} and feed(w, 20, house_load_power=0, grid_power=0) == {}
    w = FrozenWatch()
    feed(w, 0, house_load_power=2431, grid_power=15)
    feed(w, 8, house_load_power=None, grid_power=None)                 # unavailable (HA restarting): forget
    assert feed(w, 11, house_load_power=2431, grid_power=15) == {}
    assert feed(w, 21, house_load_power=2431, grid_power=15) != {}
