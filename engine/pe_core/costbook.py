"""PowerEngine's cost book: valued half-hours on disk, the battery ledger, and the daily summaries.

Files live in <config dir>/powerengine/costs/:
    YYYY-MM-DD.json   that local day's half-hours (flows, rates and values)
    state.json        the ledger, the default-battery simulation and the overnight-window history
Everything can be recalculated from the day files if the method changes.
"""

from __future__ import annotations

import json
import os
from datetime import date, datetime, timedelta

from .costs import (
    HISTORY_FIELDS,
    METHOD_VERSION,
    SimDefault,
    daily_rows,
    day_summary,
    flow_pack,
    history_pack,
    process,
    steps,
    waterfall,
)
from .energy import FLOW_VERSION, HalfHour
from .ledger import Ledger
from .names import N
from .readings import Readings
from .tariff import cheap_tods, chosen_window, rates_at, reclassify

KEEP_DAYS = 1827             # five years of half-hour records (400 days until 0.9.244)
REVALUE_DAYS = 400           # how far back a change of battery figures re-values; older days keep their values
HISTORY_KEEP_DAYS = 60     # hourly plan snapshots (Plan history tab); the plan that ran is kept KEEP_DAYS
WINDOW_DAYS = 14
SHOW_DAYS = 14
MEASURE_DAYS = 30
MIN_MEASURE_DAYS = 14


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


