"""Engine v2, layer 4: rules and limits (docs/plans/engine-v2.md section 7)."""

from dataclasses import replace
from datetime import timedelta

from test_engine_v2_observe import SETTINGS, T0, readings, segment

from pe_core.engine_v2 import rules
from pe_core.engine_v2.settings import V2Settings, catalogue
from pe_core.engine_v2.types import (
    CHARGE,
    EVENT,
    EXPORT,
    FREE,
    HOLD,
    SELF_USE,
    BatteryFacts,
    Observation,
    Situation,
)
from pe_core.override import Override


def obs(level=50.0, car=False):
    return Observation(now=T0, level_reported=level, level_filtered=level, net_load_kw=0.5, car_charging=car,
                       data_ok=True)


def now_limits(level=50.0, car=False, facts=None, settings=SETTINGS, situation=None, seg=None, **rd):
    situation = situation or Situation(active=True)
    return rules.limits_now(situation, obs(level, car), seg, facts or BatteryFacts(), settings,
                            readings(T0, **rd))


def test_normal_allows_self_use_hold_charge_and_export_only_with_arbitrage():
    lim = now_limits()
    assert lim.allowed == {SELF_USE, HOLD, CHARGE} and lim.forced is None and lim.rule == "normal"
    assert now_limits(settings=V2Settings(arbitrage=True)).allowed == {SELF_USE, HOLD, CHARGE, EXPORT}


def test_not_active_is_still_decided_in_the_same_way():
    assert now_limits(situation=Situation(active=False, mode_reason="Passive")).allowed == {SELF_USE, HOLD, CHARGE}


def test_a_grid_event_forces_export_down_to_the_hard_floor_plus_margin():                # B14a
    facts = BatteryFacts(hard_floor_soc=10.0)
    s = V2Settings(reserve_soc=25.0, hard_floor_margin_pct=1.0)
    lim = now_limits(level=30.0, facts=facts, settings=s, axle_active=True)
    assert lim.forced == EVENT and lim.floor_soc == 11.0 and lim.rule == "event"
    assert "25%" in lim.reason and "11%" in lim.reason
    assert rules.event_floor(facts, s) == 11.0


def test_events_off_means_no_forced_event():
    lim = now_limits(settings=V2Settings(events=False), axle_active=True)
    assert lim.forced is None


def test_the_reserve_removes_every_discharge_mode_outside_events():                     # B14
    s = V2Settings(reserve_soc=20.0, arbitrage=True)
    lim = now_limits(level=20.0, settings=s)
    assert lim.allowed == {HOLD, CHARGE} and lim.rule == "reserve" and "20%" in lim.reason
    assert now_limits(level=21.0, settings=s).allowed == {SELF_USE, HOLD, CHARGE, EXPORT}


def test_reserve_latch_needs_the_level_band_above_it_before_discharging_again():
    s = V2Settings(reserve_soc=20.0)                        # the band is rules.LEVEL_BAND_PCT (1 point)
    assert now_limits(level=20.5, settings=s).allowed >= {SELF_USE}
    lim = rules.limits_now(Situation(active=True), obs(20.5), None, BatteryFacts(), s, readings(T0),
                           reserve_latched=True)
    assert SELF_USE not in lim.allowed
    lim = rules.limits_now(Situation(active=True), obs(21.2), None, BatteryFacts(), s, readings(T0),
                           reserve_latched=True)
    assert SELF_USE in lim.allowed


def test_the_floor_is_the_higher_of_reserve_and_hard_floor():
    assert now_limits(facts=BatteryFacts(hard_floor_soc=15.0), settings=V2Settings(reserve_soc=12.0)).floor_soc == 15.0
    assert now_limits(settings=V2Settings(reserve_soc=30.0)).floor_soc == 30.0


def test_car_charging_allows_only_hold_and_charge():                                    # B7
    lim = now_limits(car=True, ev_plug="Charging", ev_power=7000.0)
    assert lim.allowed == {HOLD, CHARGE} and lim.rule == "car" and "never feeds the car" in lim.reason
    lim = now_limits(car=True, situation=Situation(active=True, house_load_includes_ev=False))
    assert lim.allowed == {SELF_USE, HOLD, CHARGE}


