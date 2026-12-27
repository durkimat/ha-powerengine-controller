from datetime import datetime, timedelta, timezone

import pytest

from pe_core.costs import SimDefault, day_summary, event_share, process, steps
from pe_core.energy import FLOWS, Recorder, allocate
from pe_core.ledger import Ledger
from pe_core.readings import Readings, Window
from pe_core.tariff import Rates, cheap_tods, overnight_window, rates_at, tod

UTC = timezone.utc
T0 = datetime(2026, 9, 22, 0, 0, tzinfo=UTC)
PEAK, CHEAP, EXP = 0.3028, 0.0699, 0.15


# --- allocation ------------------------------------------------------------------------

def test_allocation_solar_first_then_battery_then_grid():
    f = allocate(solar_w=1000, grid_w=500, battery_w=300, house_w=1800, car_w=0)
    assert (f["s_h"], f["b_h"], f["g_h"]) == (1000, 300, 500)
    assert f["unallocated_src"] == 0 and f["unallocated_sink"] == 0


def test_allocation_grid_charging_and_export():
    f = allocate(solar_w=0, grid_w=5800, battery_w=-4800, house_w=1000, car_w=0)
    assert f["g_h"] == 1000 and f["g_b"] == 4800
    f = allocate(solar_w=3000, grid_w=-1500, battery_w=-1000, house_w=500, car_w=0)
    assert f["s_h"] == 500 and f["s_b"] == 1000 and f["s_e"] == 1500


def test_allocation_car_is_covered_after_the_house_and_never_from_nothing():
    f = allocate(solar_w=0, grid_w=8000, battery_w=0, house_w=600, car_w=7400)
    assert f["g_h"] == 600 and f["g_c"] == 7400


def test_allocation_keeps_meter_mismatch_visible():
    f = allocate(solar_w=0, grid_w=1000, battery_w=0, house_w=800, car_w=0)
    assert f["unallocated_src"] == pytest.approx(200)


# --- recorder --------------------------------------------------------------------------

def R(t, **kw):
    base = dict(now=t, battery_soc=50, battery_power=0, grid_power=1000, house_power=1000, solar_power=0,
                import_rate=PEAK, export_rate=EXP, ev_plug="EV Disconnected", ev_power=0, standing_charge=0.57)
    base.update(kw)
    return Readings(**base)


def test_recorder_integrates_and_splits_at_the_half_hour():
    rec = Recorder()
    done = None
    t = T0 + timedelta(minutes=29)
    for i in range(5):                               # 29:00 .. 31:00 every 30 s
        done = rec.add(R(t + timedelta(seconds=30 * i))) or done
    assert done is not None and done.start == T0
    assert done.grid_import == pytest.approx(1.0 * 60 / 3600)     # 1 kW for the minute up to :30
    assert rec.current.grid_import == pytest.approx(1.0 * 60 / 3600)


# --- tariff ------------------------------------------------------------------------------

def day_rates(day0, slot_hours=()):
    out = []
    for i in range(48):
        t = day0 + timedelta(minutes=30 * i)
        cheap = i < 11 or i >= 47 or (t.hour in slot_hours)       # 23:30-05:30 overnight + slots
        out.append(Window(t, t + timedelta(minutes=30), CHEAP if cheap else PEAK))
    return out


def test_standard_rate_for_a_smart_slot_is_the_peak_rate():
    d1, d2 = day_rates(T0, slot_hours=(13,)), day_rates(T0 + timedelta(days=1), slot_hours=(15,))
    window = overnight_window(cheap_tods(d1 + d2))
    assert tod(T0 + timedelta(hours=13)) not in window and tod(T0 + timedelta(hours=2)) in window
    slot = rates_at(T0 + timedelta(hours=13), d1 + d2, window, EXP, None)
    assert slot.smart_slot and slot.actual == CHEAP and slot.standard == PEAK and slot.overnight == CHEAP
    night = rates_at(T0 + timedelta(hours=2), d1 + d2, window, EXP, None)
    assert not night.smart_slot and night.standard == CHEAP
    peak = rates_at(T0 + timedelta(hours=18), d1 + d2, window, EXP, None)
    assert peak.standard == peak.actual == PEAK


def test_recorder_counts_the_seconds_a_grid_event_ran_not_just_that_it_touched_the_half_hour():
    rec = Recorder()
    done = None
    for i in range(66):                              # 0:00 .. 32:30 every 30 s; the event starts at 30:00
        t_i = T0 + timedelta(seconds=30 * i)
        done = rec.add(R(t_i, axle_active=t_i >= T0 + timedelta(minutes=30))) or done
    assert done is not None and done.start == T0
    d = done.as_dict()
    # the reading at 30:00 closes the half-hour with the event already on: 30 s of 1800, no part of the event
    assert d["axle_s"] <= 30 and d["axle"] is False and event_share(d) == 0.0
    assert rec.current.axle_s >= 120 and event_share(rec.current.as_dict()) == 1.0     # all it has covered so far


# --- ledger ------------------------------------------------------------------------------

def test_ledger_first_in_first_out_with_losses():
    lg = Ledger()
    lg.add(2.0, "grid", 0.07)
    lg.add(2.0, "solar", 0.15)
    used = lg.take(1.8, 0.9, 0.07)                  # needs 2.0 kWh of lots
    assert [(round(x.kwh, 3), x.source) for x in used] == [(2.0, "grid")]
    assert lg.kwh == pytest.approx(2.0) and lg.value == pytest.approx(0.30)
    used = lg.take(2.7, 0.9, 0.07)                  # 3.0 needed, only 2.0 left -> 1.0 unknown at fallback
    assert sum(x.kwh for x in used) == pytest.approx(3.0) and lg.kwh == 0


# --- the reconciliation identity -----------------------------------------------------------

def rec(**kw):
    base = dict.fromkeys(FLOWS, 0.0)
    base.update(seconds=1800, soc_start=None, standing=0.0)      # None: no state-of-charge check
    base.update(kw)
    base["grid_import"] = base["g_h"] + base["g_c"] + base["g_b"]
    base["grid_export"] = base["s_e"] + base["b_e"]
    return base


CASES = [
    (rec(g_h=0.3, g_b=2.4, soc_start=50), Rates(CHEAP, CHEAP, CHEAP, EXP, False)),  # overnight charge (opening SoC)
    (rec(g_h=0.2, g_c=3.7, g_b=2.0), Rates(CHEAP, PEAK, CHEAP, EXP, True)),        # daytime smart slot, car + battery
    (rec(s_h=0.4, s_b=1.0, s_e=0.5), Rates(PEAK, PEAK, CHEAP, EXP, False)),       # sunny
    (rec(b_h=0.6, s_h=0.1), Rates(PEAK, PEAK, CHEAP, EXP, False)),                # evening, battery covers house
    (rec(b_h=0.4, b_e=1.5), Rates(PEAK, PEAK, CHEAP, EXP, False)),  # battery export: grid lots -> arbitrage
    (rec(g_h=0.5), Rates(PEAK, PEAK, CHEAP, EXP, False)),                         # plain import
]


def run(cases, **kw):
    lg, sim, out = Ledger(), SimDefault(), []
    for r, rt in cases:
        v = process(r, rt, lg, sim, capacity=18, eff=0.95, floor_soc=12, max_kw=4.8, includes_ev=True, **kw)
        out.append({"v": v})
    return out, lg


