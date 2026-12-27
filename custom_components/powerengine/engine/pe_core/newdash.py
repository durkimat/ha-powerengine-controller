"""The new dashboard (docs/plans/new-dashboard.md), made from the one in use.

It is built from the rendered old dashboard rather than kept as a second YAML file, so the two can't drift apart while
both exist: each card is moved to its new page unchanged, and the redrawn ones (the picture, today's chart and Costs)
are added. A row that slides on a page of its own is only for a page with several things on it: a single card is shown
where it is, folded if it is long.
"""

from __future__ import annotations

import yaml

MENU = "custom:powerengine-menu-card"
PAGE = "custom:powerengine-page-card"
NOW = "custom:powerengine-now-card"
TODAY = "custom:powerengine-today-card"
MONEY = "custom:powerengine-money-card"
CONFIG = "custom:powerengine-config-card"
FOLD = "custom:powerengine-section-card"
DEMO = "custom:powerengine-demo-card"
FULL = {"columns": "full"}
_MODE = ("custom:powerengine-toggle-card", "custom:powerengine-override-card")
# Status tiles that belong with the inverter rather than on the front page
_INVERTER = ("sensor.pe_state_control_method", "sensor.pe_diag_writes_today")
# The config card's groups, each a settings page (the card's `show` option)
SETTINGS_PAGES = (("equipment", "Your equipment", "mdi:home-battery-outline"),
                  ("tariff", "Tariff and events", "mdi:cash-clock"),
                  ("engine", "Engine", "mdi:engine-outline"),
                  ("tools", "Tools and messages", "mdi:bell-cog-outline"))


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


# Diagnostics rows by the start of their name (anything else gets the first)
_HEALTH_ICONS = (("", "mdi:stethoscope"), ("Inverter", "mdi:pencil-outline"), ("Battery", "mdi:battery-heart-variant"),
                 ("Learned", "mdi:school-outline"), ("Plan vs", "mdi:compare-horizontal"))


def _health_icon(name: str) -> str:
    return [icon for start, icon in _HEALTH_ICONS if name.startswith(start)][-1]


def _health_name(cards: list[dict]) -> str:
    log = any(c.get("type") == "custom:powerengine-log-card" for c in cards)
    name = _title(cards, "Log" if log else "Overview")
    return "Overview" if name == "Health" else name


def _page(title: str, path: str, icon: str, cards: list[dict]) -> dict:
    return {"title": title, "path": path, "icon": icon, "type": "sections", "max_columns": 1,
            "sections": [{"type": "grid", "cards": [{"type": DEMO, "grid_options": FULL}] + cards}]}


def _wide(title: str, path: str, icon: str, left: list[dict], right: list[dict] | None = None) -> dict:
    """A page that uses a wide screen: a panel holding the page card (cards side by side where there is room)."""
    card = {"type": PAGE, "top": [{"type": DEMO, "grid_options": FULL}], "left": left}
    if right:
        card["right"] = right
    return {"title": title, "path": path, "icon": icon, "type": "panel", "cards": [card]}


def _menu(rows: list[dict], title: str = "") -> dict:
    card = {"type": MENU, "rows": [r for r in rows if r["cards"]], "grid_options": FULL}
    if title:
        card["title"] = title
    return card


def _inner(cards: list[dict]) -> list[dict]:
    """A page that would hold one folding section shows its cards instead: the page is already the thing that opens."""
    if len(cards) == 1 and cards[0].get("type") == FOLD:
        return cards[0]["cards"]
    return cards


def _row(name: str, icon: str, cards: list[dict]) -> dict:
    return {"name": name, "icon": icon, "cards": _inner(cards)}


def _fold(title: str, cards: list[dict]) -> list[dict]:
    """Shown where it is, closed until tapped; nothing if there is nothing to show."""
    cards = _inner(cards)
    return [{"type": FOLD, "title": title, "cards": cards, "boxed": True, "grid_options": FULL}] if cards else []


def _picture(flow: dict | None) -> dict:
    """The Now card's settings, taken from the generated Energy flow card: what this house has."""
    flow = flow or {}
    return {"type": NOW, "solar": flow.get("solar", True) is not False, "car": bool(flow.get("ev")),
            "grid_options": FULL}