class CostBook:
    def __init__(self, folder: str, tz=None):
        self.folder, self.tz = folder, tz
        os.makedirs(folder, exist_ok=True)
        st = _read_json(os.path.join(folder, "state.json"), {})
        self.ledger = Ledger(st.get("ledger"))
        self.sim = SimDefault(st.get("sim_kwh"))
        self.cheap_history: dict[str, list[int]] = st.get("cheap_tods", {})
        self.fixed_window: set[int] | None = None      # the owner's fixed window (set by the app); None: learned
        self.last_event: dict | None = st.get("last_event")
        self.flow_id: str = str(FLOW_VERSION)          # set by the app from the current input mapping
        # records valued by an older method are re-valued on start-up
        self.export_fallback: float | None = None      # your current export rate, for half-hours without one
        self.needs_revalue = bool(st) and st.get("method") != METHOD_VERSION
        self._rows: dict[str, tuple] = {}             # older days' report rows, so years aren't recalculated each time

    # --- files ------------------------------------------------------------------------
    def _day_path(self, day: date | str) -> str:
        return os.path.join(self.folder, f"{day if isinstance(day, str) else day.isoformat()}.json")

    def _local_day(self, t: datetime) -> date:
        return (t.astimezone(self.tz) if self.tz else t).date()

    def recorded_days(self) -> list[str]:
        """ISO dates with a half-hour record file, oldest first."""
        return sorted(x[:10] for x in os.listdir(self.folder) if x[:4].isdigit() and x.endswith(".json"))

    def day_records(self, day: date) -> list[dict]:
        return _read_json(self._day_path(day), [])

    def _est_path(self) -> str:
        return os.path.join(self.folder, "est_days.json")

    def est_days(self) -> set[str]:
        """ISO dates holding half-hours that were estimated (the inverter link was down): kept out of what is learned
        and of the simulator, the tests and the savings tally, which need the inverter's own readings."""
        return set(_read_json(self._est_path(), []))

    def _note_est_day(self, day: date) -> None:
        days = self.est_days() | {day.isoformat()}
        _write_json(self._est_path(), sorted(days))

    def trusted_days(self) -> list[str]:
        """`recorded_days()` without the days that hold estimated half-hours."""
        bad = self.est_days()
        return [d for d in self.recorded_days() if d not in bad]

    def _save_state(self) -> None:
        _write_json(os.path.join(self.folder, "state.json"), {
            "method": METHOD_VERSION, "ledger": self.ledger.to_list(), "sim_kwh": self.sim.kwh,
            "cheap_tods": self.cheap_history, "last_event": self.last_event})

    def prune(self, today: date) -> None:
        cutoff = (today - timedelta(days=KEEP_DAYS)).isoformat()
        history_cutoff = (today - timedelta(days=HISTORY_KEEP_DAYS)).isoformat()
        for name in os.listdir(self.folder):
            if name.startswith("plans-"):
                day, limit = name[6:16], history_cutoff
            elif name.startswith("ran-"):
                day, limit = name[4:14], cutoff
            else:
                day, limit = (name[5:15] if name.startswith("plan-") else name[:10]), cutoff
            if day < limit and name.endswith(".json") and day[:4].isdigit():
                os.remove(os.path.join(self.folder, name))

    # --- recording ----------------------------------------------------------------------
    def window(self) -> set[int]:
        """The overnight window used to tell a smart slot from the regular cheap rate: the owner's fixed one, else the
        one learned from the rates seen."""
        return chosen_window(self.cheap_history, self.fixed_window)

    def learn_rates(self, r: Readings) -> None:
        for day, tods in cheap_tods(r.rates, self.tz).items():
            self.cheap_history[day] = sorted(tods)
        for day in sorted(self.cheap_history)[:-WINDOW_DAYS]:
            del self.cheap_history[day]

    def add(self, hh: HalfHour, r: Readings, *, capacity: float, eff: float, floor_soc: float, max_kw: float,
            includes_ev: bool, axle_value: float = 1.0, grid_event_plus_export: bool = True,
            keep_existing: bool = False, engine: str | None = None, live: bool | None = None,
            profile: str | None = None, est: str | None = None) -> dict | None:
        """Value a completed half-hour and store it. Returns the stored record, or None if it can't be valued.

        keep_existing: don't replace a half-hour already fully recorded (a backfill never overwrites a full live
        record, but does fill in one cut short by a restart).
        engine / live: the engine chosen and whether it was in control (Active, not paused) when the record was
        written (`day_engine`); a backfill from history passes neither, so those records carry no tag.
        profile: engine v2's settings profile in use (`day_engine_info` reports it); only engine v2 records carry one.
        """
        self.learn_rates(r)
        window = self.window()
        export = hh.export_rate if hh.export_rate is not None else (
            r.export_rate if r.export_rate is not None else (self.export_fallback or 0.0))
        rt = rates_at(hh.start, r.rates, window, export, hh.import_rate, self.tz)
        if rt is None or hh.seconds < 60:
            return None
        rec = hh.as_dict()
        rec["v"] = process(rec, rt, self.ledger, self.sim, capacity=capacity, eff=eff, floor_soc=floor_soc,
                           max_kw=max_kw, includes_ev=includes_ev, axle_value=axle_value,
                           grid_event_plus_export=grid_event_plus_export)
        day = self._local_day(hh.start)
        records = self.day_records(day)
        rec["fv"] = self.flow_id
        if engine is not None:
            rec["engine"] = engine
        if live is not None:
            rec["live"] = bool(live)
        if profile is not None:
            rec["profile"] = profile
        if keep_existing and any(x.get("start") == rec["start"] and x.get("fv") == self.flow_id
                                 and (x.get("seconds") or 0) >= 0.8 * 1800 for x in records):
            return None                     # a full live half-hour wins; a partial one (restart) is replaced
        rec["source"] = "history" if keep_existing else "live"
        if est:
            rec["est"] = est                  # built from the grid meter alone while the inverter link was down
            self._note_est_day(day)
        records = sorted([x for x in records if x.get("start") != rec["start"]] + [rec], key=lambda x: x["start"])
        _write_json(self._day_path(day), records)
        self._note_event(rec)
        self._save_state()
        return rec

    def day_engine_info(self, day: date) -> dict | None:
        """Which engine ran a day: {"engine": "v1"|"v2"|"mixed", "live": bool}, or None with no records. A day that
        engine v2 ran also says its settings profile ("profile": the name, or "mixed" when it changed during the day)
        when the records carry one.

        Records with `live` true decide (a record without the key is an old one: v1, counted live); a day with no
        live record gives the engine the records say was chosen, with live false. Both engines live in one day:
        "mixed"."""
        recs = self.day_records(day)
        if not recs:
            return None
        if any("engine" in x for x in recs):          # half-hours filled in from history carry no tag: leave them out
            recs = [x for x in recs if "engine" in x or x.get("source") != "history"]
        live = [x for x in recs if x.get("live", True)]
        pool, is_live = (live, True) if live else (recs, False)
        engines = {x.get("engine") or "v1" for x in pool}
        info = {"engine": engines.pop() if len(engines) == 1 else "mixed", "live": is_live}
        profiles = {x["profile"] for x in pool if x.get("profile") is not None and x.get("engine") == "v2"}
        if profiles:
            info["profile"] = profiles.pop() if len(profiles) == 1 else "mixed"
        return info

    def day_engine(self, day: date) -> str | None:
        """`day_engine_info(day)["engine"]`: "v1", "v2", "mixed", or None when the day has no records."""
        info = self.day_engine_info(day)
        return info["engine"] if info else None

    def days_to_backfill(self, today: date, days: int) -> list[date]:
        """Recent days with less than 90% recorded (by the current flow method), oldest first; today is always
        included so half-hours before PowerEngine started (or during a restart) are filled in."""
        out = []
        for i in range(days, -1, -1):
            d = today - timedelta(days=i)
            recs = [x for x in self.day_records(d) if x.get("fv") == self.flow_id]
            if i == 0 or sum(x.get("seconds") or 0.0 for x in recs) < 0.9 * 86400:
                out.append(d)
        return out

    def mark_free(self, windows) -> int:
        """Flag stored half-hours that start inside a free-power session and weren't recorded as free: the session
        can reach Home Assistant after it has begun. Returns how many changed; the caller then re-values."""
        changed = 0
        for w in windows:
            day, last = self._local_day(w.start), self._local_day(w.end)
            while day <= last:
                records = self.day_records(day)
                late = [x for x in records
                        if not x.get("free") and w.start <= datetime.fromisoformat(x["start"]) < w.end]
                for x in late:
                    x["free"] = True
                if late:
                    _write_json(self._day_path(day), records)
                    changed += len(late)
                day += timedelta(days=1)
        return changed

    def revalue(self, *, full: bool = False, capacity: float, eff: float, floor_soc: float, max_kw: float,
                includes_ev: bool, axle_value: float = 1.0, grid_event_plus_export: bool = True) -> int:
        """Re-value the stored half-hours of the last REVALUE_DAYS (every one with `full`, for a change of method) in
        time order with a fresh ledger and simulation.

        Needed after a backfill (older half-hours arrived after newer ones) or a change of method. Smart slots are
        re-decided with the current overnight window. Returns the number of half-hours valued.
        """
        window = self.window()
        self.ledger, self.sim, self.last_event = Ledger(), SimDefault(), None
        n = 0
        names = sorted(x for x in os.listdir(self.folder) if x[:4].isdigit() and x.endswith(".json"))
        if names and not full:
            since = (date.fromisoformat(names[-1][:10]) - timedelta(days=REVALUE_DAYS)).isoformat()
            names = [x for x in names if x[:10] >= since]
        for name in names:
            path = os.path.join(self.folder, name)
            records = sorted(_read_json(path, []), key=lambda x: x["start"])
            for rec in records:
                v = rec.get("v") or {}
                if "act" not in v:
                    continue
                start = datetime.fromisoformat(rec["start"])
                if rec.get("export_rate") is None and not v.get("exp") and self.export_fallback:
                    v = {**v, "exp": self.export_fallback}     # rebuilt before the export rate had any history
                rt = reclassify(start, v, window, self.tz)
                rec["v"] = process(rec, rt, self.ledger, self.sim, capacity=capacity, eff=eff, floor_soc=floor_soc,
                                   max_kw=max_kw, includes_ev=includes_ev, axle_value=axle_value,
                           grid_event_plus_export=grid_event_plus_export)
                self._note_event(rec)
                n += 1
            _write_json(path, records)
        self._save_state()
        return n

    def _note_event(self, rec: dict) -> None:
        """The last Axle or free-power event, whole: back-to-back half-hours of the same kind add up (before 0.9.55
        only the event's final half-hour was shown)."""
        v = rec["v"]
        if not (v.get("event") and v.get("event_kwh", 0) >= 0.1):     # ignore a flag with next to no energy
            return
        start = datetime.fromisoformat(rec["start"])
        # The slot's own end, not start + the seconds the recorder covered: a half-hour with a few minutes of missing
        # readings is shorter than 1800 s, and its successor then looked like a new event (29 Oct 2026: 18:00 was
        # recorded as 1617 s, so 18:30 started "another" event and the whole one showed as one half-hour).
        end = start + timedelta(seconds=1800)
        vals = {"kwh": v["event_kwh"], "pay": v.get("event_pay", 0.0), "gross": v["event_gross"],
                "energy": v.get("event_energy", 0.0), "net": v["event_net"]}
        ev = self.last_event
        if ev and ev.get("type") == v["event"] and ev.get("end") and \
                abs((datetime.fromisoformat(ev["end"]) - start).total_seconds()) < 120:
            for k, x in vals.items():
                ev[k] = round((ev.get(k) or 0.0) + x, 2)
            ev["end"] = end.isoformat()
            ev["half_hours"] = ev.get("half_hours", 1) + 1
            return
        local = start.astimezone(self.tz) if self.tz else start
        self.last_event = {"type": v["event"], "date": local.date().isoformat(), "time": local.strftime("%H:%M"),
                           "end": end.isoformat(), "half_hours": 1, **{k: round(x, 2) for k, x in vals.items()}}

    # --- plan snapshots (for plan-vs-actual) ------------------------------------------------
    def save_plan_snapshot(self, day: date, snapshot: dict) -> None:
        _write_json(os.path.join(self.folder, f"plan-{day.isoformat()}.json"), snapshot)

    def plan_snapshot(self, day: date) -> dict | None:
        return _read_json(os.path.join(self.folder, f"plan-{day.isoformat()}.json"), None)

    def plan_history(self, day: date) -> dict:
        """{"HH:00": snapshot} of the first plan made in each hour of that day (Plan history tab)."""
        return _read_json(os.path.join(self.folder, f"plans-{day.isoformat()}.json"), {}) or {}

    def save_plan_history(self, day: date, hour: str, snapshot: dict) -> None:
        plans = self.plan_history(day)
        plans[hour] = snapshot
        _write_json(os.path.join(self.folder, f"plans-{day.isoformat()}.json"), plans)

    def ran_plan(self, day: date) -> dict | None:
        """The plan that actually ran on that day: each half-hour as the plan had it when that half-hour came."""
        return _read_json(os.path.join(self.folder, f"ran-{day.isoformat()}.json"), None)

    def record_ran(self, day: date, slot: dict, window: dict | None) -> None:
        """Store the plan's slot (and the window it sat in) for the half-hour now running, replacing an earlier
        version of the same half-hour (a replan changes it). Windows are keyed by start and action."""
        data = self.ran_plan(day) or {"made_at": None, "slots": [], "windows": []}
        data["slots"] = sorted([x for x in data["slots"] if x["start"] != slot["start"]] + [slot],
                               key=lambda x: x["start"])
        if window:
            data["windows"] = sorted([w for w in data["windows"] if (w.get("start"), w.get("action")) !=
                                      (window.get("start"), window.get("action"))] + [window],
                                     key=lambda w: w.get("start") or "")
        _write_json(os.path.join(self.folder, f"ran-{day.isoformat()}.json"), data)

    def health(self, today: date, checks: dict | None, days: int = SHOW_DAYS) -> dict:
        """Findings (inputs + yesterday's data) and plan-vs-actual accuracy for recent days."""
        from .health import accuracy, data_findings, input_findings, overall
        yesterday = today - timedelta(days=1)
        findings = input_findings(checks or {})
        findings += data_findings([x for x in self.day_records(yesterday) if x.get("fv") == self.flow_id],
                                  yesterday.strftime("%a %d %b"))
        acc = []
        for i in range(days, 0, -1):
            d = today - timedelta(days=i)
            a = accuracy(self.day_records(d), self.plan_snapshot(d))
            if a:
                acc.append({"date": d.isoformat(), **a})
        return {"state": overall(findings), "findings": findings, "accuracy": acc}

    # --- measured losses ------------------------------------------------------------------
    def halves(self, today: date, days: int = MEASURE_DAYS) -> list[dict]:
        """Recorded half-hours of the last `days` complete days (oldest first), for learning."""
        out: list[dict] = []
        for i in range(days, 0, -1):
            d = today - timedelta(days=i)
            out += sorted((x for x in self.day_records(d) if x.get("fv") == self.flow_id and not x.get("est")),
                          key=lambda x: x["start"])
        return out

    def measure(self, today: date, capacity: float, days: int = MEASURE_DAYS) -> dict:
        """Battery round-trip efficiency and system losses from the recorded flows (complete days only).

        Battery: energy in (charging) and out (discharging) plus the change in stored energy over the window give
        the one-way efficiency e from  in*e - out/e = dE  (charge and discharge losses assumed equal); the round
        trip is e squared. Needs MIN_MEASURE_DAYS of data and a reasonable amount of cycling.
        System losses per day: everything supplied (solar, grid, battery) minus everything used (house, car,
        battery charging, export): inverter conversion, standby and heat.
        """
        b_in = b_out = 0.0
        soc_first = soc_last = None
        losses: list[tuple[str, float]] = []
        n_days = 0
        halves: list[dict] = []
        for i in range(days, 0, -1):
            d = today - timedelta(days=i)
            recs = sorted((x for x in self.day_records(d) if x.get("fv") == self.flow_id and not x.get("est")),
                          key=lambda x: x["start"])
            if not recs or sum(x.get("seconds") or 0.0 for x in recs) < 0.9 * 86400:
                continue
            n_days += 1
            halves += recs
            day_in = sum(x.get("battery_in") or 0.0 for x in recs)
            day_out = sum(x.get("battery_out") or 0.0 for x in recs)
            b_in, b_out = b_in + day_in, b_out + day_out
            if soc_first is None:
                soc_first = next((x["soc_start"] for x in recs if x.get("soc_start") is not None), None)
            soc_last = next((x["soc_end"] for x in reversed(recs) if x.get("soc_end") is not None), soc_last)
            supplied = sum((x.get("solar") or 0.0) + (x.get("grid_import") or 0.0) for x in recs) + day_out
            used = sum((x.get("house") or 0.0) + (x.get("car") or 0.0) + (x.get("grid_export") or 0.0)
                       for x in recs) + day_in
            pct = (supplied - used) / supplied * 100 if supplied > 0 else None
            losses.append((d.isoformat(), round(supplied - used, 2), round(pct, 1) if pct is not None else None))
        out: dict = {"days": n_days, "battery_in": round(b_in, 1), "battery_out": round(b_out, 1),
                     "losses": losses, "measured": False, "rte": None, "efficiency": None}
        if losses:
            yesterday = (today - timedelta(days=1)).isoformat()
            out["losses_yesterday"] = losses[-1][1] if losses[-1][0] == yesterday else None
            out["losses_pct_yesterday"] = losses[-1][2] if losses[-1][0] == yesterday else None
            out["losses_avg"] = round(sum(v[1] for v in losses) / len(losses), 2)
            pcts = [v[2] for v in losses if v[2] is not None]
            out["losses_pct_avg"] = round(sum(pcts) / len(pcts), 1) if pcts else None
        if n_days >= MIN_MEASURE_DAYS and b_in >= 20 and b_out >= 20 and soc_first is not None and soc_last is not None:
            d_e = (soc_last - soc_first) / 100 * capacity
            e = (d_e + (d_e * d_e + 4 * b_in * b_out) ** 0.5) / (2 * b_in)
            if 0.8 <= e <= 1.0:
                out.update(measured=True, efficiency=round(e, 4), rte=round(e * e, 4))
        out.update(battery_parameters(halves, out["efficiency"] or 0.95, capacity, n_days >= MIN_MEASURE_DAYS))
        return out

    # --- reporting ----------------------------------------------------------------------
    def summary(self, day: date, today: date, *, scenario_params: dict | None = None) -> dict | None:
        records = self.day_records(day)
        if not records:
            return None
        complete = day < today
        standing = next((x.get("standing") for x in reversed(records) if x.get("standing") is not None), None)
        s = day_summary(records, standing_per_day=standing, complete=complete, **(scenario_params or {}))
        s["date"] = day.isoformat()
        s["steps"] = [[name, round(val, 2)] for name, val in steps(s)]
        return s

    def recent(self, today: date, days: int = SHOW_DAYS, *, scenario_params: dict | None = None) -> list[dict]:
        out = []
        for i in range(days, -1, -1):
            s = self.summary(today - timedelta(days=i), today, scenario_params=scenario_params)
            if s:
                out.append(s)
        return out

    def day_row(self, day: date, today: date, scenario_params: dict | None) -> dict | None:
        """A past day's report row (`daily_rows`), remembered until its file or the battery figures it is worked out
        with change in a way that shows: five years of days are too many to recalculate every half-hour."""
        try:
            st = os.stat(self._day_path(day))
            mark = (st.st_mtime_ns, st.st_size,
                    tuple(sorted((k, round(v, 1) if isinstance(v, float) else v)
                                 for k, v in (scenario_params or {}).items())))
        except OSError:
            mark = None                                   # no file: nothing to remember
        key = day.isoformat()
        if mark is not None and key in self._rows and self._rows[key][0] == mark:
            return self._rows[key][1]
        s = self.summary(day, today, scenario_params=scenario_params)
        rows = daily_rows([s]) if s else []
        row = rows[0] if rows else None
        if mark is not None:
            self._rows[key] = (mark, row)
        return row

    def older(self, today: date, *, scenario_params: dict | None = None) -> list[dict]:
        """The report rows of the days before the waterfall's window, back as far as KEEP_DAYS, oldest first."""
        out = []
        for i in range(KEEP_DAYS, WATERFALL_WINDOW_DAYS, -1):
            row = self.day_row(today - timedelta(days=i), today, scenario_params)
            if row:
                out.append(row)
        return out

    def months(self, today: date, months: int = 12) -> list[dict]:
        """Everyday totals and event totals per calendar month (rolling 12 months). The last EVENT_DAYS_MONTHS months
        also list their days with events (`ev_days`: date, Axle kWh, Axle plus export, energy used, net, free-power
        kWh, net, Axle's pay)."""
        by: dict[str, dict] = {}
        keep_from = date(today.year, today.month, 1) - timedelta(days=31 * (EVENT_DAYS_MONTHS - 1))
        keep_from = date(keep_from.year, keep_from.month, 1)
        y, m = today.year, today.month - (months - 1)
        while m <= 0:
            m, y = m + 12, y - 1
        d = date(y, m, 1)
        while d <= today:
            s = self.summary(d, today)
            if s:
                key = d.strftime("%Y-%m")
                mo = by.setdefault(key, {"month": key, "actual": 0.0, "standing": 0.0, "s0": 0.0,
                                         "axle_kwh": 0.0, "axle_pay": 0.0, "axle_gross": 0.0, "axle_energy": 0.0,
                                         "axle_net": 0.0,
                                         "free_power_kwh": 0.0, "free_power_net": 0.0, "event_metered": 0.0,
                                         "days": 0})
                mo["actual"] += s["actual"]
                mo["standing"] += s.get("standing", 0.0)
                mo["s0"] += s["s0"]
                mo["days"] += 1
                if d >= keep_from:
                    mo.setdefault("ev_days", [])
                if s["events"] and d >= keep_from:
                    ax, fp = s["events"].get("axle") or {}, s["events"].get("free_power") or {}
                    mo["ev_days"].append([
                        d.isoformat(), *(round(ax.get(k, 0.0), 2) for k in ("kwh", "gross", "energy", "net")),
                        round(fp.get("kwh", 0.0), 2), round(fp.get("net", 0.0), 2), round(ax.get("pay", 0.0), 2)])
                for kind, e in s["events"].items():
                    mo[f"{kind}_net"] = mo.get(f"{kind}_net", 0.0) + e["net"]
                    mo[f"{kind}_kwh"] = mo.get(f"{kind}_kwh", 0.0) + e["kwh"]
                    if kind == "axle":
                        mo["axle_pay"] += e.get("pay", 0.0)
                        mo["axle_gross"] += e["gross"]
                        mo["axle_energy"] += e.get("energy", 0.0)
                    mo["event_metered"] += e["metered"]
            d += timedelta(days=1)
        return [{k: (round(v, 2) if isinstance(v, float) else v) for k, v in m.items()} for m in by.values()]


