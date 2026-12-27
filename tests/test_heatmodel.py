"""The heat pump simulator's starting figures (pe_core/heatmodel.py)."""

from datetime import date, datetime, timedelta, timezone

from pe_core import heatmodel
from pe_core.planner import Params

TZ = timezone.utc


def _day(d: date, house=0.5, solar=0.1, seconds=1800.0, sold=0.25):
    start = datetime(d.year, d.month, d.day, tzinfo=TZ)
    return [{"start": (start + timedelta(minutes=30 * i)).isoformat(), "seconds": seconds, "house": house,
             "solar": solar, "b_e": sold, "export_rate": 0.15, "v": {"ovn": 0.07, "peak": 0.28}} for i in range(48)]


def test_daily_temps_keeps_gaps():
    hours = {f"2026-01-01T{h:02d}": 5.0 for h in range(24)} | {"2026-01-02T00": 9.0}
    out = heatmodel.daily_temps(hours, date(2026, 1, 1), date(2026, 1, 2))
    assert out == {"start": "2026-01-01", "values": [5.0, None]}


def test_house_use_splits_at_the_cheap_window_and_skips_half_days():
    days = {"2026-09-01": _day(date(2026, 9, 1)), "2026-09-02": _day(date(2026, 9, 2), house=9, seconds=600)}
    out = heatmodel.house_use(days, set(range(12)), TZ)
    assert out["days"] == 1
    assert (out["house_night_kwh"], out["house_day_kwh"]) == (6.0, 18.0)
    assert out["sold_kwh_day"] == 12.0
    assert (out["cheap_p"], out["peak_p"], out["export_p"]) == (7.0, 28.0, 15.0)
    average = sum(heatmodel.SOLAR_SHAPE) / 12
    assert out["solar_year_kwh_day"] == round(4.8 / 11 * average, 1)      # September is a better month than average


def test_build_with_nothing_recorded_still_gives_the_battery():
    out = heatmodel.build({}, set(), TZ, Params(capacity_kwh=18, max_charge_kw=5, min_reserve_soc=10), {},
                          date(2026, 12, 27))
    assert (out["battery_kwh"], out["charge_kw"], out["usable"], out["cheap_hours"]) == (18, 5, 0.9, None)
    assert len(out["temps"]["values"]) == 365


def test_your_prices_with_and_without_smart_slots():
    day = _day(date(2026, 9, 1))
    for r in day:
        r["v"] |= {"act": 0.07, "std": 0.28}
        r["standing"] = 0.5
    out = heatmodel.own_prices({"2026-09-01": day}, TZ)
    assert out["own"]["prices"][20] == 7.0 and out["own"]["without_slots"][20] == 28.0
    assert out["own"]["standing_p"] == 50.0
    assert round(sum(out["house_shape"]), 2) == 1.0


def test_tariff_prices_come_from_the_held_rates():
    ref = {"supplier": "x", "tariff": "E-1R-A-A", "product": "A", "name": "A"}
    scns = [{"id": "current", "import": None},
            {"id": "x:A", "name": "A (your export rate)", "import": ref, "export": None, "notes": ""},
            {"id": "x:B", "name": "B", "import": {**ref, "tariff": "none"}, "export": None, "notes": ""}]
    held = {"x__E-1R-A-A__standard-unit-rates": {"windows": [{"from": "2026-01-01T00:00:00Z", "to": None, "p": 20.0}]},
            "x__E-1R-A-A__standing-charges": {"windows": [{"from": "2026-01-01T00:00:00Z", "to": None, "p": 45.0}]}}
    out = heatmodel.tariff_prices(scns, ["current", "x:A", "x:B"], lambda k: held.get(k, {}), [],
                                  datetime(2026, 12, 27, tzinfo=TZ), TZ)
    assert [t["name"] for t in out] == ["A (your export rate)"]           # one without rates is left out
    assert out[0]["prices"] == [20.0] * 48 and out[0]["standing_p"] == 45.0 and out[0]["export_p"] is None
