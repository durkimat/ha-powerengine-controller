"""What the heat pump simulator (custom:powerengine-heatpump-card) starts from. The card does the sums, so its
sliders redraw at once; the app gives it the things only the app knows: your prices, your house's daily use, the
battery, and a year of outside temperatures where you live."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from statistics import median

from .kraken import RateTable
from .simulator import rate_key, standing_for

RECENT_DAYS = 60
PRICE_DAYS = 30            # prices are compared on the last month's shape
TARIFFS = 10               # the cheapest of the nightly simulator's ranking, plus any made for heat pumps
# how a home's solar generation is spread over a UK year, month by month (only the shape is used)
SOLAR_SHAPE = (3, 5, 9, 13, 15, 16, 15, 13, 11, 7, 4, 2.5)


def daily_temps(hours: dict[str, float], first: date, last: date) -> dict:
    """{"start": day, "values": [mean or None]} from hourly temperatures keyed 'YYYY-MM-DDTHH' (UTC)."""
    values: list[float | None] = []
    d = first
    while d <= last:
        day = [hours[k] for h in range(24) if (k := f"{d.isoformat()}T{h:02d}") in hours]
        values.append(round(sum(day) / len(day), 1) if len(day) >= 20 else None)
        d += timedelta(days=1)
    return {"start": first.isoformat(), "values": values}


def house_use(days: dict[str, list[dict]], window: set[int], tz) -> dict:
    """Typical kWh a day outside and inside the cheap window, solar a day (scaled to a whole-year average), what
    was sold from the battery a day, and the latest prices, from recorded half-hours. Half-empty days are left out."""
    outside, inside, solar, shapes, sold = [], [], [], [], []
    latest: dict = {}
    for iso in sorted(days):
        records = days[iso]
        if sum(r.get("seconds") or 0 for r in records) < 0.9 * 86400:
            continue
        out = into = sun = gone = 0.0
        for r in records:
            local = datetime.fromisoformat(r["start"]).astimezone(tz)
            kwh = r.get("house") or 0.0
            if local.hour * 2 + local.minute // 30 in window:
                into += kwh
            else:
                out += kwh
            sun += r.get("solar") or 0.0
            gone += r.get("b_e") or 0.0                      # sold out of the battery
            v = r.get("v") or {}
            if v.get("ovn") is not None and v.get("peak") is not None:
                latest = {"cheap_p": round(v["ovn"] * 100, 2), "peak_p": round(v["peak"] * 100, 2),
                          "export_p": round((r.get("export_rate") or 0.0) * 100, 2)}
        outside.append(out)
        inside.append(into)
        solar.append(sun)
        sold.append(gone)
        shapes.append(SOLAR_SHAPE[date.fromisoformat(iso).month - 1])
    if not outside:
        return latest
    year = sum(SOLAR_SHAPE) / 12
    return {"days": len(outside), "house_day_kwh": round(median(outside), 1),
            "house_night_kwh": round(median(inside), 1),
            "sold_kwh_day": round(sum(sold) / len(sold), 1),
            "solar_year_kwh_day": round(sum(solar) / sum(shapes) * year, 1), **latest}


def _tod(t: datetime, tz) -> int:
    local = t.astimezone(tz)
    return local.hour * 2 + local.minute // 30


def _means(totals: list[list[float]]) -> list[float] | None:
    if not all(totals):
        return None
    return [round(sum(v) / len(v), 2) for v in totals]


def own_prices(days: dict[str, list[dict]], tz) -> dict:
    """Your tariff as you paid it, by time of day over the last month: with the smart slots you were given, and at the
    standard rate without them. Also the shape of the house's use through the day."""
    paid: list[list[float]] = [[] for _ in range(48)]
    standard: list[list[float]] = [[] for _ in range(48)]
    house = [0.0] * 48
    standing = None
    for iso in sorted(days)[-PRICE_DAYS:]:
        for r in days[iso]:
            i = _tod(datetime.fromisoformat(r["start"]), tz)
            v = r.get("v") or {}
            if v.get("act") is not None and v.get("std") is not None:
                paid[i].append(v["act"] * 100)
                standard[i].append(v["std"] * 100)
            house[i] += r.get("house") or 0.0
            if r.get("standing") is not None:
                standing = round(r["standing"] * 100, 2)
    out = {"house_shape": [round(x / sum(house), 4) for x in house] if sum(house) else None}
    with_slots, without = _means(paid), _means(standard)
    if with_slots and without:
        out["own"] = {"prices": with_slots, "without_slots": without, "standing_p": standing or 0.0}
    return out


def tariff_prices(scenarios: list[dict], ranking: list[str], rate_cache, catalogue: list[dict], now: datetime,
                  tz) -> list[dict]:
    """Other tariffs' prices by time of day, from the rates the nightly simulator already holds."""
    by_id = {s["id"]: s for s in scenarios}
    ranked = [i for i in ranking if i in by_id and by_id[i].get("import")]
    chosen = ranked[:TARIFFS] + [i for i in ranked[TARIFFS:] if "heat pump" in (by_id[i].get("notes") or "")]
    end = now.astimezone(timezone.utc).replace(minute=0, second=0, microsecond=0)
    times = [end - timedelta(minutes=30 * n) for n in range(1, PRICE_DAYS * 48 + 1)]
    out = []
    for sid in chosen:
        scn = by_id[sid]
        tables = {}
        for side in ("import", "export"):
            if scn.get(side):
                for kind in ("standard-unit-rates", "standing-charges"):
                    key = rate_key(scn[side], kind)
                    tables[key] = RateTable(rate_cache(key).get("windows") or [])

        def shape(side, tables=tables, scn=scn):
            if not scn.get(side):
                return None
            table = tables[rate_key(scn[side], "standard-unit-rates")]
            totals: list[list[float]] = [[] for _ in range(48)]
            for t in times:
                v = table.at(t)
                if v is not None:
                    totals[_tod(t, tz)].append(v * 100)
            return _means(totals)

        prices = shape("import")
        if prices is None:
            continue
        export = shape("export")
        standing = round(standing_for(scn, tables, end, [], None) * 100, 2)
        product = next((p for p in catalogue if p.get("tariff") == scn["import"]["tariff"]), {})
        standing = standing or round(product.get("standing_p") or 0.0, 2) or None      # None: not published
        out.append({"name": scn["name"], "notes": scn.get("notes") or "", "prices": prices,
                    "export_p": round(sum(export) / 48, 2) if export else None,
                    "standing_p": standing})
    return out


def build(days: dict[str, list[dict]], window: set[int], tz, params, hours: dict[str, float], today: date) -> dict:
    return {
        **house_use(days, window, tz),
        **own_prices(days, tz),
        "cheap_hours": len(window) / 2 if window else None,
        "battery_kwh": round(params.capacity_kwh, 1),
        "charge_kw": round(params.max_charge_kw, 1),
        "usable": round(1 - params.min_reserve_soc / 100, 3),
        "efficiency": params.efficiency,
        "solar_shape": list(SOLAR_SHAPE),
        "temps": daily_temps(hours, today - timedelta(days=365), today - timedelta(days=1)),
    }
