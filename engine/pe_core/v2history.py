"""Engine v2 history: the day as engine v2 ran it (docs/plans/engine-pages-and-comparison.md section 3).

    <costs dir>/v2history/YYYY-MM-DD.json   (kept 5 years; about 45 KB a day)
    {"version": 1, "day": "2026-10-07", "tz": "Europe/London",
     "expected": {"made_at": iso, "day": [[iso, level], ...],            # the first timeline after local midnight,
                  "hours": {"HH:00": [[iso, level], ...]}},              # and the first one seen in each hour
     "ran": [{"start": iso, "mode": "self_use", "level_end": 54.2, "import_p": 7.0, "export_p": 15.0,
              "value_p": 9.55, "sent": true, "preview": false}],        # one per half-hour, written as it ends
     "changes": [{"at": iso, "mode": "grid_charge", "reason": "...", "level": 54.2, "preview": true}]}   # 200 a day

The expected points are the engine's expected level at each half-hour boundary of the day (00:00 to 24:00, the ones
the timeline covers). A series row for the half-hour starting at t compares the level at its end with the expected
level at t + 30 minutes. Recorded whenever engine v2 is stepped, in control or preview (`sent` / `preview` say which).
`attributes` builds the sensor.pe_v2_history attributes (under 12 KB). `runs` is the day as it ran, to the second: one
row [at, mode, level at the start (or null), 1 when only previewed] per mode change, each lasting to the next one's `at`
(the last to `runs_until`; today's has none, as it would change every tick, so the card uses its clock); the half-hour
series stays for the prices, the value and the level at each half-hour's end. `recent` builds sensor.pe_v2_recent:
the last RECENT_HOURS of the same half-hours whatever day the picker shows, for the plan chart's scrollback.
"""

from __future__ import annotations

import json
import os
from datetime import date, datetime, timedelta, timezone

VERSION = 1
KEEP_DAYS = 1827             # five years, about 80 MB (30 days until 0.9.243)
CHANGES_CAP = 200
CHANGES_SHOWN = 60
REASON_MAX = 90
ATTR_TARGET = 12_000
ATTR_LIMIT = 15_000          # what the runs may take the sensor up to (HA skips attributes over 16 KB)
MAX_GAP_S = 120.0            # a longer gap between ticks counts as this much in a half-hour's mix
HALF = timedelta(minutes=30)
RUNS_CAP = 120               # the most runs published for a day (a day's file keeps up to CHANGES_CAP)
REPLANS_CAP = 150            # replans kept per day
REPLANS_SHOWN = 60           # and published
RECENT_HOURS = 18            # how far back sensor.pe_v2_recent reaches (the plan chart's scrollback)

NOTE = ("What engine v2 did against the level it expected at the start of the day: the modes as they ran, the prices "
        "and the value of a stored kWh half-hour by half-hour. Parts marked preview were worked out but nothing was "
        "sent.")


def _write_json(path: str, data) -> None:
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, separators=(",", ":"))
    os.replace(tmp, path)


def _read_json(path: str, default):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def _r(x, n=2):
    return None if x is None else round(float(x), n)


def half_start(local: datetime) -> datetime:
    return local.replace(minute=local.minute - local.minute % 30, second=0, microsecond=0)


def day_bounds(day: date, tz) -> tuple[datetime, datetime]:
    start = datetime(day.year, day.month, day.day, tzinfo=tz)
    return start, datetime.combine(day + timedelta(days=1), datetime.min.time(), tzinfo=tz)


def half_hours(day: date, tz) -> list[datetime]:
    """The day's half-hour starts as UTC-offset-aware times, in order (46 or 50 on a clock-change day)."""
    start, end = day_bounds(day, tz)
    t, stop, out = start.astimezone(timezone.utc), end.astimezone(timezone.utc), []
    while t < stop:
        out.append(t.astimezone(tz))
        t += HALF
    return out


