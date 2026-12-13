"""The new dashboard (docs/plans/new-dashboard.md), made from the one in use.

It is built from the rendered old dashboard rather than kept as a second YAML file, so the two can't drift apart while
the new one is being built: each card is moved to its new page unchanged, except those a later stage has redrawn.
"""

from __future__ import annotations

import yaml

MENU = "custom:powerengine-menu-card"
NOW = "custom:powerengine-now-card"
DEMO = "custom:powerengine-demo-card"
FULL = {"columns": "full"}
# Monitoring cards that live behind a row on Now, not on its front
_MODE = ("custom:powerengine-toggle-card", "custom:powerengine-override-card")
# Status tiles that are always there on the old page. The others appear only while they have something to say.
_DETAIL = ("sensor.pe_state_status", "sensor.pe_state_control_method", "sensor.pe_diag_writes_today",
           "sensor.pe_cost_saved_today")


def _cards(view: dict) -> list[list[dict]]:
    """Each section's cards, without the demo card (every new page has its own)."""
    out = []
    for section in view.get("sections") or []:
        cards = [c for c in section.get("cards") or [] if c.get("type") != DEMO]
        if cards:
            out.append(cards)
    return out


def _title(cards: list[dict], fallback: str) -> str:
    for card in cards:
        if card.get("type") == "heading" and card.get("heading"):
            return str(card["heading"])
        if str(card.get("type", "")).startswith("custom:powerengine-section-") and card.get("title"):
            return str(card["title"])
    return fallback


def _health_name(cards: list[dict]) -> str:
    log = any(c.get("type") == "custom:powerengine-log-card" for c in cards)
    name = _title(cards, "Log" if log else "Overview")
    return "Overview" if name == "Health" else name


def _page(title: str, path: str, icon: str, cards: list[dict]) -> dict:
    return {"title": title, "path": path, "icon": icon, "type": "sections", "max_columns": 1,
            "sections": [{"type": "grid", "cards": [{"type": DEMO, "grid_options": FULL}] + cards}]}


def _menu(rows: list[dict], title: str = "") -> dict:
    card = {"type": MENU, "rows": [r for r in rows if r["cards"]], "grid_options": FULL}
    if title:
        card["title"] = title
    return card


def _row(name: str, icon: str, cards: list[dict]) -> dict:
    # a page that would hold one folding section shows its cards instead: the page is already the thing that opens
    if len(cards) == 1 and cards[0].get("type") == "custom:powerengine-section-card":
        cards = cards[0]["cards"]
    return {"name": name, "icon": icon, "cards": cards}


def _picture(flow: dict | None) -> dict:
    """The Now card's settings, taken from the generated Energy flow card: what this house has."""
    flow = flow or {}
    return {"type": NOW, "solar": flow.get("solar", True) is not False, "car": bool(flow.get("ev")),
            "grid_options": FULL}


def build(views: list[dict]) -> list[dict]:
    """The four new pages from the old dashboard's views."""
    by = {v.get("path"): v for v in views}
    groups = _cards(by.get("monitoring", {}))
    everything = [c for g in groups for c in g]
    flow = next((c for c in everything if c.get("type") == "custom:powerengine-flow-card"), None)

    alerts, mode, detail, activity, old = [], [], [], [], []
    for cards in groups:
        head = _title(cards, "")
        for card in cards:
            kind = card.get("type")
            if kind in _MODE:
                mode.append(card)
            elif head == "Activity":
                activity.append(card)
            elif head in ("Now", "Energy flow"):
                old.append(card)
            elif kind == "tile" and card.get("entity") in _DETAIL:
                detail.append(card)
            else:
                alerts.append(card)
    now = [_picture(flow)] + alerts + [_menu([
        _row("Mode and manual control", "mdi:tune", mode),
        _row("Today's decisions", "mdi:history", activity),
        _row("Status", "mdi:information-outline", detail),
        _row("Gauges and energy flow", "mdi:gauge", old),
    ])]

    top, *rest = _cards(by.get("costs", {})) or [[]]
    costs = top + [_menu([_row(_title(cards, "This period"), "mdi:cash", cards) for cards in rest])]

    settings = [c for g in _cards(by.get("config", {})) for c in g]
    names = {"custom:powerengine-update-card": ("Updates", "mdi:update"),
             "custom:powerengine-setup-card": ("Setup checklist", "mdi:clipboard-check-outline"),
             "custom:powerengine-system-card": ("Your system", "mdi:home-battery-outline"),
             "custom:powerengine-config-card": ("Settings", "mdi:cog-outline")}
    rows = [_row(*names.get(c.get("type"), ("More", "mdi:dots-horizontal")), [c]) for c in settings]

    def flat(path: str) -> list[dict]:
        return [c for g in _cards(by.get(path, {})) for c in g]

    plans = [_row("Engine v1", "mdi:chart-line", flat("plan")),
             _row("Engine v2", "mdi:chart-timeline-variant", flat("engine-v2"))]
    health = [_row(_health_name(cards), "mdi:stethoscope", cards) for cards in _cards(by.get("health", {}))]
    tools = [_row("Simulator", "mdi:scale-balance", flat("simulator")), _row("Tests", "mdi:test-tube", flat("tests"))]
    diagnostics = [_menu(plans, "The plan"), _menu(health, "Health"), _menu(tools, "Tools")]
    diagnostics = [m for m in diagnostics if m["rows"]]
    return [
        _page("Now", "now", "mdi:home-lightning-bolt", now),
        _page("Costs", "costs", "mdi:cash-multiple", costs),
        _page("Settings", "settings", "mdi:cog", [_menu(rows)]),
        _page("Diagnostics", "diagnostics", "mdi:stethoscope", diagnostics),
    ]


def render(old: str) -> str:
    """The new dashboard's YAML from the old dashboard's rendered YAML."""
    doc = yaml.safe_load(old)
    return yaml.safe_dump({"title": "Power Engine new", "views": build(doc.get("views") or [])},
                          sort_keys=False, allow_unicode=True, width=1000)
