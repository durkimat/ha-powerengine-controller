"""Energy flows: who supplied what to whom, per half-hour.

Each 30-second reading is split into flows from three sources (solar, grid import, battery discharge) to four
destinations (house, car, battery charge, export). The split is a convention, applied the same way every time:

1. Solar, then the battery, then the grid supply the house and the car (in that order).
2. Solar left over charges the battery, then is exported.
3. Battery discharge left over is exported.
4. Grid import left over charges the battery.

Grid import and export themselves are metered, so they are never guessed; anything the meters don't account for
(inverter losses, standby, sensor mismatch) is kept as `unallocated` so the cost reconciliation can show it.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta

from .readings import Readings

HALF = timedelta(minutes=30)
FLOW_VERSION = 2          # bump when the way flows are measured changes; older days are rebuilt from history
MAX_GAP_S = 300                     # longer gaps between readings aren't integrated

FLOWS = ("s_h", "s_c", "s_b", "s_e", "b_h", "b_c", "b_e", "g_h", "g_c", "g_b")
SOURCES = {"s": "solar", "b": "battery", "g": "grid"}
SINKS = {"h": "house", "c": "car", "b": "battery", "e": "export"}


def half_hour(t: datetime) -> datetime:
    return t.replace(minute=0 if t.minute < 30 else 30, second=0, microsecond=0)


def allocate(solar_w: float, grid_w: float, battery_w: float, house_w: float, car_w: float) -> dict[str, float]:
    """Split one instant's power (W) into flows (W). grid + = import, battery + = discharge."""
    src = {"s": max(0.0, solar_w), "b": max(0.0, battery_w), "g": max(0.0, grid_w)}
    need = {"h": max(0.0, house_w), "c": max(0.0, car_w)}
    room = {"b": max(0.0, -battery_w), "e": max(0.0, -grid_w)}
    out = dict.fromkeys(FLOWS, 0.0)

    def give(s: str, d: str, pool: dict) -> None:
        amount = min(src[s], pool[d])
        if amount > 0:
            out[f"{s}_{d}"] += amount
            src[s] -= amount
            pool[d] -= amount

    for s in ("s", "b", "g"):                  # 1. the house and car first
        give(s, "h", need)
        give(s, "c", need)
    give("s", "b", room)                        # 2. solar left over: battery, then export
    give("s", "e", room)
    give("b", "e", room)                        # 3. battery left over: export
    give("g", "b", room)                        # 4. grid left over: battery
    out["unallocated_src"] = sum(src.values())
    out["unallocated_sink"] = sum(need.values()) + sum(room.values())
    return out


BMS_LIM_FROM_SOC = 80.0