def test_car_and_reserve_together_still_hold():
    lim = now_limits(level=12.0, car=True)
    assert lim.allowed == {HOLD, CHARGE} and lim.rule == "car"


def test_override_forces_its_mode_and_keeps_the_reserve_for_discharge():                 # B19
    for v1_mode, mode in (("self_use", SELF_USE), ("hold", HOLD), ("grid_charge", CHARGE), ("export", EXPORT)):
        sit = Situation(active=True, override=Override(v1_mode, T0 + timedelta(hours=1), T0))
        lim = now_limits(situation=sit, settings=V2Settings(reserve_soc=20.0))
        assert lim.forced == mode and lim.allowed == {mode} and lim.floor_soc == 20.0 and lim.rule == "override"
        assert lim.ceiling_soc == 100.0 and "override" in lim.reason.lower()


def test_override_charge_takes_the_charge_ceiling():
    sit = Situation(active=True, override=Override("grid_charge", None, T0))
    assert now_limits(situation=sit, settings=V2Settings(charge_ceiling_soc=90)).ceiling_soc == 90


def test_a_grid_event_beats_an_override_and_free_power_comes_after_it():
    sit = Situation(active=True, override=Override("hold", None, T0))
    assert now_limits(situation=sit, axle_active=True).forced == EVENT
    assert now_limits(situation=sit, free_active=True).forced == HOLD
    lim = now_limits(free_active=True)
    assert lim.forced == FREE and lim.ceiling_soc == 100.0
    assert now_limits(free_active=True, settings=V2Settings(free_power=False)).forced is None


def test_caps_only_when_below_the_batterys_own_limit():
    assert now_limits().charge_cap_kw is None and now_limits().discharge_cap_kw is None
    lim = now_limits(facts=BatteryFacts(bms_charge_kw=2.0, bms_discharge_kw=1.5))
    assert lim.charge_cap_kw == 2.0 and lim.discharge_cap_kw == 1.5
    assert now_limits(facts=BatteryFacts(bms_charge_kw=4.8)).charge_cap_kw is None
    assert now_limits(facts=BatteryFacts(charge_factor=0.5)).charge_cap_kw == 2.4     # no battery limit: cold fallback


def test_cold_factor_does_not_cap_the_command_when_the_battery_limit_is_known():
    f = BatteryFacts(charge_factor=0.2, bms_charge_kw=5.2)
    assert now_limits(facts=f).charge_cap_kw is None                   # the battery asks for nothing less
    assert rules.limits_for(segment(T0, charge_factor=0.2), f, SETTINGS).charge_cap_kw is None
    f = BatteryFacts(charge_factor=0.2, bms_charge_kw=2.0)
    assert now_limits(facts=f).charge_cap_kw == 2.0                    # the battery's own limit still wins


def test_fuse_headroom_is_live_house_and_car_less_the_sun():
    facts = BatteryFacts(fuse_kw=8.0)
    lim = now_limits(facts=facts, house_power=6000.0, solar_power=1000.0)
    assert abs(lim.charge_cap_kw - 3.0) < 1e-9
    lim = now_limits(facts=facts, car=True, house_power=500.0, solar_power=0.0, ev_plug="Charging", ev_power=5000.0)
    assert abs(lim.charge_cap_kw - 2.5) < 1e-9
    assert now_limits(facts=facts, house_power=500.0).charge_cap_kw is None


def test_limits_for_matches_limits_now_for_the_same_situations():
    t = T0
    facts = BatteryFacts(hard_floor_soc=10.0)
    s = V2Settings(reserve_soc=25.0, arbitrage=True, hold_use="any time")
    normal = rules.limits_for(segment(t), facts, s)
    assert normal.allowed == {SELF_USE, HOLD, CHARGE, EXPORT} and normal.floor_soc == 25.0
    ev = rules.limits_for(segment(t, event=True), facts, s)
    assert ev.forced == EVENT and ev.floor_soc == 11.0
    assert rules.limits_for(segment(t, event=True), facts, V2Settings(events=False)).forced is None
    assert rules.limits_for(segment(t, free=True), facts, s).forced == FREE
    manual = rules.limits_for(segment(t, manual=CHARGE), facts, s)
    assert manual.forced == CHARGE and manual.allowed == {CHARGE}
    car = rules.limits_for(segment(t, car_kw=7.0), facts, s)
    assert car.allowed == {HOLD, CHARGE}
    assert rules.limits_for(segment(t, car_kw=7.0), facts, s, house_load_includes_ev=False).allowed >= {SELF_USE}
    # the same answers from the live side
    live = now_limits(facts=facts, settings=s, axle_active=True)
    assert (live.forced, live.floor_soc) == (ev.forced, ev.floor_soc)
    assert now_limits(facts=facts, settings=s).allowed == normal.allowed