EVENT_DAYS_MONTHS = 3        # months (this one and the two before) whose days with events are listed

WATERFALL_PERIODS = ("today", "yesterday", "week", "month", "days30")
WATERFALL_WINDOW_DAYS = 31   # enough for the 'days30' period, whatever SHOW_DAYS (cost_days) is
# Days older than that go in compact form to cost_history, cost_history_2 and cost_history_3 (newest days in the first):
# each holds up to HISTORY_PER_SENSOR days, about 70 bytes a day, so it stays well under the 16 KB attribute limit.
HISTORY_KEYS = ("cost_history", "cost_history_2", "cost_history_3")
HISTORY_PER_SENSOR = 150
# Day by day goes back this far (the three sensors); before that the report has one row a week, in cost_history_weeks
# and cost_history_weeks_2 (150 weeks each, nearly six years).
HISTORY_DAILY_DAYS = len(HISTORY_KEYS) * HISTORY_PER_SENSOR
WEEK_KEYS = ("cost_history_weeks", "cost_history_weeks_2")
WEEKS_PER_SENSOR = 150
# The older days' energy flows (where the energy went), in sensors of their own, split as the figures above are:
# with them in the same sensors each would pass 16 KB.
FLOW_KEYS = ("cost_flows", "cost_flows_2", "cost_flows_3")
FLOW_WEEK_KEYS = ("cost_flows_weeks", "cost_flows_weeks_2")


