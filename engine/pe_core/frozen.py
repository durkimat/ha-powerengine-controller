"""Spotting an inverter whose readings have stopped changing.

The age of a reading (`checks.STALE_AFTER`) can't catch a lost inverter link: the SolaX Modbus integration keeps
publishing its last values, so Home Assistant keeps stamping them as fresh. On 9-11 Dec 2026 PowerEngine ran 44 hours on
frozen readings (mode "charge", the battery "85%") and said nothing. A live inverter's house load changes every few
seconds, so a house load that has not moved by a single watt for ten minutes, with every other mapped inverter power
reading still too, is a link that has gone.

Pure: feed it the readings each time the inputs are checked; it says which roles to treat as stale.
"""

from __future__ import annotations

from datetime import datetime, timedelta

FROZEN_AFTER = timedelta(minutes=10)
ANCHOR = "house_load_power"                    # never exactly constant on a live house


class FrozenWatch:
    def __init__(self, after: timedelta = FROZEN_AFTER):
        self.after = after
        self._seen: dict[str, tuple[float, datetime]] = {}     # role -> (value, when it last changed)

    def observe(self, now: datetime, readings: dict[str, float | None]) -> dict[str, timedelta]:
        """Roles to treat as stale now, role -> how long unchanged. `readings` are the inverter's own live power
        readings by role (None when unreadable). Empty unless the anchor and every other reading have been exactly
        still for `after`, and the anchor is not zero."""
        for role, value in readings.items():
            if value is None:
                self._seen.pop(role, None)
                continue
            old = self._seen.get(role)
            if old is None or old[0] != value:
                self._seen[role] = (value, now)
        for role in [r for r in self._seen if r not in readings]:
            del self._seen[role]
        anchor = self._seen.get(ANCHOR)
        if anchor is None or anchor[0] == 0:
            return {}
        still = {role: now - at for role, (value, at) in self._seen.items()}
        if len(still) < 2 or any(age < self.after for age in still.values()):
            return {}
        return still
