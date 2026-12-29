# UI guidelines

For every screen change: the cards, the dashboard and any dialog. Check a change against this list before showing it.

## Nothing jumps

1. Keep the space while data loads. Show the old content faded, or a placeholder of the same height. Never empty an area and refill it.
2. Controls stay where they are. A button that does not apply is greyed out (`disabled`), not removed.
3. Give text that changes (dates, amounts, states) a fixed or minimum width, and use `font-variant-numeric: tabular-nums` for changing numbers.
4. A redraw caused by a new sensor value keeps the scroll position, the open sections, the selection, the focus and anything half typed.
5. Never put `<ha-card>` in through `innerHTML` on a redraw: it is empty for a frame, and the page collapses and scrolls.

## Theme

6. Use Home Assistant's variables (`--primary-text-color`, `--secondary-text-color`, `--card-background-color`, `--divider-color`,
   `--primary-color`, `--error-color`) for text, surfaces and lines. No fixed black, white or grey.
7. Check light and dark. A fixed colour (chart series, status) must be readable on both.
8. Text contrast at least 4.5:1 (3:1 for large text and for lines and icons that carry meaning).
9. Never rely on colour alone: add a label, a shape, a dash or a value.

## Touch and access

10. Touch targets 44 px high where there is room, never under 32 px, with at least 8 px between small ones.
11. Use real `<button>`, `<input>`, `<select>` and `<label>` elements. A clickable `<div>` or `<svg>` needs a role, a label and keyboard support.
12. Icon-only buttons have an `aria-label`.
13. Keep the focus ring: never `outline: none` without a `:focus-visible` replacement.
14. Anything done by hover or drag can also be done by a tap.
15. Motion respects `prefers-reduced-motion`. No `transition: all`.
16. Text is at least 11 px on a phone; 12 px or more for anything the reader needs.

## Layout

17. Works at phone (360–430 px), tablet and desktop widths, with no sideways scrolling of the page and nothing clipped.
18. Long names wrap or truncate with `…`; flex children need `min-width: 0` for that.
19. Lead with a tile, chart or control. Explanations are short, muted and folded away when long.
20. Reuse the components the page already has before making a new one.

## Feedback and words

21. Every action shows it was heard: pressed or busy state, then the result. An error says what to do next.
22. Empty, loading, unavailable and error states each have their own words. Loading ends with `…`.
23. Anything destructive asks first or can be undone.
24. Buttons say what they do ("Save tariff", not "OK").
25. Never hard-code a supplier or device name (see `CLAUDE.md`).

## Checking a change

- Screenshot at phone and desktop width, in light and dark.
- Change the day, tab or filter and watch for anything moving.
- Tab through the controls with a keyboard.

Rules 11–15, 18, 21–23 draw on Vercel's [Web Interface Guidelines](https://github.com/vercel-labs/web-interface-guidelines)
(MIT licence); the rest come from faults found on this dashboard.