def expected_points(path: dict | None, day: date, tz) -> list[list]:
    """The engine's expected level (path["mid"], from path["start"] every path["step_min"] minutes) at each half-hour
    boundary of the day that the path covers, as [[iso, level], ...]."""
    if not path or not path.get("mid") or not path.get("start"):
        return []
    mid = path["mid"]
    step = timedelta(minutes=float(path.get("step_min") or 15))
    t0 = datetime.fromisoformat(path["start"])
    start, end = day_bounds(day, tz)
    bounds = [h.astimezone(timezone.utc) for h in half_hours(day, tz)] + [end.astimezone(timezone.utc)]
    out = []
    for b in bounds:
        k = (b - t0) / step
        if k < 0 or k > len(mid) - 1:
            continue
        i = int(k)
        frac = k - i
        a = mid[i]
        v = a if (frac == 0 or i + 1 >= len(mid)) else a + (mid[i + 1] - a) * frac
        out.append([b.astimezone(tz).isoformat(timespec="seconds"), round(v, 1)])
    return out


class _Acc:
    """The half-hour running now: how long each mode, sending and preview lasted, and the last readings."""

    def __init__(self, start: datetime):
        self.start = start
        self.modes: dict[str, float] = {}
        self.sent = self.preview = self.total = self.slot = self.free = 0.0
        self.level = self.import_p = self.export_p = self.value_p = self.buy_p = self.sell_p = None
        self.grid_in = self.grid_out = self.car = None            # kWh over the half-hour; None: never read

    def add(self, dt: float, mode: str, sent: bool, preview: bool, level, imp, exp, val, buy=None, sell=None,
            grid_w=None, car_w=None, slot=False, free=False) -> None:
        self.modes[mode] = self.modes.get(mode, 0.0) + dt
        self.total += dt
        self.slot += dt if slot else 0.0
        self.free += dt if free else 0.0
        self.sent += dt if sent else 0.0
        self.preview += dt if preview else 0.0
        if level is not None:
            self.level = level
        if imp is not None:
            self.import_p, self.export_p = imp, exp
        if val is not None:
            self.value_p = val
        if buy is not None:
            self.buy_p = buy
        if sell is not None:
            self.sell_p = sell
        if grid_w is not None:                                   # W, + importing
            self.grid_in = (self.grid_in or 0.0) + max(0.0, grid_w) * dt / 3.6e6
            self.grid_out = (self.grid_out or 0.0) + max(0.0, -grid_w) * dt / 3.6e6
        if car_w is not None:
            self.car = (self.car or 0.0) + max(0.0, car_w) * dt / 3.6e6

    def record(self) -> dict:
        mode = max(self.modes.items(), key=lambda kv: kv[1])[0]
        half = self.total / 2
        rec = {"start": self.start.isoformat(timespec="seconds"), "mode": mode, "level_end": _r(self.level, 1),
               "import_p": _r(self.import_p), "export_p": _r(self.export_p), "value_p": _r(self.value_p),
               "sent": self.sent > half, "preview": self.preview > half}
        if self.slot > half:                                     # a smart slot covered most of it
            rec["slot"] = True
        if self.free > half:                                     # a free-power session covered most of it
            rec["free"] = True
        for key, val, n in (("buy_line_p", self.buy_p, 2), ("sell_line_p", self.sell_p, 2),
                            ("grid_in_kwh", self.grid_in, 3), ("grid_out_kwh", self.grid_out, 3),
                            ("car_kwh", self.car, 3)):
            if val is not None:
                rec[key] = _r(val, n)
        return rec