def _step_value(period: dict, label: str) -> float:
    return next((s["value"] for s in period["steps"] if s["label"] == label), 0.0)


def cost_entity_states(book: CostBook, today: date, months: list[dict] | None = None,
                       scenario_params: dict | None = None) -> dict:
    """key -> (state, attributes) for the cost_* and event_* entities.

    scenario_params (capacity, eff, floor_soc, max_kw, includes_ev): when given, cost_days's daily summaries
    also carry each day's what-if scenarios (see costs.day_scenarios), and cost_waterfall is published from
    them; without it (no config yet) both fall back to their old, scenario-free shape.
    """
    days = book.recent(today, scenario_params=scenario_params)
    today_s = next((d for d in days if d["date"] == today.isoformat()), None)
    past = [d for d in days if d["complete"]]
    yesterday = past[-1] if past else None
    month_key = today.strftime("%Y-%m")
    this_month = next((m for m in months or [] if m["month"] == month_key), None)
    ev = book.last_event
    tm = this_month or {}
    month_events = round(tm.get("axle_net", 0.0) + tm.get("free_power_net", 0.0), 2)
    out = {
        "cost_today": (today_s["actual"] if today_s else "unknown", today_s or {}),
        # against no solar or battery (S0), with any Axle/free-power event value added back
        "cost_saved_today": (round(today_s["s0"] - today_s["actual"] + sum(e.get("net", 0.0) for e in
                                   (today_s.get("events") or {}).values()), 2) if today_s else "unknown",
                             {"cost": today_s["actual"], "without_solar_or_battery": today_s["s0"]} if today_s else {}),
        "cost_days": (yesterday["actual"] if yesterday else "unknown",
                      {"days": [{k: v for k, v in d.items() if k != "flows"} for d in days], "method": METHOD_VERSION,
                       "ledger_kwh": round(book.ledger.kwh, 2), "ledger_value": round(book.ledger.value, 2)}),
        "event_last": (ev["net"] if ev else "unknown", ev or {}),
        "event_months": (month_events, {"months": months or [], "names": {"event": N("event")}}),
    }
    if scenario_params is not None:
        # up to 31 days of summaries for the waterfall, independent of however many cost_days shows (SHOW_DAYS)
        wf_days = book.recent(today, days=WATERFALL_WINDOW_DAYS, scenario_params=scenario_params)
        periods = {p: waterfall(wf_days, p) for p in WATERFALL_PERIODS}
        # `daily` and `names` let the card total any range of dates (a custom period) with the same steps
        out["cost_waterfall"] = (-_step_value(periods["yesterday"], "PowerEngine"),
                                 {"periods": periods, "daily": daily_rows(wf_days),
                                  "names": {"tariff": N("tariff"), "event": N("event")}})
        out.update(history_entities(book.older(today, scenario_params=scenario_params), today))
    return out


