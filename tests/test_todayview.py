"""Today's half-hours for the new dashboard (pe_core/todayview.py)."""

from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from pe_core.energy import HalfHour, Recorder
from pe_core.readings import Readings
from pe_core.todayview import day_bounds, today_view

UK = ZoneInfo("Europe/London")


def _rec(i, **kw):
    start = datetime(2026, 12, 13, tzinfo=timezone.utc) + timedelta(minutes=30 * i)
    return {"start": start.isoformat(), "soc_end": 40.4, "solar": 0.5, "house": 0.3, "car": 0.0, "grid_import": 0.2,
            "grid_export": 0.5, "import_rate": 0.3028, "cmd": "self_use", **kw}


def _slot(i, price=0.0666, slot_price=None):
    start = datetime(2026, 12, 13, tzinfo=timezone.utc) + timedelta(minutes=30 * i)
    return SimpleNamespace(slot=SimpleNamespace(start=start, price=price, slot_price=slot_price, solar_kwh=0.0,
                                                load_kwh=0.45, free=False),
                           soc_end=91.5, grid_import=1.5, grid_export=0.0,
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


def test_the_price_is_the_one_the_half_hour_was_priced_at_and_a_change_shows_what_ran_longest():
    now = datetime(2026, 12, 13, 5, 10, tzinfo=timezone.utc)
    # the last reading seen (import_rate) is the next half-hour's dear one; the record was priced at the cheap one
    view = today_view([_rec(8, import_rate=0.28841, v={"act": 0.0666}, cmd="mixed", cmd_main="export"),
                       _rec(9, cmd="mixed")], [], now, UK)
    assert view["price"][8] == 6.66 and view["act"][8] == "export"
    assert view["act"][9] == "mixed"                                          # recorded before this was kept


def test_free_power_ahead_costs_nothing_on_the_chart():
    now = datetime(2026, 12, 13, 5, 10, tzinfo=timezone.utc)
    free = _slot(11)
    free.slot.free = True
    assert today_view([], [free], now, UK)["price"][11] == 0.0


def test_the_reading_that_closes_a_half_hour_keeps_its_prices_to_itself():
    rec = Recorder()
    t0 = datetime(2026, 12, 13, 22, 30, tzinfo=timezone.utc)
    paid = dict(import_rate=0.0666, grid_power=1000.0, battery_power=0.0, house_power=1000.0, battery_soc=50.0)
    for s in range(0, 1800, 30):
        assert rec.add(Readings(now=t0 + timedelta(seconds=s), **paid)) is None
    done = rec.add(Readings(now=t0 + timedelta(seconds=1810), **{**paid, "import_rate": 0.0, "free_active": True}))
    assert (done.free, done.import_rate) == (False, 0.0666)
    assert done.seconds == pytest.approx(1800)                      # its last seconds still counted
    assert rec.current.free


def test_a_half_hour_keeps_how_long_each_action_ran():
    hh = HalfHour(datetime(2026, 12, 13, tzinfo=timezone.utc))
    r = Readings(now=hh.start, battery_soc=50.0)
    hh.note("grid_charge", 5.0)
    hh.add(r, 10)
    hh.note("export", 5.0)                                     # switches a few seconds in
    hh.add(r, 1790)
    assert (hh.cmd, hh.as_dict()["cmd_main"]) == ("mixed", "export")
    steady = HalfHour(hh.start)
    steady.note("export", 5.0)
    steady.add(r, 1800)
    assert steady.cmd == "export" and "cmd_main" not in steady.as_dict()


def test_days_when_the_clocks_change():
    assert day_bounds(datetime(2026, 3, 29).date(), UK)[1] == 46
    assert day_bounds(datetime(2026, 10, 25).date(), UK)[1] == 50


def test_an_earlier_day_is_all_recorded_with_no_plan_and_no_now():
    now = datetime(2026, 12, 15, 12, 10, tzinfo=timezone.utc)
    view = today_view([_rec(8), _rec(46)], [_slot(30)], now, UK, date(2026, 12, 13))
    assert view["date"] == "2026-12-13" and view["past"] is True and view["now"] == 47
    assert view["soc"][8] is not None and view["soc"][46] is not None and view["soc"][30] is None   # no plan
    assert "past" not in today_view([_rec(8)], [], now, UK)


def test_a_later_day_is_all_plan_as_far_as_it_reaches():
    now = datetime(2026, 12, 12, 23, 40, tzinfo=timezone.utc)
    view = today_view([], [_slot(0), _slot(9)], now, UK, date(2026, 12, 13))
    assert view["date"] == "2026-12-13" and view["future"] is True and view["now"] == 0 and "past" not in view
    assert (view["soc"][0], view["soc"][9], view["soc"][10]) == (92, 92, None)
    assert "future" not in today_view([], [], now, UK)


def test_the_app_offers_tomorrow_only_when_the_plan_reaches_it():
    from powerengine import TODAY_DAY_EVENT, PowerEngine
    today = datetime.now(timezone.utc).astimezone(UK).date()
    tomorrow = today + timedelta(days=1)
    start = day_bounds(tomorrow, UK)[0]
    slot = _slot(0)
    slot.slot.start = start
    for slots, latest in (([slot], tomorrow), ([], today)):
        sent = {}
        app = SimpleNamespace(costbook=SimpleNamespace(day_records=lambda d: [], recorded_days=lambda: []), tz=UK,
                              plan=SimpleNamespace(slots=slots), _today_earliest=(None, ""), _today_date=None,
                              _today_day_sent=None, _get_publisher=lambda: True, _warn_daily=pytest.fail,
                              _publish_if_changed=lambda key, state, attrs, to=sent: to.update({key: (state, attrs)}))
        app._publish_today = lambda app=app: PowerEngine._publish_today(app)
        app._engine_name = lambda: "v1"
        app._shown_plan_slots = lambda now, app=app: PowerEngine._shown_plan_slots(app, now)
        PowerEngine._publish_today(app)
        assert sent["state_today"][1]["latest"] == latest.isoformat()
        PowerEngine._on_today_day(app, TODAY_DAY_EVENT, {"date": tomorrow.isoformat()}, {})
        assert sent["state_today_day"][0] == tomorrow.isoformat() and sent["state_today_day"][1]["future"] is True
