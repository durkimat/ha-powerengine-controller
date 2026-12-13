"""Today's half-hours for the new dashboard (pe_core/todayview.py)."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from zoneinfo import ZoneInfo

from pe_core.todayview import day_bounds, today_view

UK = ZoneInfo("Europe/London")


def _rec(i, **kw):
    start = datetime(2026, 12, 13, tzinfo=timezone.utc) + timedelta(minutes=30 * i)
    return {"start": start.isoformat(), "soc_end": 40.4, "solar": 0.5, "house": 0.3, "car": 0.0, "grid_import": 0.2,
            "grid_export": 0.5, "import_rate": 0.3028, "cmd": "self_use", **kw}


def _slot(i, price=0.0666, slot_price=None):
    start = datetime(2026, 12, 13, tzinfo=timezone.utc) + timedelta(minutes=30 * i)
    return SimpleNamespace(slot=SimpleNamespace(start=start, price=price, slot_price=slot_price, solar_kwh=0.0,
                                                load_kwh=0.45), soc_end=91.5, grid_import=1.5, grid_export=0.0,
                           action="grid_charge")


def test_recorded_then_planned_and_nothing_made_up():
    now = datetime(2026, 12, 13, 5, 10, tzinfo=timezone.utc)                    # half-hour 10 is running
    view = today_view([_rec(8), _rec(10)], [_slot(9), _slot(10), _slot(11, slot_price=0.07), _slot(60)], now, UK)
    assert view["date"] == "2026-12-13" and view["now"] == 10 and len(view["soc"]) == 48
    assert (view["soc"][8], view["grid"][8], view["price"][8], view["act"][8]) == (40, -0.3, 30.28, "self_use")
    assert view["soc"][9] is None                                               # over, and not recorded: not invented
    assert (view["soc"][10], view["act"][10]) == (92, "grid_charge")           # the running one is the plan's
    assert view["price"][11] == 7.0 and view["car"][11] is None
    assert view["soc"][12] is None


def test_days_when_the_clocks_change():
    assert day_bounds(datetime(2026, 3, 29).date(), UK)[1] == 46
    assert day_bounds(datetime(2026, 10, 25).date(), UK)[1] == 50
