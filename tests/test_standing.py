from datetime import datetime

from pe_core import standing

NIGHT = {46, 47, *range(0, 12)}                      # 23:00 to 06:00


def test_window_over_midnight_takes_two_slots():
    assert standing.slot_times(NIGHT) == [(23, 0, 23, 59), (0, 0, 6, 0)]


def test_window_inside_one_day_takes_one_slot_and_too_few_slots_refuse():
    assert standing.slot_times(set(range(2, 12))) == [(1, 0, 6, 0)]
    assert standing.slot_times(NIGHT, slots=1) is None


def test_not_one_run_or_empty_is_refused():
    assert standing.slot_times({2, 3, 10, 11}) is None
    assert standing.slot_times(set()) is None


def test_wanted_sets_charge_slots_closes_the_rest_and_never_the_button():
    keys = {f"{r}#{n}": f"x.{r}{n}" for n in (1, 2, 3) for r in (
        "timed_charge_start_hour", "timed_charge_start_minute", "timed_charge_end_hour", "timed_charge_end_minute",
        "timed_discharge_start_hour", "timed_update_button")}
    want = standing.wanted(NIGHT, keys, 100.0, "Self-Use")
    assert want["timed_charge_start_hour#1"] == 23 and want["timed_charge_end_minute#1"] == 59
    assert want["timed_charge_start_hour#2"] == 0 and want["timed_charge_end_hour#2"] == 6
    assert want["timed_charge_end_hour#3"] == 0 and want["timed_discharge_start_hour#1"] == 0
    assert want["timed_charge_current"] == 100.0 and want["storage_mode"] == "Self-Use"
    assert not any("update_button" in k for k in want)


def test_in_window():
    assert standing.in_window(datetime(2026, 12, 11, 23, 30), NIGHT)
    assert standing.in_window(datetime(2026, 12, 12, 5, 59), NIGHT)
    assert not standing.in_window(datetime(2026, 12, 12, 6, 0), NIGHT)
