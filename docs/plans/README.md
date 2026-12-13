# Plans

Design documents, converted from the owner's claude.ai docs on 2 Oct 2026. Each starts with a **Status** box saying
what has been built since. Read the relevant plan before working on its area. CLAUDE.md stays the source of truth for
rules and for what the code does now, and GitHub issues are the backlog.

| Plan | Covers | Read when |
|---|---|---|
| [making-it-generic.md](making-it-generic.md) | Adapters, plant definitions, firmware variants, RAM vs EEPROM (UK survey), contribution workflow, setup wizard, safety, roadmap phases 0–3 | Adding an inverter, tariff or charger, Phase 1 work, the low-write mode (#189), the setup wizard, the licence |
| [low-write-mode.md](low-write-mode.md) | Protecting EEPROM-only inverters: what a write is, evidence from the demo days (`tools/low_write_study.py`), options (overnight cycle, write credit, derived arbitrage band), stages L0 to L4 | The low-write mode (#189), write budgets, arbitrage on timed windows |
| [multiple-devices.md](multiple-devices.md) | More than one inverter, battery, car, charger, tariff or grid-event provider: devices as capability sets, a plan per battery, per-device control, stages M0 to M3 | Anything that adds a second device of a kind |
| [equipment-manager.md](equipment-manager.md) | Replacing the setup wizard with a "Your system" list and one add/edit/replace/remove panel, with removal warnings; stages E1 to E3 | The config page's equipment UI, the wizard, adding or removing a device |
| [mode-override.md](mode-override.md) | A manual override of the inverter's mode for a slot-aligned period, and the Power Engine / Inverter split of the top panel; stages O1 to O3 | The Monitoring page's top panel, manual control, `decide` priorities |
| [engine-v2.md](engine-v2.md) | A second, selectable planning engine: event-driven, value of stored energy (water value), modes with exit conditions; layers, settings kept apart from v1, expected behaviours, closed-loop testing, stages V0 to V5 | Anything about engine v2 or choosing between engines |
| [engine-v3.md](engine-v3.md) | Engine v3: change mode only when it matters, outcome-led screens and profiles, learning with safeguards; the experiments and the nightly optimisation tests | Anything about engine v3 |
| [engine-pages-and-comparison.md](engine-pages-and-comparison.md) | Engine v1 / Engine v2 pages with badges and histories, forecast snapshots, and the nightly same-day replay that compares the engines on the Costs page | The engine pages, the comparison, forecast snapshots |
| [engine-v2-mvp-and-simulator.md](engine-v2-mvp-and-simulator.md) | A simpler engine v2 executor (the plan as the policy) and a local simulator that replays stored days with other code or settings; step 2 (the simulator, `tools/sim`) is built | Engine v2 simplification, the simulator, ablation and gates |
| [engine-v2-architecture.md](engine-v2-architecture.md) | How engine v2 is built: the model vs the live read and its adjustments, diagrams, and where every one of the 50 settings applies | Understanding or changing how engine v2 decides; reading the ablations |
| [engine-v2-ablation-1.md](engine-v2-ablation-1.md) | Ablation 1: what each executor rule and setting was worth on 7 to 9 Oct, and what step 4 should try first | Simplifying the engine v2 executor |
| [engine-v2-ablation-2.md](engine-v2-ablation-2.md) | Ablation 2: pairs, the bare-minimum engine (it chatters), what stops the chatter, and the synthetic day | The step 4 policy executor |
| [engine-v2-ablation-3.md](engine-v2-ablation-3.md) | Ablation 3: the smallest set of rules that keeps the minimum engine calm, and what a mode change is worth | Choosing what the step 4 policy executor keeps |
| [engine-v2-ablation-4.md](engine-v2-ablation-4.md) | Ablation 4: does a wider price band stop the chatter? (no; and where the chatter actually is) | Deciding how to calm the live read |
| [engine-v2-ablation-5.md](engine-v2-ablation-5.md) | Ablation 5: re-plan when a target is reached, and an executor that follows the plan's timeline (nearly as calm as today's, no price comparison) | Designing the step 4 executor |
| [engine-v2-level-penalty.md](engine-v2-level-penalty.md) | A smooth exponential cost on the battery level (top and bottom curves) in the plan, how it is applied, and first results | Keeping the battery out of the top (or bottom) of its range |
| [engine-v2-recap-1.md](engine-v2-recap-1.md) | Recap of the new approach (follow the plan, level curves, slot curve), the combined result against the current engine, and what is open | Deciding what to do next with engine v2 |
| [engine-v2-holds-1.md](engine-v2-holds-1.md) | Every hold of the new approach on the seven test days: conditions at the time and why the engine held | Judging whether Hold is a missed opportunity |
| [engine-v2-2-beta.md](engine-v2-2-beta.md) | The "2.2 beta" profile: corridor, Hold only for the car and reserve, free-power arbitrage, two levies; measurements and ablation | Changing or judging the 2.2 beta profile |
| [demo-and-easier-install.md](demo-and-easier-install.md) | Demo mode design, install simplification, steps A1–D1, decisions, risks | Demo or install work (#192), the native integration (#177) |
| [new-dashboard.md](new-dashboard.md) | The redesigned dashboard built beside the old one: where every current card goes, theme rules, the 3D picture, stages and review checks | Any work on the new dashboard |

Keep these up to date: when a step lands, update the plan's Status box in the same PR.

How the plan and the live decision work today (as built, not as planned) is in [../logic/README.md](../logic/README.md).