@dataclass
class HalfHour:
    """Energy (kWh) and context for one half-hour, built from readings as they arrive."""
    start: datetime
    kwh: dict[str, float] = field(default_factory=lambda: dict.fromkeys(FLOWS, 0.0))
    grid_import: float = 0.0          # metered, kWh
    grid_export: float = 0.0
    house: float = 0.0
    car: float = 0.0
    solar: float = 0.0
    battery_in: float = 0.0
    battery_out: float = 0.0
    unallocated_src: float = 0.0
    unallocated_sink: float = 0.0
    seconds: float = 0.0
    soc_start: float | None = None
    soc_end: float | None = None
    axle_s: float = 0.0               # seconds of the half-hour a grid event ran (counted with `seconds`)
    free: bool = False
    import_rate: float | None = None   # last rate seen (fallback when the rate list is missing)
    export_rate: float | None = None
    standing: float | None = None      # GBP/day
    cmd: str | None = None             # Active: the action PowerEngine held all half-hour ("mixed" if it changed)
    cmd_kw: float | None = None        # ...and the power it asked for (kW; the lowest if it varied)
    temp_c: float | None = None        # outside temperature (Open-Meteo), for learning
    tb_c: float | None = None          # estimated battery temperature
    noted: bool = False
    acting: str | None = None                             # the action in force now (the last one noted)
    cmd_s: dict = field(default_factory=dict)             # seconds each action was in force
    bms_lim: dict = field(default_factory=dict)   # whole SoC % (80+) -> lowest BMS charge limit seen there, W
    miss: dict = field(default_factory=dict)      # seconds not counted, by why (a reading missing, a gap, a late start)
    bms_min_w: float | None = None     # lowest BMS charge limit seen this half-hour at any level, W (cold learning)

    def lose(self, why: str, seconds: float) -> None:
        """Note time that is not in `seconds`, and why (so an incomplete day can say what it lacked)."""
        if seconds > 0:
            self.miss[why] = self.miss.get(why, 0.0) + seconds

    def note_limit(self, soc: float | None, charge_w: float | None) -> None:
        """The battery's own charge limit at this level (kept from 80%, where it starts to taper), for learning."""
        if charge_w is not None:
            self.bms_min_w = float(charge_w) if self.bms_min_w is None else min(self.bms_min_w, float(charge_w))
        if soc is None or charge_w is None or soc < BMS_LIM_FROM_SOC:
            return
        k = int(soc)
        self.bms_lim[k] = min(self.bms_lim.get(k, charge_w), float(charge_w))

    def note(self, action: str | None, kw: float | None) -> None:
        """What PowerEngine asked the inverter to do during this half-hour (None: not in control)."""
        if not self.noted:
            self.cmd, self.cmd_kw = action, kw
        elif self.cmd != action:
            self.cmd, self.cmd_kw = "mixed", None
        elif kw is not None and self.cmd_kw is not None:
            self.cmd_kw = min(self.cmd_kw, kw)
        self.noted = True
        self.acting = action

    def add(self, r: Readings, dt_s: float, tail: bool = False) -> None:
        """`tail`: `r` was read after this half-hour ended and only closes its last seconds: its energy counts
        here, but its prices and free power belong to the next one."""
        if self.soc_start is None:
            self.soc_start = r.battery_soc
        if r.battery_soc is not None:
            self.soc_end = r.battery_soc
        if not tail:
            self.free = self.free or r.free_active
            self.import_rate = r.import_rate if r.import_rate is not None else self.import_rate
            self.export_rate = r.export_rate if r.export_rate is not None else self.export_rate
        if r.standing_charge is not None:
            self.standing = r.standing_charge
        if dt_s <= 0:
            return
        if self.acting is not None:
            self.cmd_s[self.acting] = self.cmd_s.get(self.acting, 0.0) + dt_s
        absent = [name for name, v in (("grid_power", r.grid_power), ("battery_power", r.battery_power),
                                       ("house_power", r.house_power)) if v is None]
        if absent:
            for name in absent:
                self.lose(name, dt_s)
            return
        h = dt_s / 3600 / 1000                         # W -> kWh over dt
        car_w = (r.ev_power or 0.0) if r.ev_state() == "charging" else 0.0
        solar_w = r.solar_power or 0.0
        f = allocate(solar_w, r.grid_power, r.battery_power, r.house_power, car_w)
        for k in FLOWS:
            self.kwh[k] += f[k] * h
        self.unallocated_src += f["unallocated_src"] * h
        self.unallocated_sink += f["unallocated_sink"] * h
        self.grid_import += max(0.0, r.grid_power) * h
        self.grid_export += max(0.0, -r.grid_power) * h
        self.battery_out += max(0.0, r.battery_power) * h
        self.battery_in += max(0.0, -r.battery_power) * h
        self.house += max(0.0, r.house_power) * h
        self.car += car_w * h
        self.solar += solar_w * h
        self.seconds += dt_s
        if r.axle_active:
            self.axle_s += dt_s

    def as_dict(self) -> dict:
        d = {k: round(v, 5) for k, v in self.kwh.items()}
        d.update({k: (round(v, 5) if isinstance(v, float) else v) for k, v in {
            "start": self.start.isoformat(), "grid_import": self.grid_import, "grid_export": self.grid_export,
            "house": self.house, "car": self.car, "solar": self.solar, "battery_in": self.battery_in,
            "battery_out": self.battery_out, "unallocated_src": self.unallocated_src,
            "unallocated_sink": self.unallocated_sink, "seconds": self.seconds, "soc_start": self.soc_start,
            "soc_end": self.soc_end, "axle": self.axle_s >= 0.5 * max(self.seconds, 1.0),
            "axle_s": self.axle_s, "free": self.free, "import_rate": self.import_rate,
            "export_rate": self.export_rate, "standing": self.standing, "cmd": self.cmd, "cmd_kw": self.cmd_kw,
            "temp_c": self.temp_c, "tb_c": self.tb_c}.items()})
        if self.cmd == "mixed" and self.cmd_s:                # which of them ran longest (the Today chart's strip)
            d["cmd_main"] = max(self.cmd_s, key=self.cmd_s.get)
        if self.bms_min_w is not None:
            d["bms_min_w"] = self.bms_min_w
        if self.bms_lim:
            d["bms_lim"] = {str(k): v for k, v in sorted(self.bms_lim.items())}
        if self.miss:
            d["miss"] = {k: round(v) for k, v in sorted(self.miss.items())}
        d["fv"] = str(FLOW_VERSION)            # replaced by the cost book's full flow id
        return d


class Recorder:
    """Feeds readings into half-hours; returns each half-hour once it is complete."""

    def __init__(self):
        self.current: HalfHour | None = None
        self.last: datetime | None = None

    def add(self, r: Readings) -> HalfHour | None:
        start = half_hour(r.now)
        done = None
        if self.current is not None and start != self.current.start:
            # credit the time up to the boundary to the old half-hour, the rest to the new one
            boundary = start
            if self.last is not None and self.last < boundary:
                gap = (boundary - self.last).total_seconds()
                if gap <= MAX_GAP_S:
                    self.current.add(r, gap, tail=True)
                self.last = boundary
            done, self.current = self.current, None
        if self.current is None:
            self.current = HalfHour(start)
            if self.last is None and (r.now - start).total_seconds() > 5:
                self.current.lose("late_start", (r.now - start).total_seconds())      # the app began part-way through
        dt = (r.now - self.last).total_seconds() if self.last else 0.0
        if dt > MAX_GAP_S:
            self.current.lose("gap", dt)                      # the app was not reading (a stall, or it was restarting)
        self.current.add(r, dt if dt <= MAX_GAP_S else 0.0)
        self.last = r.now
        return done

    def note(self, action: str | None, kw: float | None) -> None:
        if self.current is not None:
            self.current.note(action, kw)

    def note_limit(self, soc: float | None, charge_w: float | None) -> None:
        if self.current is not None:
            self.current.note_limit(soc, charge_w)