def week_rows(rows: list[dict]) -> list[dict]:
    """Day rows (oldest first) added up into one row a week, Monday to Sunday: dated its Monday, with `n` the days
    it holds. Every figure in a day row adds up."""
    out: list[dict] = []
    for r in rows:
        d = date.fromisoformat(r["date"])
        monday = (d - timedelta(days=d.weekday())).isoformat()
        if not out or out[-1]["date"] != monday:
            out.append({"date": monday, "done": True, "n": 0, **dict.fromkeys(HISTORY_FIELDS, 0.0)})
        w = out[-1]
        w["n"] += 1
        for k in HISTORY_FIELDS:
            w[k] = round(w[k] + (r.get(k) or 0.0), 4 if k not in ("bin", "bout") else 2)
        if r.get("fl"):
            w["fl"] = [round(a + b, 1) for a, b in zip(w.get("fl") or [0.0] * len(r["fl"]), r["fl"], strict=True)]
            w["fn"] = w.get("fn", 0) + 1
    for w in out:
        for k in HISTORY_FIELDS:
            w[k] = round(w[k], 2)
    return out


def _chunks(rows: list[dict], keys: tuple, per: int, pack) -> dict:
    """`rows` (oldest first) split newest first across `keys`: key -> (how many it holds, the packed rows)."""
    out = {}
    for n, key in enumerate(keys):
        end = len(rows) - n * per
        chunk = rows[max(0, end - per):max(0, end)]
        packed = pack(chunk)
        out[key] = (packed.get("days", 0), packed)
    return out