class V2History:
    def __init__(self, folder: str, tz=None):
        self.folder, self.tz = folder, tz or timezone.utc
        self._cache: dict[str, dict] = {}
        self._acc: _Acc | None = None
        self._last_t: datetime | None = None

    # --- files ----------------------------------------
    def _path(self, day: str) -> str:
        return os.path.join(self.folder, f"{day}.json")

    def load(self, day: date | str) -> dict:
        key = day if isinstance(day, str) else day.isoformat()
        if key in self._cache:
            return self._cache[key]
        data = _read_json(self._path(key), None)
        if not isinstance(data, dict) or data.get("version") != VERSION:
            data = {"version": VERSION, "day": key, "tz": str(self.tz), "expected": {"made_at": None, "day": [],
                                                                                    "hours": {}},
                    "ran": [], "changes": []}
        self._cache[key] = data
        for old in sorted(self._cache)[:-2]:
            del self._cache[old]
        return data

    def _save(self, data: dict) -> None:
        os.makedirs(self.folder, exist_ok=True)
        _write_json(self._path(data["day"]), data)

    def days(self) -> list[str]:
        try:
            return sorted(n[:10] for n in os.listdir(self.folder) if n[:4].isdigit() and n.endswith(".json"))
        except OSError:
            return []

    def prune(self, today: date, keep: int = KEEP_DAYS) -> int:
        cutoff = (today - timedelta(days=keep)).isoformat()
        n = 0
        for d in self.days():
            if d < cutoff:
                try:
                    os.remove(self._path(d))
                    self._cache.pop(d, None)
                    n += 1
                except OSError:
                    pass
        return n

    # --- recording ----------------------------------------
    def tick(self, now: datetime, *, mode: str, why: str = "", level=None, import_p=None, export_p=None,
             value_p=None, sent: bool = False, preview: bool = False, path: dict | None = None, buy_line_p=None,
             sell_line_p=None, grid_w=None, car_w=None, replanned: bool = False, slot: bool = False,
             free: bool = False) -> bool:
        """One engine step. Returns True when a file was written."""
        local = now.astimezone(self.tz)
        day = local.date()
        start = half_start(local)
        wrote = False
        if self._acc is not None and self._acc.start != start:
            wrote = self._finish() or wrote
        if self._acc is None:
            self._acc = _Acc(start)
        dt = 0.0 if self._last_t is None else min(MAX_GAP_S, max(0.0, (now - self._last_t).total_seconds()))
        self._last_t = now
        self._acc.add(dt or 1.0, mode, sent, preview, level, import_p, export_p, value_p, buy_line_p, sell_line_p,
                      grid_w, car_w, slot, free)
        data = self.load(day)
        dirty = False
        if replanned and len(data.setdefault("replans", [])) < REPLANS_CAP:        # when the plan was worked out again
            data["replans"].append(local.isoformat(timespec="seconds"))
            dirty = True
        last = data["changes"][-1]["mode"] if data["changes"] else None
        if mode != last and len(data["changes"]) < CHANGES_CAP:       # the day's opening mode counts as a change
            row = {"at": local.isoformat(timespec="seconds"), "mode": mode, "reason": (why or "")[:REASON_MAX * 2]}
            if level is not None:
                row["level"] = round(float(level), 1)
            if preview:
                row["preview"] = True
            data["changes"].append(row)
            dirty = True
        if path:
            pts = None
            if not data["expected"]["day"]:
                pts = expected_points(path, day, self.tz)
                if pts:
                    data["expected"]["day"], data["expected"]["made_at"] = pts, local.isoformat(timespec="seconds")
                    dirty = True
            hour = f"{local.hour:02d}:00"
            if hour not in data["expected"]["hours"]:
                pts = pts if pts is not None else expected_points(path, day, self.tz)
                if pts:
                    data["expected"]["hours"][hour] = pts
                    dirty = True
        if dirty:
            self._save(data)
            wrote = True
        return wrote

    def _finish(self) -> bool:
        """Write the finished half-hour's record into its own day's file."""
        acc, self._acc = self._acc, None
        if acc is None or acc.total <= 0:
            return False
        data = self.load(acc.start.date())
        rec = acc.record()
        data["ran"] = sorted([x for x in data["ran"] if x["start"] != rec["start"]] + [rec],
                             key=lambda x: x["start"])
        self._save(data)
        return True

    # --- the sensor ----------------------------------------
    def recent_attributes(self, now: datetime, hours: int = RECENT_HOURS) -> dict:
        """sensor.pe_v2_recent: the last `hours` hours as run, from today's file and the day before's."""
        local = now.astimezone(self.tz)
        days = {d: self.load(d) for d in ((local - timedelta(hours=hours)).date(), local.date())}
        return recent({d.isoformat(): v for d, v in days.items()}, now, self.tz, hours)

    def attributes(self, day: date, today: date, in_control: str | None, live: bool | None = None) -> dict:
        data = self.load(day)
        days = self.days()
        return attributes(data, day, today, self.tz, in_control, live, days[0] if days else None)


