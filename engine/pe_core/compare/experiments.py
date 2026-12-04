"""Optimisation tests: each night, yesterday replayed with engine v2 as it runs and with changes being tried.

Runs inside the nightly comparison's own process (pe_core/compare/run.py, `--experiments`), against the same fake Home
Assistant, so it can't reach the house. A change under test is a module constant that is off in the running engine; it
is set here, in this process only, for the length of one replay. Results go to `<costs dir>/experiments/YYYY-MM-DD.json`
and are added up by `tally` for sensor.pe_diag_opt_tests.

A day counts only where the forecast record saved the prices and smart slots as they changed (`exact`, see fcsnap.py).
"""

from __future__ import annotations

import contextlib
import json
import os
import tempfile
import time
import traceback
from datetime import date, timedelta

from ..adapters import kraken
from ..engine_v2 import value
from .replay import run_app, run_selfuse

VERSION = 1
KEEP_DAYS = 1827
DAYS_SHOWN = 14
FLOOR_SOC = 13                     # at or below this the battery counts as empty
BASE = "today"
# key, what the screen calls it, what it tries, the constants it sets
VARIANTS = (
    (BASE, "PowerEngine as it runs", "The benchmark", ()),
    ("carry", "Carry on when it makes no difference",
     "Keeps doing what it is doing where changing would gain 1p or less", ((value, "TIE_P", 1.0),)),
    ("slot_carry", "Own slot price, and carry on",
     "Also works the price out from the smart slots instead of waiting for the price to catch up",
     ((value, "TIE_P", 1.0), (kraken, "SLOT_PRICE", 1))),
    ("calm", "Calmer: slot grace as well",
     "Also gives a slot that ends on the half-hour a few minutes to be given again",
     ((value, "TIE_P", 1.0), (kraken, "SLOT_PRICE", 1), (kraken, "SLOT_GRACE_S", 360))),
)


def folder(costs_dir: str) -> str:
    return os.path.join(costs_dir, "experiments")


def path(costs_dir: str, day) -> str:
    return os.path.join(folder(costs_dir), f"{day if isinstance(day, str) else day.isoformat()}.json")


