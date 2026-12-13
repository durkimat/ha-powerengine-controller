"""PowerEngine's own dashboard, registered by the integration.

The engine writes the dashboard it ships to `dashboard.yaml` in its settings folder (and keeps it current). This adds a
Lovelace dashboard that reads that file, in the sidebar as "Power Engine", the same as a `lovelace: dashboards:` entry
in `configuration.yaml` would, so there is nothing to add there. An entry of that kind (the address `powerengine-dash`
is the one the install guide used to ask for) is left alone: it was there first and it wins.
"""

from __future__ import annotations

import logging
from pathlib import Path

from homeassistant.components import frontend
from homeassistant.core import HomeAssistant

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)
URL_PATH = "powerengine-dash"
TITLE = "Power Engine"
ICON = "mdi:lightning-bolt"
NEW_URL_PATH = "powerengine-new"
NEW_TITLE = "Power Engine new"        # sorts directly after "Power Engine" in the side panel
NEW_ICON = "mdi:lightning-bolt-outline"
NEW_FILE = "dashboard-new.yaml"
_KEY = f"{DOMAIN}_dashboard"                 # hass.data: {"mine": whether this integration registered the dashboard}
_KEY_NEW = f"{DOMAIN}_dashboard_new"


def _lovelace(hass: HomeAssistant):
    """Lovelace's data where it is running (not in recovery mode, not absent), else None."""
    try:
        from homeassistant.components.lovelace import LOVELACE_DATA
    except ImportError:
        return None
    return hass.data.get(LOVELACE_DATA)


def async_register(hass: HomeAssistant, path: Path) -> bool:
    """Add the dashboard to Home Assistant, reading `path`. True when it is there (ours or an earlier entry)."""
    return _add(hass, _KEY, URL_PATH, TITLE, ICON, path)


def async_sync_new(hass: HomeAssistant, path: Path, wanted: bool) -> None:
    """The redesigned dashboard's own entry ("Power Engine new", listed right after the present one): there while the
    engine writes its file, which it does while the New dashboard setting is on."""
    if wanted:
        _add(hass, _KEY_NEW, NEW_URL_PATH, NEW_TITLE, NEW_ICON, path)
    else:
        _remove(hass, _KEY_NEW, NEW_URL_PATH)


def _add(hass: HomeAssistant, key: str, url_path: str, title: str, icon: str, path: Path) -> bool:
    state = hass.data.setdefault(key, {"mine": False})
    if state["mine"]:
        return True
    lovelace = _lovelace(hass)
    if lovelace is None:
        return False
    if url_path in lovelace.dashboards or url_path in hass.data.get(frontend.DATA_PANELS, {}):
        _LOGGER.debug("A dashboard at /%s already exists: leaving it as it is", url_path)
        return True
    from homeassistant.components.lovelace.dashboard import LovelaceYAML
    config = {"mode": "yaml", "filename": str(path), "title": title, "icon": icon, "show_in_sidebar": True,
              "require_admin": False}
    try:
        frontend.async_register_built_in_panel(hass, "lovelace", sidebar_title=title, sidebar_icon=icon,
                                               frontend_url_path=url_path, config={"mode": "yaml"},
                                               require_admin=False, show_in_sidebar=True)
    except ValueError:
        return True                                  # the address was taken between the check and now
    lovelace.dashboards[url_path] = LovelaceYAML(hass, url_path, config)
    state["mine"] = True
    _LOGGER.info("The %s dashboard is in the sidebar (%s)", title, path)
    return True


def _remove(hass: HomeAssistant, key: str, url_path: str) -> None:
    """Take a dashboard of ours away again (an entry somebody else made is not ours to remove)."""
    state = hass.data.setdefault(key, {"mine": False})
    if not state["mine"]:
        return
    lovelace = _lovelace(hass)
    if lovelace is not None:
        lovelace.dashboards.pop(url_path, None)
    frontend.async_remove_panel(hass, url_path, warn_if_unknown=False)
    state["mine"] = False


def async_unregister(hass: HomeAssistant) -> None:
    _remove(hass, _KEY, URL_PATH)
    _remove(hass, _KEY_NEW, NEW_URL_PATH)
