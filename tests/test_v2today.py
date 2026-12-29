"""Engine v2's expected path as the Today chart's half-hours (pe_core/v2today.py)."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from pe_core import v2today
from pe_core.engine_v2.types import BatteryFacts, Segment, Spread

UK = timezone.utc
T0 = datetime(2026, 12, 29, 23, 0, tzinfo=timezone.utc)
FLAT = Spread(0.0, 0.0, 0.0)


def _h(n):
    return T0 + timedelta(hours=n)


def _vr():
    """An hour free (charge), then an hour sold, then the house on its own at the day rate."""
    def seg(a, b, p, free=False):
        load = 0.3 * (b - a)
        return Segment(_h(a), _h(b), p, 15.0, FLAT, Spread(load, load, load), free=free)

    items = [SimpleNamespace(mode=m, start=_h(a), end=_h(b)) for m, a, b in
             (("charge", 0, 1), ("export", 1, 2), ("self_use", 2, 3))]
    mid = [50.0, 55.0, 60.0, 65.0, 70.0, 65.0, 60.0, 55.0, 50.0, 49.5, 49.0, 48.5, 48.0]
    segments = (seg(0, 1, 0.0, True), seg(1, 2, 0.0, True), seg(2, 3, 28.84))
    return SimpleNamespace(forecast=SimpleNamespace(segments=segments), timeline=items,
                           path={"start": T0.isoformat(), "step_min": 15, "mid": mid})


def test_half_hours_follow_the_expected_path():
    facts = BatteryFacts(capacity_kwh=20.0, eta_charge=1.0, eta_discharge=1.0)
    out = v2today.plan_slots(_vr(), facts, T0 + timedelta(seconds=3))
    assert [s.action for s in out] == ["grid_charge", "grid_charge", "export", "export", "self_use", "self_use"]
    assert [round(s.soc_end) for s in out] == [60, 70, 60, 50, 49, 48]
    assert out[0].slot.free and out[0].slot.price == 0.0 and out[4].slot.price == pytest.approx(0.2884)
    assert out[0].grid_import == pytest.approx(2.15, abs=0.02)            # 2 kWh into the battery and the house
    assert out[2].grid_export == pytest.approx(1.85, abs=0.02)


def test_what_comes_after_the_running_mode():
    assert v2today.next_changes(_vr(), T0, UK) == "sell 00:00–01:00 tomorrow, then self-use 01:00–02:00 tomorrow"


def test_nothing_before_the_first_values():
    assert v2today.plan_slots(None, BatteryFacts(), T0) == [] and v2today.next_changes(None, T0, UK) == ""


def test_a_real_solve_gives_a_whole_day_of_half_hours():
    """The same shapes engine v2 publishes: free power ahead, then the day rate."""
    from test_engine_v2_value import FACTS, seg, solve

    segs = [seg(i, imp=0.0 if i < 14 else 28.84, free=i < 14) for i in range(48)]
    vr = solve(segs, soc=75.0)
    out = v2today.plan_slots(vr, FACTS, vr.made_at)
    assert len(out) >= 40 and all(FACTS.hard_floor_soc - 1 <= s.soc_end <= 100.1 for s in out)
    assert out[0].action == "grid_charge" and out[0].slot.price == 0.0
    assert v2today.next_changes(vr, vr.made_at, UK)
