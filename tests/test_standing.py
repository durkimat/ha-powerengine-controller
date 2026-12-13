from datetime import datetime, timedelta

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


def test_a_full_charge_is_left_to_the_window_while_it_charges():
    w, t = standing.SlotWatch(), datetime(2026, 12, 13, 23, 0)
    assert w.step(t, True, True, 40, 0) == "slot"
    for m in range(1, 30):
        assert w.step(t + timedelta(minutes=m), True, True, 40 + m, -5000) == "slot"


def test_a_window_that_does_not_charge_hands_over_once_until_the_next_night():
    w, t = standing.SlotWatch(), datetime(2026, 12, 13, 23, 0)
    got = [w.step(t + timedelta(minutes=m), True, True, 40, 0) for m in range(6)]
    assert got == ["slot", "slot", "slot", "failed", "ram", "ram"]
    assert w.step(t + timedelta(minutes=10), True, False, 40, 0) == "ram"
    assert w.step(t + timedelta(minutes=11), True, True, 40, 0) == "ram"          # still this night
    assert w.step(t + timedelta(hours=8), False, False, 40, 0) == "ram"
    assert w.step(t + timedelta(days=1), True, True, 40, 0) == "slot"


def test_it_stopping_part_way_hands_over_and_a_tapering_battery_does_not():
    w, t = standing.SlotWatch(), datetime(2026, 12, 14, 1, 0)
    w.step(t, True, True, 60, 0)
    w.step(t + timedelta(minutes=1), True, True, 61, -5000)
    got = [w.step(t + timedelta(minutes=m), True, True, 61, None) for m in (2, 3, 4, 5)]
    assert got == ["slot", "slot", "slot", "failed"]
    w = standing.SlotWatch()
    w.step(t, True, True, 90, 0)
    assert all(w.step(t + timedelta(minutes=m), True, True, 96, -200) == "slot" for m in range(1, 20))
    assert standing.SlotWatch().step(t, True, True, 95, 0) == "ram"               # nothing to judge it by


def test_the_engine_leaves_only_a_full_power_charge_to_the_window_and_says_when_it_does_not_start():
    from types import SimpleNamespace

    from powerengine import PowerEngine

    from pe_core.decide import GRID_CHARGE, HOLD

    class Engine(PowerEngine):
        def __init__(self):
            self.tz, self.logged, self.told = None, [], []

        def _standing_window(self):
            return NIGHT

        def _slot_map(self):
            return True

        def _test_running(self):
            return False

        def log(self, msg, **kw):
            self.logged.append(msg)

        def _notify(self, event, msg):
            self.told.append(msg)

    e, t = Engine(), datetime(2026, 12, 13, 23, 0)
    want = SimpleNamespace(watts=5000)

    def step(m, action=GRID_CHARGE, power=None, active=True):
        r = SimpleNamespace(now=t + timedelta(minutes=m), battery_soc=40, battery_power=0)
        return e._standing_charges(r, SimpleNamespace(action=action, power_w=power), want, active)

    assert not step(0, HOLD) and not step(0, power=3000) and not step(0, active=False)
    assert [step(m) for m in range(5)] == [True, True, True, False, False]
    assert len(e.told) == 1 and "did not charge" in e.told[0][1]