def test_layers_reconcile_exactly_when_the_meters_balance():
    records, _ = run(CASES)
    s = day_summary(records, complete=False)
    assert s["unexplained"] == pytest.approx(0, abs=0.011)          # rounding to pennies only
    assert s["smart"] == pytest.approx(0.2 * (PEAK - CHEAP) + 2.0 * (PEAK - CHEAP), abs=0.01)
    assert s["arbitrage"] != 0                                        # grid energy was exported from the battery
    st = steps(s)
    assert st[0][0] == "S0" and st[-1] == ("Actual", s["actual"])
    assert st[-2][1] == pytest.approx(s["actual"] - s["unexplained"], abs=0.02)


def test_events_are_kept_out_of_the_everyday_layers():
    axle = rec(b_e=2.0)
    axle["axle"] = True
    records, _ = run(CASES[:1] + [(axle, Rates(PEAK, PEAK, CHEAP, EXP, False))])
    s = day_summary(records, complete=False)
    ev = s["events"]["axle"]
    assert ev["kwh"] == pytest.approx(2.0) and ev["gross"] == pytest.approx(2.0 * (1.0 + EXP))   # £1 + export
    assert 0 < ev["net"] < ev["gross"]
    only_axle, _ = run([(axle, Rates(PEAK, PEAK, CHEAP, EXP, False))], grid_event_plus_export=False)
    assert day_summary(only_axle, complete=False)["events"]["axle"]["gross"] == pytest.approx(2.0)
    only_night, _ = run(CASES[:1])
    assert s["s0"] == day_summary(only_night, complete=False)["s0"]


def test_axle_energy_is_costed_at_the_overnight_rate_with_losses_and_solar_at_export():
    # 2 kWh from the battery and 1 kWh of solar exported in an Axle half-hour (Rates: actual, standard, overnight,
    # export): the battery's energy is worth what refilling it costs at the overnight rate, through the round trip
    axle = rec(b_e=2.0, s_e=1.0)
    axle["axle"] = True
    records, _ = run([(axle, Rates(PEAK, PEAK, CHEAP, EXP, False))])
    ev = day_summary(records, complete=False)["events"]["axle"]
    energy = 2.0 / (0.95 * 0.95) * CHEAP + 1.0 * EXP
    assert ev["gross"] == pytest.approx(3.0 * (1.0 + EXP), abs=0.01)
    assert ev["energy"] == pytest.approx(energy, abs=0.01)
    assert ev["net"] == pytest.approx(3.0 * (1.0 + EXP) - energy, abs=0.01)


def test_the_event_pays_per_kwh_and_the_export_rate_is_counted_separately():
    axle = rec(b_e=2.0)
    axle["axle"] = True
    records, _ = run([(axle, Rates(PEAK, PEAK, CHEAP, EXP, False))])
    ev = day_summary(records, complete=False)["events"]["axle"]
    assert ev["pay"] == pytest.approx(2.0) and ev["gross"] == pytest.approx(2.0 * (1.0 + EXP))
    without, _ = run([(axle, Rates(PEAK, PEAK, CHEAP, EXP, False))], grid_event_plus_export=False)
    ev = day_summary(without, complete=False)["events"]["axle"]
    assert ev["pay"] == pytest.approx(2.0) and ev["gross"] == pytest.approx(2.0)


def test_an_event_that_only_touched_a_half_hour_does_not_make_it_an_event_half_hour():
    # 1 Nov 2026: a sample at the edge of the event flagged the half-hour before it, and 2 kWh sold on the ordinary
    # schedule were counted as the event's
    edge = rec(b_e=2.0)
    edge["axle"], edge["axle_s"] = False, 15.0
    records, _ = run([(edge, Rates(PEAK, PEAK, CHEAP, EXP, False))])
    assert records[0]["v"]["event"] is None and "events" not in day_summary(records, complete=False) or \
        "axle" not in day_summary(records, complete=False)["events"]


def test_a_half_hour_partly_in_the_event_counts_that_part_of_its_export():
    half = rec(b_e=2.0, soc_start=50, soc_end=50)
    half["axle"], half["axle_s"] = True, 900.0
    records, _ = run([(half, Rates(PEAK, PEAK, CHEAP, EXP, False))])
    ev = day_summary(records, complete=False)["events"]["axle"]
    assert ev["kwh"] == pytest.approx(1.0) and ev["pay"] == pytest.approx(1.0)
    assert day_summary(records, complete=False)["unexplained"] == pytest.approx(0, abs=0.011)     # the rest is everyday


def test_standing_charge_counts_once_per_complete_day():
    records, _ = run(CASES)
    s = day_summary(records, standing_per_day=0.57, complete=True)
    assert s["standing"] == 0.57
    assert s["unexplained"] == pytest.approx(0, abs=0.011)


# --- the cost book (files) ---------------------------------------------------------------

def test_cost_book_records_values_and_summarises(tmp_path):
    from pe_core.costbook import CostBook, cost_entity_states
    rates = day_rates(T0) + day_rates(T0 + timedelta(days=1))
    book = CostBook(str(tmp_path), UTC)
    rec = Recorder()
    t = T0 + timedelta(hours=1)
    stored = []
    for i in range(4 * 60 * 2):                     # 4 hours of 30-second readings, grid-charging overnight at 2 kW
        soc = 50 + 2.0 * 0.95 * (i * 30 / 3600) / 18 * 100
        r = R(t + timedelta(seconds=30 * i), grid_power=3000, battery_power=-2000, house_power=1000,
              import_rate=CHEAP, rates=rates, battery_soc=soc)
        hh = rec.add(r)
        if hh:
            out = book.add(hh, r, capacity=18, eff=0.95, floor_soc=12, max_kw=4.8, includes_ev=True)
            stored.append(out)
    assert len([x for x in stored if x]) == 7
    s = book.summary(T0.date(), today=T0.date())
    assert s["half_hours"] == 7 and not s["complete"]
    assert s["actual"] == pytest.approx(7 * 0.5 * 3.0 * CHEAP + 0.57 * 3.5 / 24, abs=0.02)   # + standing so far
    assert s["energy"]["grid_import"] == pytest.approx(10.5, abs=0.1)
    assert abs(s["energy"]["correction_kwh"]) < 0.2              # the ledger tracked the battery
    assert s["stored"] > 0                                      # bought now, for later
    assert s["unexplained"] == pytest.approx(0, abs=0.02)
    # state survives a restart
    again = CostBook(str(tmp_path), UTC)
    assert again.ledger.kwh == pytest.approx(book.ledger.kwh)
    states = cost_entity_states(again, T0.date(), again.months(T0.date()))
    assert states["cost_today"][0] == s["actual"]
    assert states["cost_days"][1]["days"][-1]["date"] == T0.date().isoformat()


