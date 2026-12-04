# Engine v3: act when it matters, and show outcomes

> **Status: design and first experiment (3 Dec 2026). Nothing here runs live.** Based on engine v2; v2 stays as it is
> while v3 is tried in the simulator.

## 1. The owner's aims

* Decisions ask **whether it matters**. Where two choices come to the same thing, the battery carries on, whatever the
  raw arithmetic's winner; where it does matter, it acts quickly.
* **Simple must not mean dearer.** Every change is measured on stored days against engine v2. Continuous improvement.
* **Profiles** first: a few simple choices. All the detailed settings stay, in an advanced mode.
* Users see **outcomes**: what it is doing, what is coming, money saved and earned. The value of a stored kWh and the
  thresholds are the engine's inner workings and are not shown by default.
* Behaviour may be adjusted from what is learned, but only with a way of noticing that something is wrong.

## 2. Evidence at the start

Live, 20 Nov to 3 Dec: about 30 mode changes a day, about 40% of spells under 10 minutes. Of 269 price-driven spells,
the 61 under 10 minutes held a typical 0.35p at stake and 1.5% of all the money at stake (estimated from the value and
threshold at the start of each spell). True Hold was about 2% of the time, mostly the battery at its floor and the car.

## 3. Control

| Part | What it does | State |
|---|---|---|
| Switch budget | The plan's wish to change mode is followed once staying put has cost a set number of pence, added up while the wish lasts. The cost is the plan's own (value curves, all forecast scenarios). Rules, grid events, the car, the floor and a run that has reached its level act at once | Experiment: `engine_v2.execute.SWITCH_BUDGET_P`, off by default |
| Near-ties in the plan | Among plans within a few pence of the best, prefer the one with the fewest changes (e.g. self-use and Hold alternating through a day at one price) | Not started |
| Surprise monitor | Notice when reality leaves the forecast's range, the value jumps with nothing new, the plan keeps rewriting itself, or inputs are implausible. Watch and report first; later act more cautiously and stop learning from that period | Not started |
| Learned odds | Slots appearing or being withdrawn, the car charging, house and sun as calibrated ranges | Not started |
| Bounded self-tuning | A few settings, each with limits and a most-per-week change; a challenger runs beside the live engine and must do better on days it was not tuned on; every change shown and reversible | Not started |

Hard limits are never learned. Machine learning only where it measurably beats the simple method. No learning of the
decisions themselves by trial and error. A Predbat-style timer and rules design is not a reference.

### Experiment 1: the switch budget as built (3 Dec 2026): not accepted

23 stored days (24 Oct to 6 Nov, 24 Nov to 2 Dec), against engine v2.

| Budget | Adjusted cost, change | Mode changes | Flip-flops |
|---|---|---|---|
| v2 (none) | 0 (£38.39 profit) | 708 | 65 |
| 0.5p | £0.53 worse | 653 | 47 |
| 1p | £0.46 worse | 645 | 42 |
| 2p | £1.30 worse | 636 | 39 |
| 5p | £2.40 worse | 593 | 28 |

Flip-flops fall by a quarter to over half, but changes by only 8 to 16%, and every budget costs money. Not yet known:
why. Suspects: most changes bypass the budget (runs reaching their level, rules, the car); the plan's deliberate early
charge looks like a negative cost of staying, so it is never taken; the total resets whenever the wish flickers.

### What causes the changes (4 Dec 2026)

689 mode changes in the 23 days' replays of v2: a price 250 (52 spells under 10 minutes), a run reaching its level
191 (33), the live price differing from the plan 70 (11), new prices published 43 (21), a slot ending 35 (19, a typical
0.57p at stake), the car 43, smart slots changing 17.

A repeating pattern: when smart slots move or a half-hour turns, the slot list, the live price and the published rates
update one to three minutes apart. The engine decides on each step, with a value of stored energy worked out for the old
prices, and changes mode two to four times in a few minutes. The live history shows the same at half-hours during slots.
Caveat: snapshots hold an entity at most once in five minutes, so the replay may stretch these gaps.

Round 2 (running): a settle time while the inputs disagree (`SETTLE_S`), the existing but unused
`price_churn_hold_s`, the switch budget with its total draining instead of resetting and the plan's paid moves allowed,
and a switch cost of 3p as a first stand-in for preferring the steadiest of near-equal plans.

### Round 2 (4 Dec 2026): nothing accepted yet

Same 23 days. Money is the change in adjusted cost against v2 (negative is better); "early" 24 Oct to 6 Nov (14 days),
"later" 24 Nov to 2 Dec (9 days).

