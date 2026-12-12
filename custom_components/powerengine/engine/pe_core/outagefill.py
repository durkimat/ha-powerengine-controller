"""Filling the cost record for a spell when the inverter link was down, from what was still measured.

On 9-11 Dec 2026 the SolaX link failed for 44 hours: the inverter's own readings (battery, house load) stopped, but the
grid meter that checks it (myenergi) kept reporting. The replay that backfills the cost book would carry the frozen
inverter values forward. Instead, for a spell where the inverter readings did not change for hours, this builds the
missing ones, assuming what the inverter itself does without control: plain Self-Use. The battery covers the house
until it is empty, then the grid does. The grid import and export are the measured ones, so the money is right; the
battery and house split is an estimate and the half-hours it makes are marked (`est`).

Pure: times, numbers and callables in, lists of (time, value) out.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta

MIN_GAP = timedelta(hours=2)          # no change in a live reading for this long = the link was down
STEP = timedelta(minutes=5)           # one step per MAX_GAP_S, so the recorder integrates every step
EMPTY_W = 250.0                       # grid import above this, held for EMPTY_FOR, means the battery has run out
EMPTY_FOR = 12                        # steps (one hour)
MAX_BATTERY_W = 5200.0


def stale_gaps(changes: list[datetime], start: datetime, end: datetime, min_gap: timedelta = MIN_GAP
               ) -> list[tuple[datetime, datetime]]:
    """Spells inside [start, end] where a live reading (`changes`: when it changed, any order) did not change for
    `min_gap` or more. A reading with no change at all in the window counts as one whole spell only when the window
    itself is that long, so a day that simply has no data for it is not mistaken for an outage."""
    pts = sorted(t for t in changes if start <= t <= end)
    edges = [start, *pts, end]
    return [(a, b) for a, b in zip(edges, edges[1:], strict=False) if b - a >= min_gap and pts]


def synthesize(start: datetime, end: datetime, grid_w: Callable[[datetime], float | None],
               shape_w: Callable[[datetime], float], soc_start: float, soc_end: float, capacity_kwh: float
               ) -> dict[str, list[tuple[datetime, float]]]:
    """The inverter readings for a Self-Use spell, by input role: {"battery_soc", "battery_power" (W, + discharging),
    "battery_charge_power" and "battery_discharge_power" (W, never negative: some inverters report the two apart),
    "house_load_power" (W, includes the car), "grid_power" (W, + importing: the measured one, so the inverter's own
    frozen meter is never read)} as (time, value) every STEP.

    `grid_w(t)`: the measured grid power, W, + importing (None: no reading). `shape_w(t)`: a typical house load (W)
    for that time of day, used only for how the battery's energy is spread. The battery is taken to supply the house
    from `start` until the grid import has stayed high (the battery is empty), delivering what the state of charge
    fell by (`soc_start` to `soc_end`); after that the grid supplies all of it."""
    times = []
    t = start
    while t < end:
        times.append(t)
        t += STEP
    grid = [grid_w(t) for t in times]
    g = [x if x is not None else 0.0 for x in grid]
    empty = len(times)
    for i in range(len(times) - EMPTY_FOR + 1):
        if all(x > EMPTY_W for x in g[i:i + EMPTY_FOR]):
            empty = i
            break
    dt = STEP.total_seconds()
    shape = [max(0.0, shape_w(t)) for t in times[:empty]]
    delivered_j = max(0.0, soc_start - soc_end) / 100.0 * capacity_kwh * 3.6e6
    area = sum(shape) * dt
    k = delivered_j / area if area > 0 else 0.0
    soc, soc_out, power, house = soc_start, [], [], []
    for i, t in enumerate(times):
        b = min(MAX_BATTERY_W, k * shape[i]) if i < empty else 0.0
        soc = max(soc_end, soc - b * dt / 3.6e6 / capacity_kwh * 100.0)
        soc_out.append((t, round(soc, 1)))
        power.append((t, round(b, 1)))
        house.append((t, round(max(0.0, g[i] + b), 1)))
    return {"battery_soc": soc_out, "battery_power": power, "house_load_power": house,
            "battery_charge_power": [(t, 0.0) for t, _ in power], "battery_discharge_power": power,
            "grid_power": [(t, round(g[i], 1)) for i, t in enumerate(times)]}


def history_rows(role: str, points: list[tuple[datetime, float]], invert: bool) -> list[dict]:
    """History rows that make the entity mapped to `role` read back as `points`: in watts (said on each row, whatever
    unit the entity really uses), and with the sign turned over for the signed power inputs marked as inverted."""
    sign = -1.0 if invert and role in ("battery_power", "grid_power") else 1.0
    attrs = {} if role == "battery_soc" else {"attributes": {"unit_of_measurement": "W"}}
    return [{"last_changed": t.isoformat(), "state": str(v * sign if v else 0.0), **attrs} for t, v in points]


def blank_stale(rows: list[tuple[datetime, float | None]], end: datetime, min_gap: timedelta = MIN_GAP
                ) -> list[tuple[datetime, float | None]]:
    """History samples (time, value) of a live inverter reading with each spell of hours without a change turned into a
    gap (a None sample just after the last real change), so a frozen value is never learned as the house's load."""
    real = [t for t, v in rows if v is not None]
    if not real:
        return rows
    out, seen = list(rows), set(real)
    for a, _b in stale_gaps(real, min(real), end, min_gap):
        if a in seen:                                       # starts at a real change, not at the window's edge
            out.append((a + STEP, None))
    return sorted(out, key=lambda x: x[0])