def test_cost_waterfall_entity_only_with_scenario_params(tmp_path):
    from pe_core.costbook import CostBook, cost_entity_states
    rates = day_rates(T0) + day_rates(T0 + timedelta(days=1))
    book = CostBook(str(tmp_path), UTC)
    rec = Recorder()
    t = T0 + timedelta(hours=1)
    for i in range(48 * 2):                          # a full day, so it counts as complete
        r = R(t + timedelta(seconds=30 * i), grid_power=1000, battery_power=0, house_power=1000,
              import_rate=CHEAP, rates=rates, battery_soc=50)
        hh = rec.add(r)
        if hh:
            book.add(hh, r, capacity=18, eff=0.95, floor_soc=12, max_kw=4.8, includes_ev=True)
    today = T0.date() + timedelta(days=1)

    without = cost_entity_states(book, today, [])
    assert "cost_waterfall" not in without
    assert "scenarios" not in without["cost_days"][1]["days"][0]

    sp = {"capacity": 18, "eff": 0.95, "floor_soc": 12, "max_kw": 4.8, "includes_ev": True}
    with_sp = cost_entity_states(book, today, [], sp)
    assert "cost_waterfall" in with_sp
    state, attrs = with_sp["cost_waterfall"]
    assert isinstance(state, (int, float))
    periods = attrs["periods"]
    assert set(periods) == {"today", "yesterday", "week", "month", "days30"}
    assert periods["today"]["days"] == 0                     # the newest day is finished: nothing "so far"
    assert attrs["names"] == {"tariff": "EDF tariff", "event": "Axle"}
    assert attrs["daily"][-1]["done"] is True
    assert set(attrs["daily"][-1]) == {"date", "done", "fl", "none", "solar", "tariff", "actual_adj", "carry",
                                       "events_metered", "axle_income", "free_metered",
                                       "self_use_adj", "bin", "bout"}
    for p in periods.values():
        assert p["steps"][0]["label"] == "No solar or battery"
        assert p["steps"][-1]["label"] == "You paid"
    assert "scenarios" in with_sp["cost_days"][1]["days"][0]


# --- backfill from history -----------------------------------------------------------------

def _rows(points, unit=None):
    rows = [{"state": str(v), "last_changed": t.isoformat()} for t, v in points]
    if unit and rows:
        rows[0]["attributes"] = {"unit_of_measurement": unit}
    return [rows]


def test_replay_backfills_a_day_and_revalue_reconciles(tmp_path):
    from fixtures import CONFIG

    from pe_core.costbook import CostBook
    from pe_core.replay import Timeline, history_entities, replay
    day0 = T0
    rates = [{"start": w.start.isoformat(), "end": w.end.isoformat(), "value_inc_vat": w.value}
             for w in day_rates(day0)]
    night, evening = day0 + timedelta(hours=1), day0 + timedelta(hours=18)
    tl = {
        "sensor.bat_soc": Timeline(_rows([(day0, 30), (night + timedelta(hours=3), 90), (evening, 90)])),
        # grid-charge 01:00-04:00, battery covers the house 18:00-21:00
        "sensor.bat_power": Timeline(_rows([(day0, 0), (night, -4800), (night + timedelta(hours=3), 0),
                                            (evening, 1000), (evening + timedelta(hours=3), 0)], "W")),
        "sensor.meter_power": Timeline(_rows([(day0, 1000), (night, 5800), (night + timedelta(hours=3), 1000),
                                              (evening, 0), (evening + timedelta(hours=3), 1000)], "W")),
        "sensor.house_load": Timeline(_rows([(day0, 1000)], "W")),
        "sensor.rate_now": Timeline(_rows([(day0, CHEAP), (day0 + timedelta(hours=5, minutes=30), PEAK)], "GBP/kWh")),
        "sensor.export_rate": Timeline(_rows([(day0, EXP)], "GBP/kWh")),
        "event.rates_today": Timeline([[{"state": day0.isoformat(), "last_changed": day0.isoformat(),
                                         "attributes": {"rates": rates}}]]),
    }
    plain, full = history_entities(CONFIG)
    assert "sensor.house_load" in plain and full == ["event.rates_today"]
    book = CostBook(str(tmp_path), UTC)
    assert day0.date() in book.days_to_backfill(day0.date() + timedelta(days=1), 3)
    rec, n = Recorder(), 0
    for r in replay(CONFIG, tl, day0, day0 + timedelta(days=1, seconds=30)):
        hh = rec.add(r)
        if hh and book.add(hh, r, capacity=18, eff=0.95, floor_soc=12, max_kw=4.8, includes_ev=True,
                           keep_existing=True):
            n += 1
    assert n == 48
    assert day0.date() not in book.days_to_backfill(day0.date() + timedelta(days=1), 3)
    assert book.revalue(capacity=18, eff=0.95, floor_soc=12, max_kw=4.8, includes_ev=True) == 48
    s = book.summary(day0.date(), today=day0.date() + timedelta(days=1))
    assert s["complete"] and s["half_hours"] == 48 and s["coverage"] == 1.0
    assert s["actual"] == pytest.approx(20.4 * CHEAP + 15 * PEAK, abs=0.02)      # metered import at the listed rates
    assert s["unexplained"] == pytest.approx(0, abs=0.02)
    assert s["s3b"] > 0                                    # charging at night for the evening beats plain self-use
    assert s["stored"] > 0                                 # the battery ends fuller than it started


def test_ledger_follows_the_real_battery_and_corrections_land_in_unexplained():
    """A battery that holds more than the flows say (e.g. better efficiency than configured) is corrected every
    half-hour, so 'carried in battery' stays real and the difference shows as unexplained, never as a drift."""
    lg, sim, out = Ledger(), SimDefault(), []
    soc = 50.0
    for _i in range(20):                                       # battery covers the house; SoC falls more slowly
        r = rec(b_h=0.5, soc_start=soc)
        out.append({"v": process(r, Rates(PEAK, PEAK, CHEAP, EXP, False), lg, sim, capacity=18, eff=0.95,
                                 floor_soc=12, max_kw=4.8, includes_ev=True)})
        soc -= 0.5 / 0.98 / 18 * 100                           # real losses smaller than configured
    s = day_summary(out, complete=False)
    assert s["energy"]["correction_kwh"] > 0
    assert abs(s["stored"]) < 3.0                              # bounded by what the battery can hold
    assert s["unexplained"] < 0                                # the extra energy made the day cheaper than modelled


def test_older_method_records_are_flagged_for_revalue(tmp_path):
    import json

    from pe_core.costbook import CostBook
    (tmp_path / "state.json").write_text(json.dumps({"method": 1, "ledger": []}))
    assert CostBook(str(tmp_path), UTC).needs_revalue
    book = CostBook(str(tmp_path / "fresh"), UTC)
    assert not book.needs_revalue


def test_days_recorded_with_an_older_flow_method_are_rebuilt(tmp_path):
    import json

    from pe_core.costbook import CostBook
    old = [{"start": (T0 + timedelta(minutes=30 * i)).isoformat(), "seconds": 1800, "v": {}} for i in range(48)]
    (tmp_path / f"{T0.date().isoformat()}.json").write_text(json.dumps(old))
    book = CostBook(str(tmp_path), UTC)
    assert T0.date() in book.days_to_backfill(T0.date() + timedelta(days=1), 2)


def test_flow_id_changes_when_cost_inputs_are_remapped():
    import dataclasses

    from fixtures import CONFIG

    from pe_core.replay import flow_id
    a = flow_id(CONFIG)
    b = flow_id(dataclasses.replace(CONFIG, inputs={**CONFIG.inputs, "battery_charge_power": {"entity": "sensor.x"}}))
    c = flow_id(dataclasses.replace(CONFIG, inputs={**CONFIG.inputs, "solar_forecast_today": {"entity": "sensor.y"}}))
    assert a != b and a == c                                    # only inputs that shape the flows count


