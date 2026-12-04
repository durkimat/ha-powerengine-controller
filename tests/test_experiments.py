"""The nightly optimisation tests (pe_core/compare/experiments.py): variants, the saved result and the tally."""
import json
from datetime import date, timedelta

from pe_core.adapters import kraken
from pe_core.compare import experiments as x
from pe_core.compare.schedule import Scheduler
from pe_core.engine_v2 import value


def result(day, base, other, status="ok"):
    rows = {k: {"adj_cost": base if k == x.BASE else other, "changes": 30 if k == x.BASE else 25,
                "flips": 3 if k == x.BASE else 1, "min_soc": 20, "floor_h": 0.5, "errors": 0}
            for k, *_ in x.VARIANTS}
    return {"version": 1, "day": day, "status": status, "reason": "", "variants": rows if status == "ok" else {}}


def test_the_changes_under_test_are_off_in_the_running_engine_and_put_back_afterwards():
    assert (value.TIE_P, kraken.SLOT_PRICE, kraken.SLOT_GRACE_S) == (0.0, 0, 0)
    assert x.VARIANTS[0][0] == x.BASE and x.VARIANTS[0][3] == ()
    with x.trying(x.VARIANTS[-1][3]):
        assert (value.TIE_P, kraken.SLOT_PRICE, kraken.SLOT_GRACE_S) == (1.0, 1, 360)
    assert (value.TIE_P, kraken.SLOT_PRICE, kraken.SLOT_GRACE_S) == (0.0, 0, 0)


def test_the_tally_adds_up_the_counted_days_as_money_saved(tmp_path):
    x.write(str(tmp_path), result("2026-12-06", -1.00, -1.10))
    x.write(str(tmp_path), result("2026-12-07", 0.50, 0.55))
    x.write(str(tmp_path), result("2026-12-08", 0, 0, "skipped"))
    state, a = x.tally(str(tmp_path), on=True)
    assert state == "2" and a["since"] == "2026-12-06"
    t = {r["key"]: r for r in a["totals"]}
    assert t[x.BASE]["better"] == 0 and t["carry"]["better"] == 0.05
    assert (t["carry"]["days_better"], t["carry"]["days_worse"], t["carry"]["changes"]) == (1, 1, 50)
    assert [d["day"] for d in a["days"]] == ["2026-12-08", "2026-12-07", "2026-12-06"] and "v" not in a["days"][0]
    assert x.tally(str(tmp_path / "none"), on=False)[0] == "0"


def test_the_tally_fits_the_attribute_limit_after_years(tmp_path):
    for i in range(400):
        x.write(str(tmp_path), result((date(2027, 1, 1) + timedelta(days=i)).isoformat(), -1.0, -1.1))
    state, a = x.tally(str(tmp_path), on=True)
    assert state == "400" and len(a["days"]) == x.DAYS_SHOWN
    assert len(json.dumps(a)) < 8000


def test_only_yesterdays_comparison_is_followed_by_the_tests(tmp_path):
    s = Scheduler(str(tmp_path), str(tmp_path), nice=False)
    s.experiments_day = date(2026, 12, 6)
    assert "--experiments" not in s.command(date(2026, 12, 6))
    s.experiments = True
    assert s.command(date(2026, 12, 6))[-1] == "--experiments"
    assert "--experiments" not in s.command(date(2026, 12, 5))
