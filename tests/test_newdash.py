"""The new dashboard (pe_core/newdash.py), built from the one in use."""

import yaml

from pe_core import dashboard, newdash


def _old() -> str:
    from pathlib import Path
    text = (Path(__file__).resolve().parents[1] / "engine" / "dashboard" / "dashboard.yaml").read_text()
    return dashboard.render(text)


def _walk(node):
    """Every card under `node`, looking inside menus and folding sections."""
    if isinstance(node, list):
        for item in node:
            yield from _walk(item)
    elif isinstance(node, dict):
        if "type" in node and node["type"] not in ("grid", "sections"):
            yield node
        for key in ("sections", "cards", "top", "left", "right", "rows", "card"):
            yield from _walk(node.get(key) or [])


def _new():
    return yaml.safe_load(newdash.render(_old()))


def test_four_pages_each_starting_with_the_demo_card():
    doc = _new()
    assert doc["title"] == "Power Engine new"
    assert [v["path"] for v in doc["views"]] == ["now", "costs", "settings", "diagnostics"]
    for view in doc["views"]:
        first = view["cards"][0]["top"][0] if view["type"] == "panel" else view["sections"][0]["cards"][0]
        assert first["type"] == "custom:powerengine-demo-card"


def test_now_and_costs_are_panels_that_can_use_a_wide_screen():
    views = _new()["views"]
    assert [v["type"] for v in views] == ["panel", "panel", "sections", "sections"]
    now, costs = views[0]["cards"][0], views[1]["cards"][0]
    assert now["type"] == costs["type"] == "custom:powerengine-page-card"
    assert [c["type"] for c in now["left"]] == ["custom:powerengine-now-card"] and now["right"]
    assert "right" not in costs


def test_every_card_of_the_old_dashboard_is_still_there():
    """Nothing is lost: each card is moved, except headings, folding wrappers that a page replaces, and repeats."""
    ignore = ("heading", "custom:powerengine-demo-card", "custom:powerengine-section-card")

    def things(doc):
        # a settings page is the config card with `show`: the same card
        return {yaml.safe_dump({k: v for k, v in c.items() if k not in ("show", "boxed")}, sort_keys=True)
                for c in _walk(doc["views"]) if c.get("type") not in ignore}

    missing = things(yaml.safe_load(_old())) - things(_new())
    assert not missing, sorted(missing)[:3]


def test_now_page_takes_what_the_house_has_from_the_flow_card():
    now = next(c for c in _walk(_new()["views"][0]) if c["type"] == "custom:powerengine-now-card")
    assert now["solar"] is True and now["car"] is True
    assert newdash._picture({"type": "custom:powerengine-flow-card", "solar": False}) == {
        "type": "custom:powerengine-now-card", "solar": False, "car": False, "grid_options": {"columns": "full"}}


def test_menu_rows_are_named_and_never_empty():
    for view in _new()["views"]:
        for card in _walk(view):
            if card["type"] != "custom:powerengine-menu-card":
                continue
            names = [r["name"] for r in card["rows"]]
            assert names == list(dict.fromkeys(names)), names
            assert all(r["cards"] for r in card["rows"])


def test_the_redrawn_cards_are_on_their_pages():
    now, costs, settings, _ = _new()["views"]
    types = [c["type"] for c in _walk(now)]
    assert "custom:powerengine-today-card" in types
    assert costs["cards"][0]["left"][0]["type"] == "custom:powerengine-money-card"
    shown = [c["show"] for c in _walk(settings) if c["type"] == "custom:powerengine-config-card"]
    assert shown == ["equipment", "tariff", "engine", "tools"]


def test_no_page_slides_on_for_a_single_short_card():
    """A row is for a page with several things on it; settings pages are one long form each."""
    for view in _new()["views"]:
        for card in _walk(view):
            if card["type"] != "custom:powerengine-menu-card":
                continue
            for row in card["rows"]:
                only = row["cards"][0] if len(row["cards"]) == 1 else None
                assert only is None or only["type"] == "custom:powerengine-config-card", row["name"]


def test_written_beside_the_old_one_only_while_wanted(tmp_path):
    target = tmp_path / "dashboard.yaml"
    target.write_text(_old())
    new = tmp_path / dashboard.NEW_FILE
    assert dashboard.sync_new_dashboard(target, True) and new.is_file()
    assert not dashboard.sync_new_dashboard(target, True)          # nothing changed
    assert dashboard.sync_new_dashboard(target, False) and not new.exists()
    assert not dashboard.sync_new_dashboard(target, False)
