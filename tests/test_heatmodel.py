"""The heat pump simulator's starting figures (pe_core/heatmodel.py)."""

from datetime import date, datetime, timedelta, timezone

from pe_core import heatmodel
from pe_core.planner import Params

TZ = timezone.utc


def _day(d: date, house=0.5, solar=0.1, seconds=1800.0):
    start = datetime(d.year, d.month, d.day, tzinfo=TZ)
    return [{"start": (start + timedelta(minutes=30 * i)).isoformat(), "seconds": seconds, "house": house,
             "solar": solar, "export_rate": 0.15, "v": {"ovn": 0.07, "peak": 0.28}} for i in range(48)]


def test_daily_temps_keeps_gaps():
    hours = {f"2026-01-01T{h:02d}": 5.0 for h in range(24)} | {"2026-01-02T00": 9.0}
    out = heatmodel.daily_temps(hours, date(2026, 1, 1), date(2026, 1, 2))
    assert out == {"start": "2026-01-01", "values": [5.0, None]}


def test_house_use_splits_at_the_cheap_window_and_skips_half_days():
    days = {"2026-09-01": _day(date(2026, 9, 1)), "2026-09-02": _day(date(2026, 9, 2), house=9, seconds=600)}
    out = heatmodel.house_use(days, set(range(12)), TZ)
    assert out["days"] == 1
    assert (out["house_night_kwh"], out["house_day_kwh"]) == (6.0, 18.0)
    assert (out["cheap_p"], out["peak_p"], out["export_p"]) == (7.0, 28.0, 15.0)
    average = sum(heatmodel.SOLAR_SHAPE) / 12
    assert out["solar_year_kwh_day"] == round(4.8 / 11 * average, 1)      # September is a better month than average


def test_build_with_nothing_recorded_still_gives_the_battery():
    out = heatmodel.build({}, set(), TZ, Params(capacity_kwh=18, max_charge_kw=5, min_reserve_soc=10), {},
                          date(2026, 12, 27))
    assert (out["battery_kwh"], out["charge_kw"], out["usable"], out["cheap_hours"]) == (18, 5, 0.9, None)
    assert len(out["temps"]["values"]) == 365
