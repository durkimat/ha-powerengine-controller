from datetime import datetime, timedelta, timezone

from pe_core import outagefill as of

T0 = datetime(2026, 12, 9, 11, 0, tzinfo=timezone.utc)


def test_a_long_silence_in_a_live_reading_is_a_spell_but_a_quiet_window_is_not():
    day_end = T0 + timedelta(hours=24)
    changes = [T0 + timedelta(minutes=m) for m in range(0, 60, 10)] + [T0 + timedelta(hours=20)]
    assert of.stale_gaps(changes, T0, day_end) == [(T0 + timedelta(minutes=50), T0 + timedelta(hours=20)),
                                                   (T0 + timedelta(hours=20), day_end)]
    assert of.stale_gaps([], T0, day_end) == []                      # nothing at all: no data, not an outage


def test_the_battery_covers_the_house_then_runs_out_and_the_grid_takes_over_and_the_soc_ends_where_it_was_read():
    end = T0 + timedelta(hours=10)
    cut = T0 + timedelta(hours=6)                                      # the grid takes over here
    grid = lambda t: 60.0 if t < cut else 1500.0            # noqa: E731
    out = of.synthesize(T0, end, grid, lambda t: 1000.0, soc_start=85, soc_end=13, capacity_kwh=18)
    soc, bat, house = dict(out["battery_soc"]), dict(out["battery_power"]), dict(out["house_load_power"])
    assert soc[T0] > 80 and abs(list(soc.values())[-1] - 13) < 0.5
    assert bat[T0 + timedelta(hours=1)] > 0 and bat[cut + timedelta(hours=1)] == 0
    assert house[cut + timedelta(hours=1)] == 1500.0 and house[T0 + timedelta(hours=1)] > 60.0
    kwh = sum(v for v in bat.values()) * 300 / 3.6e6
    assert abs(kwh - (85 - 13) / 100 * 18) < 0.5                        # the energy the state of charge lost


def test_no_shape_or_no_fall_in_soc_gives_no_battery_flow():
    out = of.synthesize(T0, T0 + timedelta(hours=2), lambda t: 100.0, lambda t: 0.0, 50, 50, 18)
    assert all(v == 0 for _, v in out["battery_power"]) and all(v == 100.0 for _, v in out["house_load_power"])


def test_a_frozen_spell_in_history_becomes_a_gap_so_it_is_never_learned_as_load():
    rows = [(T0 + timedelta(minutes=m), 2000.0 + m) for m in range(0, 60, 10)]
    rows.append((T0 + timedelta(hours=30), 2100.0))
    out = of.blank_stale(rows, T0 + timedelta(hours=31))
    gaps = [t for t, v in out if v is None]
    assert gaps == [T0 + timedelta(minutes=50) + of.STEP]
    assert [v for t, v in out if v is not None] == [v for t, v in rows]
    assert of.blank_stale([], T0) == []


def test_the_costbook_keeps_estimated_days_out_of_learning_and_the_trusted_days(tmp_path):
    from datetime import date

    from pe_core.costbook import CostBook
    cb = CostBook(str(tmp_path))
    assert cb.est_days() == set()
    cb._note_est_day(date(2026, 12, 9))
    assert cb.est_days() == {"2026-12-09"}


def test_the_filled_history_reads_back_through_the_real_readings_with_split_and_inverted_inputs():
    """12 Dec 2026: with the battery's charge and discharge mapped apart (and the grid meter inverted) the fill wrote
    only the single battery sensor, so every filled half-hour was thrown away as having no battery power."""
    from pe_core.config import Config
    from pe_core.energy import Recorder
    from pe_core.replay import Timeline, replay

    inputs = {"battery_soc": {"entity": "sensor.soc"}, "battery_power": {"entity": "sensor.bat"},
              "battery_charge_power": {"entity": "sensor.in"}, "battery_discharge_power": {"entity": "sensor.out"},
              "grid_power": {"entity": "sensor.grid", "invert": True}, "house_load_power": {"entity": "sensor.house"},
              "grid_power_reference": {"entity": "sensor.check"}}
    cfg = Config(inputs=inputs)
    end = T0 + timedelta(hours=2)
    check = [{"last_changed": (T0 + timedelta(minutes=m)).isoformat(), "state": "60",
              "attributes": {"unit_of_measurement": "W"}} for m in range(0, 120, 1)]
    timelines = {"sensor.check": Timeline(check)}
    synth = of.synthesize(T0, end, lambda t: 60.0, lambda t: 1000.0, 85, 75, 18)
    for role, points in synth.items():
        rows = of.history_rows(role, points, bool(inputs[role].get("invert")))
        timelines[inputs[role]["entity"]] = Timeline(rows)
    rec, done = Recorder(), []
    for r in replay(cfg, timelines, T0, end):
        assert r.battery_power == 900.0 and r.grid_power == 60.0 and r.house_power == 960.0
        done += [hh] if (hh := rec.add(r)) is not None else []
    assert done and all(h.seconds > 1700 and not h.miss for h in done)


def test_only_the_spell_is_replaced_and_the_readings_either_side_stay():
    from pe_core.replay import Timeline

    def row(h, state):
        return {"last_changed": (T0 + timedelta(hours=h)).isoformat(), "state": state}

    old = Timeline([row(0, "1"), row(2, "frozen"), row(6, "3")], {"unit_of_measurement": "kW"})
    new = old.spliced(T0 + timedelta(hours=1), T0 + timedelta(hours=4), [row(1, "est")])
    assert [new.at(T0 + timedelta(hours=h))["state"] for h in (0, 1, 3, 4, 6)] == ["1", "est", "est", "frozen", "3"]
    assert new.at(T0)["attributes"] == {"unit_of_measurement": "kW"}