def test_limits_for_fuse_cap_uses_the_forecast_net_house_load():
    facts = BatteryFacts(fuse_kw=12.0)
    seg = segment(T0, hours=0.5, load=3.0, solar=0.0, car_kw=7.0)         # 6 kW house + 7 kW car in the half-hour
    assert rules.limits_for(seg, facts, SETTINGS).charge_cap_kw == 0.0
    seg = segment(T0, hours=0.5, load=1.0, solar=0.0)
    assert rules.limits_for(seg, facts, SETTINGS).charge_cap_kw is None       # 10 kW of room: no cap


def test_limits_for_cold_segment_caps_the_charge():
    seg = segment(T0, charge_factor=0.5)
    assert rules.limits_for(seg, BatteryFacts(), SETTINGS).charge_cap_kw == 2.4


def test_the_ceiling_is_the_setting():
    assert now_limits(settings=V2Settings(charge_ceiling_soc=88)).ceiling_soc == 88
    assert rules.limits_for(segment(T0), BatteryFacts(), V2Settings(charge_ceiling_soc=88)).ceiling_soc == 88


def test_hold_use_cheap_times_takes_hold_away_by_day_but_not_at_cheap_times_the_car_or_the_reserve():
    facts = BatteryFacts()
    by_day = segment(T0)
    for seg, hold in ((by_day, False), (segment(T0, overnight=True), True),
                      (segment(T0, slot_prob=0.8, slot_import_p=6.99), True), (None, True)):
        lim = rules._core(SETTINGS, facts, event=False, manual=None, free=False, car=False, level=None,
                          charge_factor=1.0, house_kw=None, solar_kw=None, car_kw=0.0, cheap=rules._cheap(seg))
        assert (HOLD in lim.allowed) is hold and SELF_USE in lim.allowed
    car = rules.limits_for(segment(T0, car_kw=7.0), facts, SETTINGS)
    assert car.allowed == frozenset({HOLD, CHARGE})
    assert HOLD in rules.limits_for(by_day, facts, replace(SETTINGS, hold_use="any time")).allowed
    low = now_limits(level=12.0, seg=by_day)
    assert HOLD in low.allowed                                   # the reserve still holds


def test_hold_use_is_a_setting_in_the_first_section():
    cat = catalogue()
    assert "hold_use" in {s["key"]: s["keys"] for s in cat["sections"]}["allowed"]
    assert cat["values"]["hold_use"] == "cheap times"


def _core(settings, **kw):
    args = dict(event=False, manual=None, free=False, car=False, level=None, charge_factor=1.0, house_kw=None,
                solar_kw=None, car_kw=0.0)
    return rules._core(settings, BatteryFacts(), **{**args, **kw})


def test_hold_use_car_and_reserve_takes_hold_away_everywhere_else():
    s = replace(SETTINGS, arbitrage=True, hold_use="car and reserve")
    for cheap in (True, False):
        lim = _core(s, cheap=cheap)
        assert lim.allowed == {SELF_USE, CHARGE, EXPORT}
    assert _core(s, car=True, car_kw=7.0).allowed == {HOLD, CHARGE}
    low = _core(s, level=12.0)
    assert HOLD in low.allowed and SELF_USE not in low.allowed and low.rule == "reserve"
    assert HOLD in _core(replace(s, hold_use="any time")).allowed  # off: as before


def test_free_arbitrage_lets_a_free_session_charge_or_sell_and_off_still_forces_the_charge():
    s = replace(SETTINGS, free_power=True, arbitrage=True)
    assert _core(s, free=True).forced == FREE
    s = replace(s, free_arbitrage=True)
    lim = _core(s, free=True)
    assert lim.forced is None and lim.allowed == {CHARGE, EXPORT} and lim.ceiling_soc == 100.0 and lim.rule == "free"
    assert _core(s, free=True, car=True, car_kw=7.0).allowed == {HOLD, CHARGE}
    assert _core(replace(s, arbitrage=False), free=True).allowed == {CHARGE}


