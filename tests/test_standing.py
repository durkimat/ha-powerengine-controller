from datetime import datetime

from pe_core import standing

NIGHT = {46, 47, *range(0, 12)}                      # 23:00 to 06:00


def test_window_over_midnight_is_one_slot_ending_before_it_starts():
    assert standing.slot_times(NIGHT) == [(23, 0, 6, 0)]


def test_window_inside_one_day_takes_one_slot_and_no_slot_refuses():
    assert standing.slot_times(set(range(2, 12))) == [(1, 0, 6, 0)]
    assert standing.slot_times(NIGHT, slots=0) is None


def test_not_one_run_or_empty_is_refused():
    assert standing.slot_times({2, 3, 10, 11}) is None
    assert standing.slot_times(set()) is None


def test_wanted_sets_charge_slots_closes_the_rest_and_never_the_button():
    keys = {f"{r}#{n}": f"x.{r}{n}" for n in (1, 2, 3) for r in (
        "timed_charge_start_hour", "timed_charge_start_minute", "timed_charge_end_hour", "timed_charge_end_minute",
        "timed_discharge_start_hour", "timed_update_button")}
    want = standing.wanted(NIGHT, keys, 100.0, "Self-Use")
    assert (want["timed_charge_start_hour#1"], want["timed_charge_end_hour#1"]) == (23, 6)
    assert want["timed_charge_start_hour#2"] == 0 and want["timed_charge_end_hour#2"] == 0
    assert want["timed_charge_end_hour#3"] == 0 and want["timed_discharge_start_hour#1"] == 0
    assert want["timed_charge_current"] == 100.0 and want["storage_mode"] == "Self-Use"
    assert not any("update_button" in k for k in want)


def test_in_window():
    assert standing.in_window(datetime(2026, 12, 11, 23, 30), NIGHT)
    assert standing.in_window(datetime(2026, 12, 12, 5, 59), NIGHT)
    assert not standing.in_window(datetime(2026, 12, 12, 6, 0), NIGHT)


def test_a_window_that_will_not_stick_is_written_twice_then_given_up_and_said_once():
    """12 Dec 2026: the inverter would not keep the storage mode, and it was written every ten minutes all day."""
    from datetime import datetime, timedelta

    from powerengine import PowerEngine

    from pe_core.control import Write

    class Engine(PowerEngine):
        def __init__(self):                                           # only what _standing_keep touches
            self.ran, self.logged, self.told, self.writes = [], [], [], [Write("storage_mode", "Self-Use", "select")]

        def _standing_window(self):
            return {46, 47, 0, 1}

        def _slot_map(self):
            return True

        def _slot_keys(self, slots):
            return {}

        def _inverter(self):
            return type("I", (), {"read": lambda _s, e: {}})()

        def _standing_writes(self, entities, have):
            return self.writes

        def _execute(self, writes, entities):
            self.ran.append(writes)

        def log(self, msg, **kw):
            self.logged.append(msg)

        def _notify(self, event, msg):
            self.told.append(msg)

    e, t = Engine(), datetime(2026, 12, 12, 9, 0)
    for n in range(8):
        e._standing_keep(t + timedelta(minutes=10 * n))
    assert len(e.ran) == 2 and len(e.told) == 1 and "storage mode" in e.told[0][2]
    e.writes = []                                                     # it reads right again: a later change is put back
    e._standing_keep(t + timedelta(minutes=90))
    e.writes = [Write("timed_charge_current", 100.0, "number")]
    e._standing_keep(t + timedelta(minutes=100))
    assert len(e.ran) == 3


def test_the_window_charges_at_the_configured_rate_not_a_measured_or_remote_control_one():
    from types import SimpleNamespace

    from powerengine import PowerEngine

    class Engine(PowerEngine):
        def __init__(self):
            self.cfg = SimpleNamespace(inputs={"battery_max_charge_power": {"value": 5200}})

        def _standing_window(self):
            return {0, 1}

        def _inverter(self):
            return SimpleNamespace(volts=52.0, charge_current_max=lambda: None,
                                   standing_writes=lambda e, h, w, cur: cur)

        def _control_params(self, readings=None):
            return SimpleNamespace(max_charge_kw=5.0)

        def _params(self, *a, **kw):
            return SimpleNamespace(max_charge_kw=4.8)

    assert Engine()._standing_writes({}, {}) == 100.0
