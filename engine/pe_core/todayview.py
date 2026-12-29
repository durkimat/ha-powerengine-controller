"""Today on one time line (sensor.pe_state_today), for the new dashboard's Today chart.

One value for each half-hour from local midnight: what was recorded for the half-hours that are over, and what the plan
expects from the one now running on. Tomorrow is all plan, as far as the plan reaches. Energy is kWh in the half-hour,
the battery level is % at its end, and `grid` is bought (+) less sold (-). A half-hour with nothing known is None, never
zero. Small: about 2 KB.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

KEYS = ("soc", "solar", "house", "car", "grid", "price", "act")


def day_bounds(day: date, tz) -> tuple[datetime, int]:
    """Local midnight (in UTC) and how many half-hours the day has (46 or 50 when the clocks change)."""
    start = datetime(day.year, day.month, day.day, tzinfo=tz).astimezone(timezone.utc)
    nxt = day + timedelta(days=1)
    end = datetime(nxt.year, nxt.month, nxt.day, tzinfo=tz).astimezone(timezone.utc)
    return start, round((end - start).total_seconds() / 1800)


def _r(value, places=2):
    return None if value is None else round(value, places)


def today_view(records: list[dict], slots, now: datetime, tz, day: date | None = None) -> dict:
    """`records` are the day's half-hour records (costbook.day_records), `slots` the plan's PlanSlots. `day`: another
    day to show instead. An earlier one is all recorded with no plan (`past` says so), a later one is all plan
    (`future`)."""
    today = now.astimezone(tz).date()
    past = day is not None and day < today
    future = day is not None and day > today
    day = day if past or future else today
    start, n = day_bounds(day, tz)
    current = n if past else 0 if future else int((now - start).total_seconds() // 1800)
    out: dict = {k: [None] * n for k in KEYS}

    def index(when: datetime) -> int | None:
        i = int((when - start).total_seconds() // 1800)
        return i if 0 <= i < n else None

    for rec in records:
        i = index(datetime.fromisoformat(rec["start"]))
        if i is None or i >= current:
            continue
        # the rate the half-hour was priced at (`v.act`, from the rate list). The record's own `import_rate` is the last
        # reading seen, which is taken just after the half-hour ends: the next one's price.
        rate = (rec.get("v") or {}).get("act", rec.get("import_rate"))
        out["soc"][i] = _r(rec.get("soc_end"), 0)
        out["solar"][i] = _r(rec.get("solar"))
        out["house"][i] = _r(rec.get("house"))
        out["car"][i] = _r(rec.get("car"))
        out["grid"][i] = _r((rec.get("grid_import") or 0.0) - (rec.get("grid_export") or 0.0))
        out["price"][i] = None if rate is None else round(rate * 100, 2)
        out["act"][i] = rec.get("cmd_main") or rec.get("cmd")     # a half-hour with a change: what ran longest
    for ps in [] if past else slots or []:
        i = index(ps.slot.start)
        if i is None or i < current:
            continue
        price = ps.slot.slot_price if ps.slot.slot_price is not None else ps.slot.price   # the tariff's, unweighted
        if ps.slot.free:
            price = 0.0                                              # the meter shows a rate; nothing is charged
        out["soc"][i] = _r(ps.soc_end, 0)
        out["solar"][i] = _r(ps.slot.solar_kwh)
        out["house"][i] = _r(ps.slot.load_kwh)
        out["grid"][i] = _r(ps.grid_import - ps.grid_export)
        out["price"][i] = None if price is None else round(price * 100, 2)
        out["act"][i] = ps.action
    return {"date": day.isoformat(), "start": start.astimezone(tz).isoformat(timespec="seconds"),
            "now": max(0, min(n - 1, current)), **({"past": True} if past else {}),
            **({"future": True} if future else {}), **out}