def runs_of(changes: list[dict], since: datetime | None = None) -> list[list]:
    """The day as it ran from its mode changes: [at, mode, level, preview] each, in order, at most RUNS_CAP (the
    latest).
    With `since`, the run that was going on then is the first row (its `at` is its real start, before `since`)."""
    rows = []
    for c in changes:
        try:
            at = datetime.fromisoformat(c["at"])
        except (KeyError, ValueError):
            continue
        rows.append((at, c))
    if since is not None:
        first = max((i for i, (at, _c) in enumerate(rows) if at <= since), default=0)
        rows = rows[first:]
    return [[c["at"], c["mode"], c.get("level"), 1 if c.get("preview") else 0] for _at, c in rows][-RUNS_CAP:]


def _extras(x: dict) -> dict:
    """The optional figures of a recorded half-hour, under the short names the sensors publish: the buy and sell
    lines (p) and the grid and car energy (kWh). Left out when never read (an older record)."""
    names = (("buy_line_p", "buy_p", 1), ("sell_line_p", "sell_p", 1), ("grid_in_kwh", "grid_in", 2),
             ("grid_out_kwh", "grid_out", 2), ("car_kwh", "car", 2))
    return {short: round(x[key], n) for key, short, n in names if x.get(key) is not None}


def _until(ran: list[dict]) -> str | None:
    """Where the last run ends: the end of the last recorded half-hour (a past day's)."""
    if ran:
        return (datetime.fromisoformat(max(x["start"] for x in ran)) + HALF).isoformat(timespec="seconds")
    return None