def history_entities(rows: list[dict], today: date) -> dict:
    """The older days (before the waterfall's window), key -> (state, attributes): day by day back HISTORY_DAILY_DAYS
    in cost_history, _2 and _3, and week by week before that in cost_history_weeks and _2; newest first in each. The
    state is the number of rows. They change only when a day completes, so the recorder keeps one copy a day. The same
    days' energy flows are beside them in cost_flows, _2, _3 and cost_flows_weeks, _2."""
    start = today - timedelta(days=WATERFALL_WINDOW_DAYS + HISTORY_DAILY_DAYS)
    start += timedelta(days=(7 - start.weekday()) % 7)                    # from a Monday, so no week is split
    since = start.isoformat()
    daily = [r for r in rows if r["date"] >= since]
    weeks = week_rows([r for r in rows if r["date"] < since])
    return {**_chunks(daily, HISTORY_KEYS, HISTORY_PER_SENSOR, history_pack),
            **_chunks(weeks, WEEK_KEYS, WEEKS_PER_SENSOR, lambda c: history_pack(c, (*HISTORY_FIELDS, "n"))),
            **_chunks(daily, FLOW_KEYS, HISTORY_PER_SENSOR, flow_pack),
            **_chunks(weeks, FLOW_WEEK_KEYS, WEEKS_PER_SENSOR, flow_pack)}