def read(costs_dir: str, day) -> dict | None:
    try:
        with open(path(costs_dir, day), encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and data.get("day") else None


def write(costs_dir: str, result: dict) -> None:
    os.makedirs(folder(costs_dir), exist_ok=True)
    target = path(costs_dir, result["day"])
    with open(f"{target}.tmp", "w", encoding="utf-8") as fh:
        json.dump(result, fh, separators=(",", ":"))
    os.replace(f"{target}.tmp", target)


@contextlib.contextmanager
def trying(constants):
    """The constants of one variant set, and put back afterwards."""
    before = [(module, name, getattr(module, name)) for module, name, _ in constants]
    try:
        for module, name, setting in constants:
            setattr(module, name, setting)
        kraken.KrakenTariff._differ_since = None
        yield
    finally:
        for module, name, setting in before:
            setattr(module, name, setting)
        kraken.KrakenTariff._differ_since = None


def score(run: dict, selfuse: dict, capacity: float, cheapest: float) -> dict:
    """One replay's outcome: the day's cost with the battery's end level valued at the day's cheapest price (so runs
    that end at different levels compare fairly), and how busy it was."""
    adj = run["cost_gbp"] - (run["end_soc"] - selfuse["end_soc"]) / 100 * capacity * cheapest
    levels = [row[1] for row in run.get("trace") or []]
    return {"adj_cost": round(adj, 4), "changes": run["mode_changes"], "flips": run["flip_flops"],
            "min_soc": round(min(levels), 1) if levels else None,
            "floor_h": round(sum(1 for x in levels if x <= FLOOR_SOC) * 5 / 60, 2),
            "errors": run.get("errors") or 0}


def run_variants(sc, say=lambda *a: None, variants=VARIANTS) -> dict:
    out, selfuse = {}, None
    cheapest = min(sc.pack["days"][sc.day]["act"])
    for key, _label, _note, constants in variants:
        say(f"{sc.day}: test '{key}' ...")
        with trying(constants):
            run = run_app(sc, "v2")
        if run.get("real_calls"):
            raise RuntimeError(f"the '{key}' replay reached for Home Assistant")
        if selfuse is None:
            selfuse = run_selfuse(sc, run["event_pay"])
        out[key] = score(run, selfuse, sc.capacity_kwh, cheapest)
    return out


def run_day(save_dir: str, day: date, hours: float = 24.0, say=lambda *a: None) -> dict:
    """Run the tests for one finished day and save the result (also when the day can't be used)."""
    from .day import load_day
    from .run import scenario_for

    costs, t0 = os.path.join(save_dir, "costs"), time.monotonic()
    result = {"version": VERSION, "day": day.isoformat(), "status": "ok", "reason": "", "variants": {}}
    try:
        day_input = load_day(costs, day)
        if not day_input.snapshot.data.get("exact"):
            result.update(status="skipped", reason="the forecast record did not save prices and slots as they changed")
        else:
            with tempfile.TemporaryDirectory() as tmp:
                result["variants"] = run_variants(scenario_for(day_input, save_dir, tmp, hours), say)
    except Exception as err:
        say(traceback.format_exc())
        result.update(status="failed", reason=str(getattr(err, "reason", "") or repr(err))[:300])
    result["took_s"] = round(time.monotonic() - t0)
    write(costs, result)
    prune(costs, day)
    return result


def prune(costs_dir: str, today: date) -> None:
    cutoff = (today - timedelta(days=KEEP_DAYS)).isoformat()
    try:
        names = os.listdir(folder(costs_dir))
    except OSError:
        return
    for name in names:
        if name.endswith(".json") and name[:4].isdigit() and name[:10] < cutoff:
            with contextlib.suppress(OSError):
                os.remove(os.path.join(folder(costs_dir), name))


def tally(costs_dir: str, *, on: bool) -> tuple[str, dict]:
    """sensor.pe_diag_opt_tests: (the number of days counted, the running totals and the latest days). `better` is
    pounds saved against PowerEngine as it runs: above zero, the change under test did better."""
    try:
        names = sorted(n[:10] for n in os.listdir(folder(costs_dir)) if n[:4].isdigit() and n.endswith(".json"))
    except OSError:
        names = []
    results = [r for r in (read(costs_dir, n) for n in names) if r]
    keys = [v[0] for v in VARIANTS]
    full = [r for r in results if r["status"] == "ok" and all(k in r["variants"] for k in keys)]
    totals = []
    for key in keys:
        rows = [r["variants"][key] for r in full]
        better = [r["variants"][BASE]["adj_cost"] - r["variants"][key]["adj_cost"] for r in full]
        totals.append({"key": key, "better": round(sum(better), 2), "days_better": sum(1 for b in better if b > 0.01),
                       "days_worse": sum(1 for b in better if b < -0.01),
                       "changes": sum(x["changes"] for x in rows), "flips": sum(x["flips"] for x in rows),
                       "floor_h": round(sum(x["floor_h"] for x in rows), 1)})
    days = []
    for r in reversed(results[-DAYS_SHOWN:]):
        row = {"day": r["day"], "status": r["status"]}
        if r in full:
            base = r["variants"][BASE]["adj_cost"]
            row["v"] = [[round(base - r["variants"][k]["adj_cost"], 2), r["variants"][k]["changes"],
                         r["variants"][k]["flips"]] for k in keys]
        else:
            row["reason"] = r["reason"][:120]
        days.append(row)
    attrs = {"on": on, "since": full[0]["day"] if full else None,
             "variants": [{"key": k, "label": label, "note": note} for k, label, note, _ in VARIANTS],
             "totals": totals, "days": days}
    return str(len(full)), attrs