# --- no grid charge at a dear rate (charge_max_import_p) ---------------------------------------------------------
CAP15 = V2Settings(charge_max_import_p=15.0)


def test_no_grid_charge_above_the_price_limit_in_the_plan_and_now():
    dear = segment(T0, import_p=28.84)
    assert CHARGE not in rules.limits_for(dear, BatteryFacts(), CAP15).allowed
    assert CHARGE not in now_limits(settings=CAP15, seg=dear).allowed
    assert CHARGE in rules.limits_for(segment(T0, import_p=6.66), BatteryFacts(), CAP15).allowed
    assert CHARGE in rules.limits_for(dear, BatteryFacts(), V2Settings()).allowed          # 0: off


def test_a_smart_slot_that_may_happen_keeps_charging_allowed():
    slot = segment(T0, import_p=28.84, slot_prob=0.3, slot_import_p=6.66)
    assert CHARGE in rules.limits_for(slot, BatteryFacts(), CAP15).allowed
    assert CHARGE in now_limits(settings=CAP15, seg=slot).allowed


def test_the_price_limit_leaves_free_power_events_and_overrides_alone():
    dear = segment(T0, import_p=28.84)
    free = rules.limits_for(replace(dear, free=True), BatteryFacts(), replace(CAP15, free_arbitrage=True))
    assert CHARGE in free.allowed and free.rule == "free"
    assert rules.limits_for(replace(dear, event=True), BatteryFacts(), CAP15).forced == EVENT
    sit = Situation(active=True, override=Override("grid_charge", T0 + timedelta(hours=1), T0))
    assert now_limits(situation=sit, settings=CAP15, seg=dear).forced == CHARGE
    assert now_limits(car=True, settings=CAP15, seg=dear).allowed == {HOLD}   # the car holds the battery


# ---- the car at a cheap rate: charge to the highest grid charge, then hold -----------------------
CAPPED = V2Settings(charge_max_import_p=15.0, charge_ceiling_soc=95)


def test_the_car_at_a_cheap_live_price_forces_a_charge_even_when_the_plan_still_has_the_dear_one():
    # 30 Nov 20:00: the slot's 6.66p was live while the plan's segment still said 28.84p
    lim = now_limits(level=14.0, car=True, settings=CAPPED, seg=segment(T0, import_p=28.84), import_rate=0.0666)
    assert lim.forced == CHARGE and lim.rule == "car_charge" and lim.ceiling_soc == 95


def test_the_car_at_a_dear_price_still_only_holds_or_charges():
    lim = now_limits(level=50.0, car=True, settings=CAPPED, seg=segment(T0, import_p=28.84), import_rate=0.2884)
    assert lim.forced is None and lim.allowed == {HOLD} and lim.rule == "car"


def test_the_car_at_a_cheap_rate_beats_the_reserve():
    lim = now_limits(level=12.0, car=True, settings=CAPPED, import_rate=0.07)
    assert lim.forced == CHARGE


def test_with_no_highest_price_the_car_charges_the_battery_only_at_cheap_times():
    s = V2Settings(charge_max_import_p=0)
    assert now_limits(car=True, settings=s, seg=segment(T0, overnight=True), import_rate=0.07).forced == CHARGE
    assert now_limits(car=True, settings=s, seg=segment(T0), import_rate=0.30).forced is None
    assert now_limits(car=True, settings=s, seg=None, import_rate=0.30).forced is None


def test_the_plan_applies_the_same_car_rule_to_the_running_half_hour():
    cheap = segment(T0, import_p=28.84, slot_prob=1.0, slot_import_p=6.66, car_kw=7.0)
    assert rules.limits_for(cheap, BatteryFacts(), CAPPED).forced == CHARGE
    assert rules.limits_for(segment(T0, import_p=28.84, car_kw=7.0), BatteryFacts(), CAPPED).forced is None


def test_an_override_still_wins_over_the_car_rule():
    sit = Situation(active=True, override=Override("hold", None, T0))
    assert now_limits(car=True, settings=CAPPED, situation=sit, import_rate=0.07).forced == HOLD