def build(views: list[dict]) -> list[dict]:
    """The four new pages from the old dashboard's views."""
    by = {v.get("path"): v for v in views}

    def flat(path: str) -> list[dict]:
        return [c for g in _cards(by.get(path, {})) for c in g]

    groups = _cards(by.get("monitoring", {}))
    flow = next((c for g in groups for c in g if c.get("type") == "custom:powerengine-flow-card"), None)

    alerts, mode, inverter, activity, old = [], [], [], [], []
    for cards in groups:
        head = _title(cards, "")
        for card in cards:
            if card.get("type") in _MODE:
                # the pause row has no box of its own; here it sits among boxed cards
                mode.append({**card, "boxed": True} if card["type"] == _MODE[0] else card)
            elif head == "Activity":
                activity.append(card)
            elif head in ("Now", "Energy flow"):
                old.append(card)
            elif card.get("type") == "tile" and card.get("entity") in _INVERTER:
                inverter.append(card)
            else:
                alerts.append(card)
    now = (mode + alerts + [{"type": TODAY, "grid_options": FULL}]
           + _fold("Today's decisions", [c for c in activity if c.get("type") != "heading"])
           + [_menu([_row("Gauges and energy flow", "mdi:gauge", old)])])

    # the redrawn Costs card first; the figures it was drawn from, in full, behind one row
    top, *rest = _cards(by.get("costs", {})) or [[]]
    compare, events, reference, figures = [], [], [], list(top)
    for cards in rest:
        name = _title(cards, "")
        if name.startswith("Engines compared"):
            compare += cards
        elif name.startswith("Special events"):
            events += cards
        elif name.startswith("Reference"):
            reference += cards
        else:
            figures += cards
    costs = [{"type": MONEY, "grid_options": FULL}, _menu([
        _row("Detailed figures", "mdi:table", figures),
        _row("Special events", "mdi:calendar-star", events),
        _row("How the numbers are worked out", "mdi:help-circle-outline", reference),
    ])]

    settings: list[dict] = []
    for card in flat("config"):
        kind = card.get("type")
        if kind == CONFIG:
            settings.append(_menu([_row(name, icon, [{**card, "show": key}]) for key, name, icon in SETTINGS_PAGES]))
        elif kind == "custom:powerengine-system-card":
            settings += _fold("Your system", [card])
        else:
            settings.append(card)       # updates and the setup checklist: short, and only there when they have news

    plans = [_row("Engine v1", "mdi:chart-line", flat("plan")),
             _row("Engine v2", "mdi:chart-timeline-variant", flat("engine-v2"))]
    pages, folded = [], []
    for cards in _cards(by.get("health", {})):
        name = _health_name(cards)
        if len(cards) == 1:
            folded += _fold(name, cards)
        else:
            pages.append(_row(name, _health_icon(name), cards + (inverter if name.startswith("Inverter") else [])))
    tools = [_row("Simulator", "mdi:scale-balance", flat("simulator")),
             _row("Heat pump", "mdi:heat-pump-outline", flat("heatpump")),
             _row("Tests", "mdi:test-tube", flat("tests"))]
    menus = [_menu(plans, "The plan"), _menu(pages, "Health"), _menu(tools, "Tools")]
    diagnostics = [m for m in menus if m["rows"]] + _fold("Engines compared, same day", compare) + folded
    return [
        _wide("Now", "now", "mdi:home-lightning-bolt", [_picture(flow)], now),
        _wide("Costs", "costs", "mdi:cash-multiple", costs),
        _page("Settings", "settings", "mdi:cog", settings),
        _page("Diagnostics", "diagnostics", "mdi:stethoscope", diagnostics),
    ]


def render(old: str) -> str:
    """The new dashboard's YAML from the old dashboard's rendered YAML."""
    doc = yaml.safe_load(old)
    return yaml.safe_dump({"title": "Power Engine new", "views": build(doc.get("views") or [])},
                          sort_keys=False, allow_unicode=True, width=1000)