def attributes(data: dict, day: date, today: date, tz, in_control: str | None, live: bool | None = None,
               earliest: str | None = None) -> dict:
    """The attributes of sensor.pe_v2_history for one day, under ATTR_TARGET bytes."""
    ran = {x["start"]: x for x in data.get("ran", [])}
    exp = {datetime.fromisoformat(t).astimezone(timezone.utc): v
           for t, v in (data.get("expected") or {}).get("day", [])}
    series = []
    for h in half_hours(day, tz):
        key = h.isoformat(timespec="seconds")
        x = ran.get(key)
        e = exp.get((h + HALF).astimezone(timezone.utc))
        if x is None and e is None:
            continue
        row = {"t": key, "level": x["level_end"] if x else None, "expected": e,
               "mode": x["mode"] if x else None, "import_p": x["import_p"] if x else None,
               "export_p": x["export_p"] if x else None, "value_p": x["value_p"] if x else None,
               "sent": bool(x["sent"]) if x else False}
        if x and x.get("preview"):
            row["preview"] = True
        if x and x.get("slot"):
            row["slot"] = True
        if x and x.get("free"):
            row["free"] = True
        if x:
            row.update(_extras(x))
        series.append(row)
    changes = [{"at": c["at"], "mode": c["mode"], "reason": (c.get("reason") or "")[:REASON_MAX]}
               for c in data.get("changes", [])][-CHANGES_SHOWN:]
    attrs = {"date": day.isoformat(), "earliest": min(earliest, day.isoformat()) if earliest else day.isoformat(),
             "latest": today.isoformat(), "in_control": in_control, "live": live,
             "preview_only": bool(ran) and all(x.get("preview") for x in ran.values()),
             "series": series, "runs": runs_of(data.get("changes", [])),
             "runs_until": None if day == today else _until(data.get("ran", [])),
             "replans": list(data.get("replans", []))[-REPLANS_SHOWN:], "changes": changes, "note": NOTE}
    for width, keep in ((60, CHANGES_SHOWN), (40, CHANGES_SHOWN), (40, 40), (30, 30), (20, 20), (10, 10), (0, 5)):
        if _size(attrs) <= ATTR_TARGET:
            break
        attrs["changes"] = [{**c, "reason": c["reason"][:width]} for c in attrs["changes"][-keep:]]
    while _size(attrs) > ATTR_LIMIT and len(attrs["runs"]) > 20:
        attrs["runs"] = attrs["runs"][len(attrs["runs"]) // 4:]       # a very busy day: the oldest runs go first
    return attrs


def recent(rows_by_day: dict[str, dict], now: datetime, tz, hours: int = RECENT_HOURS) -> dict:
    """The attributes of sensor.pe_v2_recent: the half-hours that ended in the last `hours` hours, oldest first, across
    midnight. Only the fields the plan chart draws (the as-run mode, battery level at the half-hour's end, the two
    prices and whether it was sent). `rows_by_day` is {day: that day's file}. Small by construction: 36 rows at
    most."""
    stop = half_start(now.astimezone(tz))                # the half-hour running now is written when it ends
    since = stop - timedelta(hours=hours)
    out = []
    for data in rows_by_day.values():
        for x in (data or {}).get("ran", []):
            try:
                t = datetime.fromisoformat(x["start"])
            except (KeyError, ValueError):
                continue
            if since <= t < stop:
                row = {"t": x["start"], "mode": x.get("mode"), "level": x.get("level_end"),
                       "import_p": x.get("import_p"), "export_p": x.get("export_p"), "sent": bool(x.get("sent"))}
                if x.get("value_p") is not None:
                    row["value_p"] = x["value_p"]
                row.update(_extras(x))
                if x.get("preview"):
                    row["preview"] = True
                if x.get("slot"):
                    row["slot"] = True
                if x.get("free"):
                    row["free"] = True
                out.append(row)
    out.sort(key=lambda r: datetime.fromisoformat(r["t"]))
    changes = sorted((c for d in rows_by_day.values() for c in (d or {}).get("changes", []) if c.get("at")),
                     key=lambda c: c["at"])
    replans = sorted(t for d in rows_by_day.values() for t in (d or {}).get("replans", [])
                     if datetime.fromisoformat(t) >= since)
    return {"hours": hours, "step_min": 30, "since": since.isoformat(timespec="seconds"),
            "until": stop.isoformat(timespec="seconds"), "series": out,
            "replans": replans[-REPLANS_SHOWN:], "runs": runs_of(changes, since=since),
            "runs_until": None}


def _size(attrs: dict) -> int:
    return len(json.dumps(attrs, separators=(",", ":"), ensure_ascii=False, default=str).encode("utf-8"))


def summary(folder: str, tz=None, today: date | None = None) -> dict:
    """For the diagnostics export: days kept, and per day the half-hours, mode changes and bytes."""
    h = V2History(folder, tz)
    days, total, rows = h.days(), 0, []
    sizes = {}
    for d in days:
        try:
            sizes[d] = os.path.getsize(h._path(d))
        except OSError:
            sizes[d] = 0
        total += sizes[d]
    for d in days[-7:]:                      # only these are opened: years of files would hold up the engine
        data = _read_json(h._path(d), {})
        size = sizes[d]
        ran = data.get("ran", [])
        rows.append({"day": d, "half_hours": len(ran), "changes": len(data.get("changes", [])),
                     "sent": sum(1 for x in ran if x.get("sent")), "preview": sum(1 for x in ran if x.get("preview")),
                     "has_expected": bool((data.get("expected") or {}).get("day")), "bytes": size})
    return {"days_kept": len(days), "bytes": total, "days": rows}