| Variant | Money | Early | Later | Mode changes (v2 708) | Flip-flops (v2 65) |
|---|---|---|---|---|---|
| Price churn hold 150 s | -£0.18 | -0.32 | +0.13 | 679 | 56 |
| Churn hold and settle 150 s | -£0.32 | -0.41 | +0.09 | 673 | 57 |
| Switch cost 3p | -£0.05 | -0.17 | +0.12 | 645 | 59 |
| Settle 150 s | +£0.20 | -0.04 | +0.24 | 686 | 56 |
| Settle 300 s | +£0.23 | -0.07 | +0.30 | 681 | 52 |
| Switch budget 1p, repaired | +£0.41 | +0.02 | +0.39 | 664 | 49 |
| Budget 1p and settle | +£0.81 | +0.17 | +0.64 | 658 | 45 |

No variant gains on both sets of days. The differences are about 1% of the money. The replay holds each input at most
once in five minutes, so it cannot judge fixes for lags of a minute: an exact-timing replay is needed first.

### The slot price: one price from the smart slots (the owner's idea, 4 Dec 2026)

The smart-slot sensor changes first and the price sensors follow. Treating them as two signals that must agree is a
race. Instead:

* PowerEngine works out its own import price, now and ahead, from the slot list (planned and started, not bump), the
  tariff's off-peak hours and its two rates. The engine's live price and its forecast both come from it, so they cannot
  disagree. It lives in the tariff adapter and is published for the screen and the records.
* The supplier's price sensor checks it. A difference lasting more than 2 minutes is reported, kept in the record of
  untrusted periods, and the supplier's price is used until they agree again. Billing figures remain the check on both.
* When the slot list empties unexpectedly with the car plugged in, ask for slots again promptly (see below).

Measured on live history, 6 Oct to 4 Dec (58.9 days), slot price (off-peak 23:00 to 06:00) against `current_rate`:
they differ 0.47% of the time, in 682 episodes; 677 end within 60 s to 2 min, 4 last longer (at most about 4 min);
in 675 the price sensor came round to the slot price. 65 episodes held two or more live mode changes (70 beyond the
first, of 1961).

The slot list emptied with over 10 minutes to run 36 times; 18 were back within 30 minutes, and in 17 of those the
ready-by time had been changed (a request) 1.3 to 3.9 minutes before they returned. The integration keeps its cached
list when a fetch fails, so an empty list is EDF's own answer: it does not come back by waiting or polling, it comes back
after a new request. Some gaps go with the car being unplugged. (An earlier version of this note said 13 of 15 quick
returns followed the car connecting; that was a counting error: 2 of 15 did, 13 of all 36.)

Next: build it in the simulator and compare money and changes. The replay's inputs are saved at most once in five
minutes, so the test needs the exact timings from the recorder history.

### Rounds 3 and 4: exact timings (4 Dec 2026)

The same 23 days with the price and slot sensors at the recorder's own moments. Engine v2 there: £38.68 profit, 672
mode changes, 48 flip-flops (65 with the five-minute records, which overstated the problem). Money is the change against
v2, negative better; "less best two" is the money without the two best days.

| Variant | Money | Early | Later | Less best two | Mode changes | Flip-flops |
|---|---|---|---|---|---|---|
| Slot price | -£0.33 | -0.33 | 0.00 | -0.10 | 652 | 54 |
| Slot price, switch cost 3p | -£0.62 | -0.49 | -0.13 | -0.16 | 594 | 55 |
| Switch cost 3p | -£0.07 | +0.04 | -0.10 | +0.23 | 628 | 49 |
| Switch cost 4p | +£0.45 | +0.21 | +0.24 | +0.93 | 557 | 31 |
| Slot price, switch cost 4p | +£0.55 | +0.32 | +0.23 | +0.91 | 546 | 41 |
| Slot price, churn hold | +£0.19 | +0.07 | +0.12 | +0.50 | 648 | 49 |

The money gain comes with the slot price but is thin and rests largely on a few days. A 4p switch cost is clearly calmer
for about 2p a day: a candidate for a calm profile, not a free improvement. To do: why the slot price raises flip-flops;
asking again when slots vanish; judge on days not yet seen.

### Round 5: keeping the mode where it makes no real difference (4 Dec 2026)

Exact timings, 23 days. `TIE_P` is the plan carrying on where doing so costs within that many pence over everything to
come. Money against v2, negative better.

