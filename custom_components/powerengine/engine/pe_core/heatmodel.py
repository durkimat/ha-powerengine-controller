"""What the heat pump simulator (custom:powerengine-heatpump-card) starts from. The card does the sums, so its
sliders redraw at once; the app gives it the things only the app knows: your prices, your house's daily use, the
battery, and a year of outside temperatures where you live."""

from __future__ import annotations

from datetime import date, datetime, timedelta
from statistics import median

RECENT_DAYS = 60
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
    """Typical kWh a day outside and inside the cheap window, solar a day (scaled to a whole-year average), and the
    latest prices, from recorded half-hours. Half-empty days are left out."""
    outside, inside, solar, shapes = [], [], [], []
    latest: dict = {}
    for iso in sorted(days):
        records = days[iso]
        if sum(r.get("seconds") or 0 for r in records) < 0.9 * 86400:
            continue
        out = into = sun = 0.0
        for r in records:
            local = datetime.fromisoformat(r["start"]).astimezone(tz)
            kwh = r.get("house") or 0.0
            if local.hour * 2 + local.minute // 30 in window:
                into += kwh
            else:
                out += kwh
            sun += r.get("solar") or 0.0
            v = r.get("v") or {}
            if v.get("ovn") is not None and v.get("peak") is not None:
                latest = {"cheap_p": round(v["ovn"] * 100, 2), "peak_p": round(v["peak"] * 100, 2),
                          "export_p": round((r.get("export_rate") or 0.0) * 100, 2)}
        outside.append(out)
        inside.append(into)
        solar.append(sun)
        shapes.append(SOLAR_SHAPE[date.fromisoformat(iso).month - 1])
    if not outside:
        return latest
    year = sum(SOLAR_SHAPE) / 12
    return {"days": len(outside), "house_day_kwh": round(median(outside), 1),
            "house_night_kwh": round(median(inside), 1),
            "solar_year_kwh_day": round(sum(solar) / sum(shapes) * year, 1), **latest}


def build(days: dict[str, list[dict]], window: set[int], tz, params, hours: dict[str, float], today: date) -> dict:
    return {
        **house_use(days, window, tz),
        "cheap_hours": len(window) / 2 if window else None,
        "battery_kwh": round(params.capacity_kwh, 1),
        "charge_kw": round(params.max_charge_kw, 1),
        "usable": round(1 - params.min_reserve_soc / 100, 3),
        "efficiency": params.efficiency,
        "solar_shape": list(SOLAR_SHAPE),
        "temps": daily_temps(hours, today - timedelta(days=365), today - timedelta(days=1)),
    }