def test_measure_battery_efficiency_and_losses(tmp_path):
    import json

    from pe_core.costbook import CostBook
    book = CostBook(str(tmp_path), UTC)
    book.flow_id = "t"
    today = (T0 + timedelta(days=20)).date()
    e = 0.97                                                    # true one-way efficiency
    for n in range(20):
        day = T0 + timedelta(days=n)
        recs = []
        for i in range(48):
            charging, discharging = i < 8, 36 <= i < 44
            b_in = 2.0 if charging else 0.0                     # 16 kWh in overnight
            b_out = 16 * e * e / 8 if discharging else 0.0      # everything back out in the evening
            recs.append({"start": (day + timedelta(minutes=30 * i)).isoformat(), "seconds": 1800, "fv": "t",
                         "battery_in": b_in, "battery_out": b_out, "solar": 0.0, "grid_import": 1.0 + b_in,
                         "house": 0.95 + b_out, "car": 0.0, "grid_export": 0.0, "soc_start": 20, "soc_end": 20})
        (tmp_path / f"{day.date().isoformat()}.json").write_text(json.dumps(recs))
    m = book.measure(today, capacity=18)
    assert m["measured"] and m["days"] == 20
    assert m["efficiency"] == pytest.approx(e, abs=0.002) and m["rte"] == pytest.approx(e * e, abs=0.004)
    assert m["losses_yesterday"] == pytest.approx(48 * 0.05, abs=0.01)   # 50 Wh per half-hour unaccounted
    assert 0 < m["losses_pct_yesterday"] < 10 and m["losses_pct_avg"] == pytest.approx(m["losses_pct_yesterday"])
    few = book.measure(T0.date() + timedelta(days=5), capacity=18)
    assert not few["measured"] and few["efficiency"] is None             # under 14 days: not measured yet


def test_plan_snapshots_are_kept_and_pruned(tmp_path):
    from pe_core.costbook import KEEP_DAYS, CostBook
    from pe_core.forecast import SLOT, Slot
    from pe_core.health import plan_snapshot
    from pe_core.planner import Params, make_plan
    slots = [Slot(T0 + i * SLOT, CHEAP if i < 10 else PEAK, EXP, load_kwh=0.5) for i in range(60)]
    plan = make_plan(slots, 50.0, Params(), T0)
    snap = plan_snapshot(plan, T0, T0 + timedelta(days=1))
    assert len(snap["slots"]) == 48
    book = CostBook(str(tmp_path), UTC)
    book.save_plan_snapshot(T0.date(), snap)
    assert book.plan_snapshot(T0.date())["slots"][0]["start"] == T0.isoformat()
    book.prune(T0.date() + timedelta(days=KEEP_DAYS + 1))
    assert book.plan_snapshot(T0.date()) is None


def test_battery_parameters_from_half_hours():
    from pe_core.costbook import battery_parameters
    halves, soc = [], 50.0
    for i in range(200):
        charging = i % 4 < 2
        b_in, b_out = (2.0, 0.0) if charging else (0.0, 1.5)
        e = 0.95
        d_kwh = b_in * e - b_out / e
        new = soc + d_kwh / 17.0 * 100                     # true capacity 17 kWh
        halves.append({"seconds": 1800, "soc_start": soc, "soc_end": new, "battery_in": b_in, "battery_out": b_out})
        soc = new if 20 < new < 90 else 50.0
    p = battery_parameters(halves, 0.95, configured_kwh=18.0, enough_days=True)
    assert p["capacity_kwh"] == pytest.approx(17.0, abs=0.05) and p["capacity_measured"]
    assert p["max_charge_kw"] == pytest.approx(4.0) and p["max_discharge_kw"] == pytest.approx(3.0)
    implausible = battery_parameters(halves, 0.95, configured_kwh=10.0, enough_days=True)
    assert not implausible["capacity_measured"]


def test_export_rate_falls_back_to_the_current_one(tmp_path):
    """Half-hours rebuilt from history before the export-rate sensor had any history were valued at 0p."""
    from pe_core.costbook import CostBook
    rates = day_rates(T0)
    book = CostBook(str(tmp_path), UTC)
    book.export_fallback = 0.15
    rec = Recorder()
    t = T0 + timedelta(hours=12)
    out = []
    for i in range(62):                               # 31 minutes exporting 2 kW, no export rate known
        r = R(t + timedelta(seconds=30 * i), grid_power=-2000, battery_power=0, house_power=500, import_rate=0.30,
              rates=rates, battery_soc=50)
        r.export_rate = None
        hh = rec.add(r)
        if hh:
            out.append(book.add(hh, r, capacity=18, eff=0.95, floor_soc=12, max_kw=4.8, includes_ev=True))
    stored = [x for x in out if x]
    assert stored and stored[0]["v"]["exp"] == 0.15
    # and re-valuing an old record that has 0p fills it in
    records = book.day_records(T0.date())
    for x in records:
        x["v"]["exp"] = 0.0
        x["export_rate"] = None
    import json
    import os
    with open(os.path.join(str(tmp_path), f"{T0.date().isoformat()}.json"), "w") as fh:
        json.dump(records, fh)
    book.revalue(capacity=18, eff=0.95, floor_soc=12, max_kw=4.8, includes_ev=True)
    assert book.day_records(T0.date())[0]["v"]["exp"] == 0.15


# --- day_scenarios and waterfall (#162) -------------------------------------------------

def _scenario_records(cases, **kw):
    """[{**raw_record, "v": process(...)}, ...] — day_scenarios needs both the raw flows and the valued 'v'."""
    lg, sim, out = Ledger(), SimDefault(), []
    for r, rt in cases:
        v = process(r, rt, lg, sim, capacity=18, eff=0.95, floor_soc=12, max_kw=4.8, includes_ev=True, **kw)
        out.append({**r, "v": v})
    return out


RT1 = Rates(0.20, 0.30, 0.07, 0.15, False)