| Variant | Money | Early | Later | Less best two | Mode changes | Flip-flops |
|---|---|---|---|---|---|---|
| Tie 0.5p | -£0.24 | +0.02 | -0.26 | +0.07 | 636 | 45 |
| Tie 1p | -£0.65 | -0.40 | -0.25 | -0.16 | 631 | 47 |
| Tie 2p | -£0.42 | -0.39 | -0.03 | +0.01 | 585 | 40 |
| Slot price | -£0.33 | -0.33 | 0.00 | -0.10 | 652 | 54 |
| Slot price, tie 0.5p | -£0.25 | -0.09 | -0.16 | +0.09 | 611 | 50 |
| **Slot price, tie 1p** | **-£1.08** | -0.89 | -0.19 | -0.56 | 595 | 46 |

Today (v2): 672 changes, 48 flip-flops. Slot price with a 1p tie is the best so far, but 0.5p does much worse than 1p,
a sign of how much chance is in 23 days; and it runs the battery a little lower (at or below 13% for 9.7 h against 8.7).

Half-hour slot ends: of 252 daytime ones, 60% were cheap again within 7 minutes (about 76% with the car there, 2%
unplugged). Round 6 tries a grace for them.

### Round 6: a grace for slots that end at a half-hour (4 Dec 2026)

| Variant (all with the slot price) | Money | Early | Later | Less best two | Mode changes | Flip-flops |
|---|---|---|---|---|---|---|
| Slot price | -£0.33 | -0.33 | 0.00 | -0.10 | 652 | 54 |
| tie 1p | -£1.08 | -0.89 | -0.19 | -0.56 | 595 | 46 |
| grace 6 min | +£0.93 | +0.66 | +0.27 | +1.10 | 629 | 45 |
| grace, tie 1p | +£0.22 | +0.31 | -0.10 | +0.60 | 572 | 35 |
| grace, tie 2p | +£0.65 | +0.26 | +0.39 | +1.05 | 526 | 35 |

The grace removes nearly all the back-and-forth at half-hour slot ends (21 in v2, 1 to 4 with the grace) but costs about
£1.26 over the 23 days. Likely cause, not proven: as built it re-prices only the half-hour just begun, so the plan sees
"cheap for half an hour, then dear", which is not the same as carrying on. A better form holds the mode and the old plan.

Candidates for nightly scoring: slot price with tie 1p (money), slot price with grace and tie 1p (calm, about level),
tie 1p alone (no new price logic).

### Nightly scoring on the host (0.9.247)

With the feature `optimisation_tests` on, the 03:20 comparison goes on to replay yesterday with: engine v2 as it runs;
"carry on" (tie 1p); slot price and tie 1p; slot price, grace and tie 1p. The forecast record now saves prices and slots
as they change and notes whether smart control saw the car; only such days count. Results: `sensor.pe_diag_opt_tests`
and the card at the top of the Simulator page. These are the untouched days the candidates are to be judged on.

## 4. How a change is judged

On the same stored days, against engine v2 with the same settings:

1. **Money:** the simulator's adjusted cost. A change that costs money is not accepted for the sake of calm.
2. **Calm:** mode changes and flip-flops.
3. **Safety margins:** time at the floor, grid events met.
4. **Not fitted to the days:** a setting chosen on some days must hold on others.

## 5. Data

Cost records since 11 Sep; engine history since 6 Oct; forecast snapshots for 24 Oct to 7 Nov (recovered from the
7 Nov backup) and from 19 Nov. The app keeps snapshots 14 days: it should keep them as long as the other records (about
1 MB a day). 8 to 18 Nov are lost.

### Days not to be trusted

| Days | Why |
|---|---|
| 19 to 23 Nov 2026 | After the inverter upgrade, before the controls were corrected (0.9.232 to 0.9.234): writes unconfirmed, control stopped for part of 19 and 20 Nov, charging slowed by a wrongly learned cold limit |

They are left out of scoring and of anything learned (limits, rates, odds), not only of the headline figures. A record of
untrusted periods belongs in the app, so that learning honours it and the owner can add to it.

## 6. Screens

* **Front page:** energy flow (solar, grid, home, car, battery), one sentence, how much it matters, the next 24 hours as
  a few blocks (faded where uncertain), money.
* **Profiles:** Earn most, Balanced, Home first. A profile sets the switch budget, overnight selling and what is kept
  for the house.
* **Advanced mode:** today's pages and settings.

Mock-up with made-up figures: the owner's private mock-ups repository, `powerengine-front/`.

## 7. Open questions

* Do profiles replace settings, or set defaults that an advanced user's own values override?
* Is v3 a third engine choice beside v2 (safest), switched on only after a shadow period?