def battery_parameters(halves: list[dict], eff: float, configured_kwh: float, enough_days: bool) -> dict:
    """Usable capacity, highest charge/discharge rates seen and lowest state of charge, from recorded half-hours.

    Capacity: each half-hour's energy into storage (in x e - out / e) against its change in state of charge,
    fitted through zero (least squares). Only half-hours that moved the charge by 2% or more count, so the 1%
    steps of the SoC reading average out. Rates: the 98th percentile of half-hourly power, so a single spike
    doesn't count; they show what the battery has done, not necessarily its limit.
    """
    full = [h for h in halves if (h.get("seconds") or 0) >= 1500 and h.get("soc_start") is not None
            and h.get("soc_end") is not None]
    out: dict = {"capacity_kwh": None, "capacity_measured": False, "capacity_samples": 0,
                 "max_charge_kw": None, "max_discharge_kw": None, "min_soc": None}
    num = den = 0.0
    n = 0
    for h in full:
        ds = (h["soc_end"] - h["soc_start"]) / 100
        if abs(ds) < 0.02:
            continue
        de = (h.get("battery_in") or 0.0) * eff - (h.get("battery_out") or 0.0) / eff
        num, den, n = num + de * ds, den + ds * ds, n + 1
    out["capacity_samples"] = n
    if n and den:
        cap = num / den
        out["capacity_kwh"] = round(cap, 2)
        plausible = 0.7 * configured_kwh <= cap <= 1.3 * configured_kwh
        out["capacity_measured"] = bool(enough_days and n >= 100 and plausible)

    def p98(values: list[float]) -> float | None:
        v = sorted(x for x in values if x > 0.05)
        return round(v[min(len(v) - 1, int(0.98 * len(v)))], 2) if v else None
    out["max_charge_kw"] = p98([(h.get("battery_in") or 0.0) * 3600 / h["seconds"] for h in full])
    out["max_discharge_kw"] = p98([(h.get("battery_out") or 0.0) * 3600 / h["seconds"] for h in full])
    socs = [h["soc_end"] for h in full]
    out["min_soc"] = min(socs) if socs else None
    return out