def test_day_scenarios_hand_computed_two_half_hours():
    from pe_core.costs import day_scenarios
    # hh1: 1 kWh of solar exactly covers the house, no grid; hh2: 1 kWh house from the grid
    r1 = rec(s_h=1.0, soc_start=50, soc_end=50)
    r2 = rec(g_h=1.0, soc_start=50, soc_end=50)
    records = _scenario_records([(r1, RT1), (r2, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0)
    assert sc["none"] == pytest.approx(0.60)            # 2 kWh house x standard (0.30)
    assert sc["solar"] == pytest.approx(0.30)            # hh1 self-covered; hh2 needs 1 kWh x standard
    assert sc["tariff"] == pytest.approx(0.20)           # hh2's 1 kWh x actual (0.20)
    assert sc["self_use"] == pytest.approx(0.0)          # the seeded battery (5 kWh) covers hh2's need exactly
    assert sc["actual"] == pytest.approx(0.20)           # metered: 1 kWh import x actual
    assert sc["actual_adj"] == sc["actual"]              # soc unchanged over the day: no carry
    assert sc["carry"] == pytest.approx(0.0)
    assert sc["paid"] == pytest.approx(sc["actual"])
    assert sc["ref_rate"] == pytest.approx(0.07)
    assert sc["self_use_adj"] == pytest.approx(0.08, abs=0.001)   # battery ran down: carried value added back


def test_day_scenarios_three_half_hours_with_standing():
    from pe_core.costs import day_scenarios
    r1 = rec(s_h=0.5, g_h=0.5, soc_start=50, soc_end=50)   # 1 kWh house, half from solar
    r2 = rec(g_h=1.0, soc_start=50, soc_end=50)            # 1 kWh house, all from the grid
    r3 = rec(s_h=2.0, soc_start=50, soc_end=50)            # 2 kWh house, entirely solar (no need, no surplus)
    records = _scenario_records([(r1, RT1), (r2, RT1), (r3, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=1.0)
    assert sc["none"] == pytest.approx((1.0 + 1.0 + 2.0) * 0.30 + 1.0)     # 4 kWh house x std + standing
    assert sc["tariff"] == pytest.approx(0.5 * 0.20 + 1.0 * 0.20 + 1.0)   # only the grid-covered need is priced
    assert sc["actual"] == pytest.approx(0.5 * 0.20 + 1.0 * 0.20 + 1.0)   # only r1, r2 import


def test_day_scenarios_carry_adjustment():
    from pe_core.costs import day_scenarios
    r1 = rec(s_h=1.0, soc_start=50, soc_end=50)
    r2 = rec(g_h=1.0, soc_start=50, soc_end=60)    # battery ends the day 1 kWh fuller (10% of 10 kWh)
    records = _scenario_records([(r1, RT1), (r2, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0)
    expected_carry = round(1.0 * 0.07 / 0.95, 2)
    assert sc["carry"] == pytest.approx(expected_carry, abs=0.001)
    assert sc["actual_adj"] == pytest.approx(sc["actual"] - sc["carry"], abs=0.01)


def test_day_scenarios_events_excluded_and_metered():
    from pe_core.costs import day_scenarios
    r1 = rec(s_h=1.0, soc_start=50, soc_end=50)
    r_axle = rec(b_e=1.0, soc_start=50, soc_end=50)
    r_axle["axle"] = True
    records = _scenario_records([(r1, RT1), (r_axle, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0)
    assert sc["none"] == pytest.approx(0.30)             # only r1's 1 kWh house counted
    assert sc["tariff"] == pytest.approx(0.0)             # r1: solar covers the load exactly
    # the axle half-hour's own metered value (it exports 1 kWh, earning the export rate) sits in events_metered
    assert sc["events_metered"] == pytest.approx(-1.0 * 0.15, abs=0.001)
    # Axle's own £1/kWh payment on the exported kWh, off the meter entirely (on top of the export rate above)
    assert sc["axle_income"] == pytest.approx(1.0 * 1.0, abs=0.001)
    assert sc["paid"] == pytest.approx(sc["actual"] + sc["events_metered"] - sc["axle_income"], abs=0.001)


def test_day_scenarios_axle_income_uses_the_configured_rate():
    from pe_core.costs import day_scenarios
    r1 = rec(s_h=1.0, soc_start=50, soc_end=50)
    r_axle = rec(b_e=1.0, s_e=0.5, soc_start=50, soc_end=50)
    r_axle["axle"] = True
    records = _scenario_records([(r1, RT1), (r_axle, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0,
                        axle_value=2.5)
    # event_kwh is b_e + s_e (same basis as process()'s event_kwh), valued at the configured axle_value
    assert sc["axle_income"] == pytest.approx(1.5 * 2.5, abs=0.001)


def test_day_scenarios_carry_excludes_event_half_hours():
    from pe_core.costs import day_scenarios
    # an everyday half-hour with no real battery movement...
    r1 = rec(s_h=1.0, soc_start=50, soc_end=50)
    # ...and an Axle event half-hour that drains the battery hard: 2 kWh delivered to the grid is 2 / 0.95 kWh out
    # of the battery (10 kWh). That drain must never land in the everyday carry-over: it's the event's own
    # business, already priced in events_metered/axle_income.
    r_axle = rec(b_e=2.0, soc_start=50, soc_end=50 - 2.0 / 0.95 / 10 * 100)
    r_axle["axle"] = True
    records = _scenario_records([(r1, RT1), (r_axle, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0)
    assert sc["carry"] == pytest.approx(0.0, abs=0.001)
    assert sc["actual_adj"] == pytest.approx(sc["actual"], abs=0.001)


def test_day_scenarios_self_use_respects_capacity():
    from pe_core.costs import day_scenarios
    # near-full battery (9.5 of 10 kWh) sees a huge surplus: it can only take (10-9.5)/eff before hitting capacity
    r1 = rec(s_e=5.0, soc_start=95, soc_end=95)
    records = _scenario_records([(r1, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0)
    into = (10 - 9.5) / 0.95
    expected = round(-(5.0 - into) * 0.15, 2)
    assert sc["self_use"] == pytest.approx(expected, abs=0.01)


def test_day_scenarios_self_use_respects_floor():
    from pe_core.costs import day_scenarios
    # near-floor battery (13% of 10 kWh, floor 12%) can only give up (1.3-1.2)*eff before hitting the floor
    r1 = rec(g_h=5.0, soc_start=13, soc_end=13, grid_import=5.0)
    records = _scenario_records([(r1, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0)
    out = (1.3 - 1.2) * 0.95
    expected = round((5.0 - out) * 0.20, 2)
    assert sc["self_use"] == pytest.approx(expected, abs=0.01)


def test_day_scenarios_car_costed_flat_when_not_holding_for_ev():
    from pe_core.costs import day_scenarios
    r = rec(g_c=2.0, soc_start=50, soc_end=50, grid_import=2.0)
    records = _scenario_records([(r, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0)
    car_flat = round(2.0 * 0.20, 2)      # act, not ovn or std: same figure in every scenario
    assert sc["none"] == car_flat
    assert sc["solar"] == car_flat
    assert sc["tariff"] == car_flat
    assert sc["self_use"] == car_flat


# --- waterfall -----------------------------------------------------------------------------

def _day(date, complete=True, **scenarios):
    base = {"none": 0.0, "solar": 0.0, "tariff": 0.0, "self_use_adj": 0.0, "actual_adj": 0.0,
            "carry": 0.0, "events_metered": 0.0, "axle_income": 0.0, "paid": 0.0}
    base.update(scenarios)
    return {"date": date, "complete": complete, "scenarios": base}


def test_waterfall_steps_chain_exactly():
    from pe_core.costs import waterfall
    days = [
        _day("2026-09-21", none=10.111, solar=7.222, tariff=6.333, self_use_adj=4.444, actual_adj=3.111,
             carry=0.501, events_metered=0.0, axle_income=0.0, paid=3.612),
        _day("2026-09-22", none=12.126, solar=8.111, tariff=7.001, self_use_adj=5.501, actual_adj=4.201,
             carry=-0.201, events_metered=1.0, axle_income=0.4, paid=4.6),
    ]
    w = waterfall(days, "week")
    assert w["days"] == 2 and w["from"] == "2026-09-21" and w["to"] == "2026-09-22"
    running = 0.0
    for s in w["steps"]:
        running = s["value"] if s["kind"] in ("total", "subtotal") else round(running + s["value"], 2)
    assert running == w["steps"][-1]["value"]
    total_paid = round(sum(d["scenarios"]["paid"] for d in days), 2)
    assert w["steps"][-1]["value"] == pytest.approx(total_paid, abs=0.01)
    labels = [s["label"] for s in w["steps"]]
    assert labels[0] == "No solar or battery" and labels[-1] == "You paid (after Axle payments)"
    assert labels == ["No solar or battery", "Solar", "EDF tariff", "PowerEngine", "Axle",
                      "You paid (after Axle payments)"]
    for gone in ("Battery on self-use", "Battery carry-over", "Day-to-day cost"):
        assert gone not in labels
    assert [s["kind"] for s in w["steps"]] == ["total", "step", "step", "step", "step", "total"]
    # PowerEngine = the real cost of the normal half-hours (actual_adj + carry) against solar and the tariff alone
    by = {s["label"]: s["value"] for s in w["steps"]}
    assert by["PowerEngine"] == round(round(3.111 + 4.201 + 0.501 - 0.201, 2) - round(6.333 + 7.001, 2), 2)
    assert by["Axle"] == round(0.6, 2)


def test_waterfall_today_is_the_unfinished_day_only():
    from pe_core.costs import daily_rows, waterfall
    days = [_day("2026-09-21", none=5.0), _day("2026-09-22", complete=False, none=2.0, solar=1.0)]
    w = waterfall(days, "today")
    assert (w["days"], w["from"], w["to"]) == (1, "2026-09-22", "2026-09-22")
    assert w["steps"][0]["value"] == 2.0
    assert waterfall(days, "yesterday")["to"] == "2026-09-21"
    assert waterfall(days[:1], "today")["days"] == 0          # no unfinished day yet
    rows = daily_rows(days)
    assert [r["done"] for r in rows] == [True, False] and rows[1]["solar"] == 1.0


def test_waterfall_omits_events_step_when_zero():
    from pe_core.costs import waterfall
    days = [_day("2026-09-21", none=10, solar=8, tariff=7, self_use_adj=5, actual_adj=4, carry=0.2,
                events_metered=0.0, axle_income=0.0, paid=4.2)]
    w = waterfall(days, "yesterday")
    labels = [s["label"] for s in w["steps"]]
    assert "Axle & free power" not in labels
    assert labels[-1] == "You paid" and w["steps"][-1]["value"] == pytest.approx(4.2)


def test_waterfall_omits_axle_step_when_net_zero():
    """events_metered and axle_income can cancel exactly (Axle paid, meter net nothing): still no step, no label."""
    from pe_core.costs import waterfall
    days = [_day("2026-09-21", none=10, solar=8, tariff=7, self_use_adj=5, actual_adj=4, carry=0.2,
                events_metered=0.3, axle_income=0.3, paid=4.2)]
    w = waterfall(days, "yesterday")
    labels = [s["label"] for s in w["steps"]]
    assert "Axle & free power" not in labels
    # the step is hidden (nets to zero) but axle_income was still nonzero, so the label still says so
    assert labels[-1] == "You paid (after Axle payments)"


def test_the_event_step_is_named_after_what_happened():
    from pe_core.costs import waterfall

    def step(**kw):
        return waterfall([_day("2026-12-25", **kw)], "yesterday")["steps"][-2]["label"]

    assert step(events_metered=-1.4, free_metered=-1.4) == "Free power"
    assert step(events_metered=-0.3, axle_income=2.0) == "Axle"
    assert step(events_metered=-1.7, axle_income=2.0, free_metered=-1.4) == "Axle & free power"


def test_waterfall_labels_you_paid_after_axle_when_axle_income_present():
    from pe_core.costs import waterfall
    days = [_day("2026-09-21", none=10, solar=8, tariff=7, self_use_adj=5, actual_adj=4, carry=0.2,
                events_metered=1.0, axle_income=0.6, paid=4.6)]
    w = waterfall(days, "yesterday")
    assert w["steps"][-1]["label"] == "You paid (after Axle payments)"
    assert w["steps"][-1]["value"] == pytest.approx(4.6, abs=0.01)


def test_waterfall_negative_total_is_a_day_you_earned_money():
    from pe_core.costs import waterfall
    days = [_day("2026-09-21", none=5, solar=1, tariff=0, self_use_adj=-2, actual_adj=-3, carry=0.0,
                events_metered=0.0, paid=-3.0)]
    w = waterfall(days, "yesterday")
    assert w["steps"][-1]["value"] == pytest.approx(-3.0)
    assert w["steps"][-1]["label"] == "You were paid"


def test_waterfall_periods_select_the_right_days():
    from pe_core.costs import waterfall
    days = [_day(f"2026-08-{d:02d}", paid=float(d)) for d in range(20, 32)]           # spills into August
    days += [_day(f"2026-09-{d:02d}", paid=float(d)) for d in range(1, 26)]           # 1..25 Sept, complete
    days.append(_day("2026-09-26", complete=False, paid=99))                         # today: never counted
    assert waterfall(days, "yesterday")["days"] == 1
    assert waterfall(days, "yesterday")["to"] == "2026-09-25"
    assert waterfall(days, "week")["days"] == 7
    assert waterfall(days, "days30")["days"] == 30
    month = waterfall(days, "month")
    assert month["days"] == 25 and month["from"] == "2026-09-01" and month["to"] == "2026-09-25"


def test_waterfall_unknown_period_raises():
    from pe_core.costs import waterfall
    with pytest.raises(ValueError):
        waterfall([_day("2026-09-21", paid=1.0)], "fortnight")


def test_waterfall_state_is_what_the_battery_and_powerengine_saved():
    from pe_core.costs import waterfall
    days = [_day("2026-09-21", none=10, solar=8, tariff=7, self_use_adj=6.5, actual_adj=4, carry=0.5)]
    by = {s["label"]: s["value"] for s in waterfall(days, "yesterday")["steps"]}
    assert by["PowerEngine"] == -2.5                   # 4.5 (actual with carry-over) against 7 (solar and tariff)


def test_waterfall_you_paid_and_no_solar_totals_are_unchanged_by_the_merge():
    """The old chain went none -> solar -> tariff -> self-use -> PowerEngine -> carry -> events -> paid."""
    from pe_core.costs import waterfall
    days = [_day("2026-09-21", none=10.111, solar=7.222, tariff=6.333, self_use_adj=4.444, actual_adj=3.111,
                 carry=0.501, events_metered=1.0, axle_income=0.4),
            _day("2026-09-22", none=12.126, solar=8.111, tariff=7.001, self_use_adj=5.501, actual_adj=4.201,
                 carry=-0.201)]
    steps = waterfall(days, "week")["steps"]
    assert steps[0]["value"] == round(10.111 + 12.126, 2)
    assert steps[-1]["value"] == round(3.111 + 0.501 + 1.0 - 0.4 + 4.201 - 0.201, 2)



def test_powerengine_figure_is_the_metered_cost_whatever_the_battery_did():
    """The waterfall's, the chart's and the table's 'PowerEngine' figure is actual_adj + carry: that is the metered
    cost of the normal half-hours (actual), because carry is exactly what actual_adj took off. The Costs page says
    so (energy bought for later counts on the day it was bought), so keep it true."""
    from pe_core.costs import day_scenarios
    r1 = rec(g_h=1.0, g_b=2.0, soc_start=30, soc_end=45)      # bought for later: the battery fills
    r2 = rec(b_h=1.0, soc_start=45, soc_end=40)               # and some of it is used
    records = _scenario_records([(r1, RT1), (r2, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=1.0)
    assert sc["carry"] != 0.0                                  # the battery really moved
    assert sc["actual_adj"] + sc["carry"] == pytest.approx(sc["actual"], abs=0.011)


def test_axle_owns_only_the_energy_it_exported():
    """6 Oct 2026: an Axle half-hour also held ordinary import, and all of it was charged to Axle."""
    from pe_core.costs import day_scenarios
    r1 = rec(s_h=1.0, soc_start=50, soc_end=50)
    # an Axle half-hour: 1.2 kWh exported, and 1.0 kWh of ordinary house load bought from the grid in the same slot
    r_axle = rec(g_h=1.0, b_e=1.2, soc_start=50, soc_end=50)
    r_axle["axle"] = True
    records = _scenario_records([(r1, RT1), (r_axle, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0)
    # Axle's own step is its payment alone: the export revenue plus £1 per kWh, both money in
    assert sc["events_metered"] == pytest.approx(-1.2 * 0.15, abs=0.001)
    assert sc["axle_income"] == pytest.approx(1.2 * 1.0, abs=0.001)
    # the ordinary import counts in the everyday scenarios (1 kWh house x standard / actual)
    assert sc["none"] == pytest.approx(0.30 + 0.30, abs=0.001)
    assert sc["tariff"] == pytest.approx(0.20, abs=0.001)
    # what was really paid is unchanged: all metered import less all metered export, less Axle's payment
    assert sc["paid"] == pytest.approx(1.0 * 0.20 - 1.2 * 0.15 - 1.2 * 1.0, abs=0.001)
    assert sc["actual"] == pytest.approx(1.0 * 0.20, abs=0.001)          # the export left the everyday figure


def test_axle_half_hour_layers_still_reconcile_and_keep_the_everyday_part():
    axle = rec(g_h=0.5, b_h=0.2, b_e=2.0, s_e=0.5)
    axle["axle"] = True
    records, _ = run(CASES + [(axle, Rates(PEAK, PEAK, CHEAP, EXP, False))])
    s = day_scenarios_free_summary(records)
    assert s["unexplained"] == pytest.approx(0, abs=0.02)
    ev = s["events"]["axle"]
    assert ev["kwh"] == pytest.approx(2.5)
    assert ev["metered"] == pytest.approx(-2.5 * EXP, abs=0.01)           # only its exported energy, at the export rate
    base, _ = run(CASES)
    assert s["s0"] > day_summary(base, complete=False)["s0"]              # the house load in that slot is everyday


def day_scenarios_free_summary(records):
    return day_summary(records, complete=False)


def test_free_power_half_hour_is_still_owned_whole():
    from pe_core.costs import day_scenarios
    r1 = rec(s_h=1.0, soc_start=50, soc_end=50)
    r_free = rec(g_h=1.0, soc_start=50, soc_end=50)
    r_free["free"] = True
    records = _scenario_records([(r1, RT1), (r_free, RT1)])
    sc = day_scenarios(records, capacity=10, eff=0.95, floor_soc=12, max_kw=5, includes_ev=False, standing=0.0)
    assert sc["none"] == pytest.approx(0.30)
    assert records[1]["v"]["act"] == 0 and records[1]["v"]["std"] > 0   # free to import, still worth the standard rate
    assert sc["events_metered"] == pytest.approx(0.0, abs=0.001)


def test_months_list_the_days_with_events_for_the_last_three_months(tmp_path):
    from pe_core.costbook import CostBook, cost_entity_states
    book = CostBook(str(tmp_path), UTC)
    today = T0.date()

    def summary(day, _today, **_):
        ev = {}
        if day in (today, today - timedelta(days=70), today - timedelta(days=200)):
            ev = {"axle": {"kwh": 3.456, "pay": 3.46, "gross": 6.9, "energy": 2.1, "net": 4.8, "metered": 0.3},
                  "free_power": {"kwh": 1.0, "net": 0.2, "metered": 0.0}}
        return {"actual": 1.0, "standing": 0.5, "s0": 2.0, "events": ev}
    book.summary = summary
    months = book.months(today)
    by = {m["month"]: m for m in months}
    book.recent = lambda *a, **k: []                  # the entity states do not need the daily list here
    assert by[today.strftime("%Y-%m")]["ev_days"] == [[today.isoformat(), 3.46, 6.9, 2.1, 4.8, 1.0, 0.2, 3.46]]
    old = (today - timedelta(days=200)).strftime("%Y-%m")
    assert by[old]["axle_kwh"] == 3.46 and "ev_days" not in by[old]            # older months keep only their totals
    assert by[today.strftime("%Y-%m")]["ev_days"] and all("ev_days" in by[k] for k in list(by)[-3:])
    attrs = cost_entity_states(book, today, months)["event_months"][1]
    assert attrs["names"] == {"event": "Axle"}


def test_the_peparts_split_of_a_day_adds_up_to_the_powerengine_step():
    """The card splits the PowerEngine step into energy carried in, the battery itself and PowerEngine's timing
    (peParts in the card); the three always add up to the waterfall's step for the day."""
    from pe_core.costs import daily_rows, waterfall
    day = {"date": "2026-10-07", "complete": True, "energy": {"battery_in": 13.2, "battery_out": 23.2},
           "scenarios": {"none": 4.23, "solar": 3.76, "tariff": 3.52, "self_use_adj": 1.56, "actual_adj": 1.24,
                         "carry": -0.7, "events_metered": 0.0, "axle_income": 0.0}}
    row = daily_rows([day])[0]
    assert (row["bin"], row["bout"]) == (13.2, 23.2)
    carried, plain = -row["carry"], row["tariff"] - row["self_use_adj"]
    timing = row["self_use_adj"] - row["actual_adj"]
    step = next(s["value"] for s in waterfall([day], "yesterday")["steps"] if s["label"] == "PowerEngine")
    assert round(carried + plain + timing, 2) == -step == 2.98
    assert (round(carried, 2), round(plain, 2), round(timing, 2)) == (0.70, 1.96, 0.32)


# --- the older days, packed by column (cost_history, _2, _3) ------------------------------------

def _daily_row(day, n=1.0):
    return {"date": day.isoformat(), "done": True, "none": 5.0 + n, "solar": 4.0, "tariff": 3.0, "actual_adj": 1.25,
            "carry": -0.12, "events_metered": 0.0, "axle_income": 0.0, "self_use_adj": 2.5, "bin": 40.5, "bout": 38.2}


def test_history_pack_holds_each_day_by_offset_and_field():
    from datetime import date

    from pe_core.costs import HISTORY_FIELDS, history_pack
    rows = [_daily_row(date(2026, 9, 11), 1), _daily_row(date(2026, 9, 12), 2), _daily_row(date(2026, 9, 14), 3)]
    p = history_pack(rows)                                         # 13 Sep has no record: its offset is skipped
    assert (p["from"], p["to"], p["days"], p["d"]) == ("2026-09-11", "2026-09-14", 3, [0, 1, 3])
    assert p["f"] == list(HISTORY_FIELDS) and len(p["x"]) == len(HISTORY_FIELDS)
    assert p["x"][p["f"].index("none")] == [6.0, 7.0, 8.0]
    assert history_pack([]) == {}


def test_the_older_days_are_split_newest_first_and_each_sensor_fits_the_attribute_limit():
    import json
    from datetime import date, timedelta

    from pe_core.costbook import (
        FLOW_KEYS,
        FLOW_WEEK_KEYS,
        HISTORY_DAILY_DAYS,
        HISTORY_KEYS,
        HISTORY_PER_SENSOR,
        WEEK_KEYS,
        history_entities,
    )
    today = date(2031, 12, 3)
    newest = today - timedelta(days=32)
    rows = [_daily_row(newest - timedelta(days=i), (i % 40) * 0.37) for i in range(1795, -1, -1)]   # five years
    rows = [{**r, "fl": [88.8] * 10} for r in rows]                                  # energy flows, on the large side
    out = history_entities(rows, today)
    assert list(out) == [*HISTORY_KEYS, *WEEK_KEYS, *FLOW_KEYS, *FLOW_WEEK_KEYS]
    for flows, figures in zip((*FLOW_KEYS, *FLOW_WEEK_KEYS), (*HISTORY_KEYS, *WEEK_KEYS), strict=True):
        assert out[flows][1]["d"] == out[figures][1]["d"]                            # the same days
        assert len(json.dumps(out[flows][1], separators=(",", ":"))) < 14_500, flows
    held = sum(sum(out[k][1]["x"][0]) for k in (*FLOW_KEYS, *FLOW_WEEK_KEYS))
    assert abs(held - 88.8 * len(rows)) < 1.0                                          # weeks add their days' flows up
    days = sum(out[k][0] for k in HISTORY_KEYS)
    assert HISTORY_DAILY_DAYS - 7 < days <= HISTORY_DAILY_DAYS and out["cost_history"][0] == HISTORY_PER_SENSOR
    assert out["cost_history"][1]["to"] == rows[-1]["date"]                       # the newest days come first
    oldest_day = min(out[k][1]["from"] for k in HISTORY_KEYS if out[k][0])
    assert date.fromisoformat(oldest_day).weekday() == 0                          # day by day starts on a Monday
    weeks = out["cost_history_weeks"][1], out["cost_history_weeks_2"][1]
    assert out["cost_history_weeks"][0] == 150 and out["cost_history_weeks_2"][0] > 30
    assert weeks[0]["to"] < oldest_day and date.fromisoformat(weeks[0]["to"]).weekday() == 0
    held = sum(sum(w["x"][w["f"].index("n")]) for w in weeks)
    assert days + held == len(rows)                                               # nothing lost, nothing twice
    total = sum(sum(out[k][1]["x"][0]) for k in (*HISTORY_KEYS, *WEEK_KEYS) if out[k][0])
    assert abs(total - sum(r["none"] for r in rows)) < 1.0
    for key in (*HISTORY_KEYS, *WEEK_KEYS):
        assert len(json.dumps(out[key][1], separators=(",", ":"))) < 14_500, key  # the limit is 16 KB
    assert history_entities([], today)["cost_history"] == (0, {})


def test_a_week_row_adds_up_its_days():
    from datetime import date

    from pe_core.costbook import week_rows
    rows = [_daily_row(date(2026, 9, 11), 1), _daily_row(date(2026, 9, 13), 2), _daily_row(date(2026, 9, 14), 3)]
    a, b = week_rows(rows)
    assert (a["date"], a["n"], b["date"], b["n"]) == ("2026-09-07", 2, "2026-09-14", 1)
    assert a["none"] == 13.0 and a["bin"] == 81.0 and a["done"] is True


def test_revaluing_reaches_back_400_days_unless_everything_is_asked_for(tmp_path):
    import json
    from datetime import date, timedelta

    from pe_core.costbook import CostBook
    book = CostBook(str(tmp_path), UTC)
    for back in (0, 399, 401, 1000):
        d = date(2030, 1, 1) - timedelta(days=back)
        (tmp_path / f"{d.isoformat()}.json").write_text(json.dumps([]))
    written = []
    import pe_core.costbook as cb
    real = cb._write_json
    cb._write_json = lambda path, data: written.append(path) or real(path, data)
    try:
        args = dict(capacity=18, eff=0.95, floor_soc=12, max_kw=4.8, includes_ev=True)
        book.revalue(**args)
        near = [p for p in written if not p.endswith("state.json")]
        written.clear()
        book.revalue(full=True, **args)
        every = [p for p in written if not p.endswith("state.json")]
    finally:
        cb._write_json = real
    assert len(near) == 2 and len(every) == 4


def test_cost_entity_states_publishes_days_before_the_waterfall_window_as_history(tmp_path):
    from datetime import date, timedelta

    from pe_core.costbook import KEEP_DAYS, WATERFALL_WINDOW_DAYS, CostBook, cost_entity_states
    today = date(2026, 12, 2)
    book = CostBook(str(tmp_path), UTC)
    first = today - timedelta(days=82)                       # 11 Sep

    def summary(day, today_, *, scenario_params=None):
        if day < first or day == today - timedelta(days=40):                       # one day with no record
            return None
        return {"date": day.isoformat(), "complete": day < today_, "energy": {"battery_in": 40.5, "battery_out": 38.2},
                "scenarios": {k: 1.0 for k in ("none", "solar", "tariff", "actual_adj", "carry", "events_metered",
                                               "axle_income", "self_use_adj")},
                "steps": [], "actual": 1.0, "s0": 2.0}
    book.summary = summary
    sp = {"capacity": 18, "eff": 0.95, "floor_soc": 12, "max_kw": 4.8, "includes_ev": True}
    states = cost_entity_states(book, today, [], sp)
    assert states["cost_history_weeks"] == (0, {})                                 # nothing that old yet
    recent = states["cost_waterfall"][1]["daily"]
    assert recent[0]["date"] == (today - timedelta(days=WATERFALL_WINDOW_DAYS)).isoformat()   # as before
    n, packed = states["cost_history"]
    assert n == 50 and packed["from"] == first.isoformat()   # 51 days, one without a record
    assert packed["to"] == (today - timedelta(days=WATERFALL_WINDOW_DAYS + 1)).isoformat()   # the day before the window
    assert states["cost_history_2"] == (0, {}) and states["cost_history_3"] == (0, {})
    assert KEEP_DAYS > WATERFALL_WINDOW_DAYS
    assert "cost_history" not in cost_entity_states(book, today, [])                          # no config: no scenarios


def test_a_past_days_row_is_remembered_until_its_file_changes(tmp_path):
    from datetime import date

    from pe_core.costbook import CostBook
    book = CostBook(str(tmp_path), UTC)
    day, today = date(2026, 9, 1), date(2026, 12, 1)
    (tmp_path / "2026-09-01.json").write_text("[1]")
    calls = []
    book.summary = lambda d, t, scenario_params=None: calls.append(d) or {
        "date": d.isoformat(), "complete": True, "energy": {}, "scenarios": {"none": 1.0}}
    sp = {"capacity": 18.0, "eff": 0.95}
    first = book.day_row(day, today, sp)
    assert book.day_row(day, today, {"capacity": 18.01, "eff": 0.95}) == first and len(calls) == 1   # same to 0.1
    book.day_row(day, today, {"capacity": 17.0, "eff": 0.95})
    assert len(calls) == 2
    (tmp_path / "2026-09-01.json").write_text("[1, 2]")                              # re-valued or backfilled
    book.day_row(day, today, {"capacity": 17.0, "eff": 0.95})
    assert len(calls) == 3
