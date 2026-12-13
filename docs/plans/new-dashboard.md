# A new dashboard, built beside the old one

> **Status (13 Dec 2026):** stages 1 to 7 built, waiting for review before the swap (stage 8). Switch it on with
> Settings, Dashboard preview, New dashboard. The new entry is made from the old dashboard's rendered YAML
> (`pe_core/newdash.py`), so a card added to the old one appears in the new one too; its own cards are in `card/new/`.

## Approach

- A **second entry in the side panel** ("PowerEngine new"). The present dashboard stays exactly as it is until the new
  one has been reviewed and swapped in.
- The new entry is behind a setting, **off by default**, so nobody else gets a half-built dashboard.
- **Everything is placed first, then redrawn.** Stage 1 puts every existing card into the new four-page layout
  unchanged, so nothing can be lost on the way. Later stages replace them one at a time.
- Four pages: **Now, Costs, Settings, Diagnostics**. Detail opens as a sub-page sliding in from the right, with a back
  arrow; the phone's back gesture does the same. A sub-page is only for several things: a single card is shown in
  place, folded if it is long. Sub-pages let the theme show through.
- Phone first. Computer and tablet must work, but the family dashboard is a separate, later piece of work.

## Where everything goes

"Keep" = same card, new look only. "Redraw" = replaced by a new view of the same information. Tick each line at review.

| Today | What it is | New home | Action | ✓ |
|---|---|---|---|---|
| Monitoring | Pause / mode switch | Now, behind the mode pill | Redraw | |
| Monitoring | Status, control method, writes today, saved today tiles | Now (status, saved); Diagnostics (method, writes) | Redraw | |
| Monitoring | Car, smart charge, grid event, free power tiles | Now, shown only while they apply | Redraw | |
| Monitoring | Health and "needs a look" tiles and text | Now as a warning, only when action is needed; Diagnostics | Redraw | |
| Monitoring | New version tile | Now as a notice; Settings | Redraw | |
| Monitoring | Manual override | Now, sub-page | Keep | |
| Monitoring | Prices (import, export, next change) | Now, under the headline and on the Today chart | Redraw | |
| Monitoring | Gauges (battery, grid, solar, house, car) and their text | Now, the picture and its sub-pages | Redraw | |
| Monitoring | Energy flow card | Now, the picture | Redraw | |
| Monitoring | Activity list | Now, "why?" sub-page | Redraw | |
| Engine v1 | Badge, plan chart, actions | Now (Today chart); Diagnostics (detail) | Redraw / keep | |
| Engine v1 | History by date, plan's actions for the day | Diagnostics, Plan | Keep | |
| Engine v2 | Badge, engine card, history, plan, health cards | Diagnostics, Plan (headline and plan also feed Now) | Keep | |
| Costs | Period totals, savings waterfall, day by day | Costs | Redraw | |
| Costs | Special events | Costs, sub-page | Redraw | |
| Costs | Engines compared | Diagnostics, Plan | Keep | |
| Costs | Reference text (what the figures mean) | Costs, behind "how?" | Keep | |
| Costs | Right-align toggle | Dropped if the new charts don't need it | Decide at stage 5 | |
| Health | Heartbeat, config OK, version, health and diagnostics cards | Diagnostics, Health | Keep | |
| Health | Inverter writes (today and wear) | Diagnostics, Inverter | Keep | |
| Health | Battery and losses, learned from use, low-write study | Diagnostics, Learning | Keep | |
| Health | Plan vs what happened, smart-charge slots, asking for slots | Diagnostics, Plan | Keep | |
| Health | Inverter control preview, inverter clock, inputs | Diagnostics, Inverter | Keep | |
| Health | Log | Diagnostics, Log | Keep | |
| Simulator | Tally, tariff rankings, heat pump, equipment, simulator card | Diagnostics, Simulator | Keep | |
| Config | Update, setup, your system, settings cards | Settings | Keep, grouped into sub-pages | |
| Tests | Pause toggle, test card | Diagnostics, Tests | Keep | |
| Every page | Demo banner and Exit | Every new page | Keep | |

The Engine v1 page is already left out while engine v2 is in use; the new Diagnostics does the same.

## Look and theme

- Surfaces, text, dividers and accents come from **Home Assistant's theme variables**, so light, dark and custom themes
  work. No fixed background or text colours.
- One colour per thing everywhere (solar, home, grid bought, grid sold, battery, car), defined once, with a light and a
  dark value.
- The picture keeps its own sky, which follows the real sun rather than the theme.
- The cards take their corners, borders and translucency from the theme; the new dashboard sets none of its own. The old
  one does not change.
- One chart answers one question. No explanatory paragraphs: explanations sit behind "how?".

## The picture

- three.js ships inside PowerEngine (no internet download), loaded only when Now is opened.
- It stops drawing when off screen or the app is in the background.
- A flat fallback appears if the device can't draw 3D.
- Settings: picture on/off, visitors on/off.
- It draws the house that is configured: no car charger means no car or charger; panel direction comes from the solar
  forecast. Device and supplier names come from the names map.
- Sources are new files under `card/`, not more lines in the one large card file. The mock-up's sources are only in the
  workspace scratch folder until then.

## Data Now needs

- Live: solar, house, grid, battery power and level, car, both prices, mode, the decision in plain words, warnings.
- Today: a quarter-hour series, past measured and future planned: battery level, solar, house, grid, car, battery
  power, price, action. One published attribute, well under 16 KB.
- Missing or stale readings show as unknown, never as zero.
- Passive, Paused, stopped and demo each need their own wording and appearance.
- The "where the energy went" split between sources and uses is an estimate from meter totals and says so.

## Stages (each a release the owner approves)

1. **Shell.** Second side-panel entry behind its setting; four pages; every existing card placed, unchanged.
2. **Style.** Theme variables and the `skin` option on the kept cards; slide-in sub-pages.
3. **Now: the picture** on live data.
4. **Now: Today** (Timeline and Clock, chosen by the viewer).
5. **Costs.**
6. **Settings.**
7. **Diagnostics.**
8. **Review and swap.** Once the checks below pass, the new dashboard takes the "Power Engine" name; the old one stays
   one more release as "classic", then goes.

The owner can look at any stage, but the full review is at the end.

## Review checks

- Every line in the table ticked.
- Light, dark and one custom Home Assistant theme.
- Phone app, computer browser, the family tablet.
- Figures match the old dashboard for the same moment and day.
- A missing sensor, no car, Passive, Paused, a fault and demo mode.
- The picture: load time, smoothness, battery and warmth on the phone.
