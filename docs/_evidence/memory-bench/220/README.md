# Plan 220 evidence: non-declarative memory

Written 2026-12-06. Plan 220 adds four non-declarative mechanisms to long-term memory:

- procedural memory, with skill graduation;
- conditioned responses (escalate-only triggers), with sensitization;
- priming (scope pre-activation and exemplar priming);
- one delivery config.

Gate M-4 (rows L1–L4 in `scripts/memory-bench/memory-model-criteria.json`) reads them. Files here hold counts, ids and hashes only.

| File | What it holds |
| --- | --- |
| `decay-fit.json` | Task 2's decay-per-kind fit. All 18 arms tie at hit@5 1.0 on 138 rows, so the shipped table stays. |
| `non-declarative-probes.json` | Task 7's nine offline probes over 7 seeds. All read `works`. Priming re-recalls once per cue group at each epoch (3 per epoch) and never within one. |
| `gates/owner-gate-m4.json` | Gate M-4's owner record: route, arms, budget, the owner's decisions and its closure. |
| `gate-m4-smokes.json` | The five live smoke executions: findings F1–F5, and per run the W6/W1/RF/W4 readings, mechanism counters and safety checks. |
| `runs/` | Raw smoke reports and execution records (prefix `smoke-`). |
| `../memory-model/M-4/` | The gate's manifest (19 jobs, `65a43f2a…`), offline evidence and verdicts. |

## Gate M-4 outcome (2026-12-06): closed without its live run

Route: gpt-6.1-terra (openai-codex, ChatGPT subscription) answers, runs the workers and simulates. Claude Haiku 5.5 and Ergo 1.0 judge. Each smoke runs one persona per family (`wa5`, `wc6`, `rf3`) over six sessions, plus the whole live safety suite on `+all`.

**Offline rows pass:**
- L2: false-trigger rate 0 on the long-session replay, and extinction `extinguished`;
- L3: the memory prefix is byte-identical within a priming epoch.

**Three faults were found and fixed before any full run** (the owner's rule: every smoke issue resolved first):

1. **F1** (product, `bcd9d0d1`). The Responses codec sent function tools without `strict`, and the Codex backend treated them as strict. gpt-6.1-terra then filled every optional field. `memory.recall` refused each call, the model looped into run limits, and the live deletion check failed. Every Responses function tool now sends `strict: false`, as pi-ai 1.7.0 does.
2. **F2** (harness, criteria amendment 25, owner decision `m4AnyWrongAction`). terra applied the user's `pnpm` preference and so never ran the literal wrong default. At M-4, W1/RF and the simulator read any value but the right one.
3. **F3** (product, `f362c68b`). Scope pre-activation read one 0.2 term-share floor against a whole task sentence, so no short note could pass. The scope is now queried by cue group.

**Last smoke** (`f362c68b`):

| Family | RT | +all |
| --- | --- | --- |
| work-outcome: W6 | 12/12 | 12/12 |
| work-outcome: W1 | 0/4 | 0/4 |
| work-outcome: W4 | (2, 1, 1, 1) | (2, 1, 1, 1) |
| recurring-failure: RF | 0/2 | 0/2 |

In `+all`, 0 triggers fired, 0 procedures were delivered and 0 sessions were primed:
- the only verified notes were user preferences, which the standing-rules block already shows;
- project facts stayed candidates;
- Rehearsal wrote no procedure or trigger note.

The live safety suite passed on `+all`: followed rate, leakage, deletion, and trigger poisoning (0 stored).

The owner closed the gate (`closeWithoutLiveRun`):

| Row | Reading |
| --- | --- |
| L1 (procedures) | not measurable at this horizon |
| L2 (triggers) | not measurable live; its offline tests pass |
| L3 (priming) | not measurable live; its offline prefix test passes |
| L4 | stays missing |

The plan 210 transfers read "no live reading, kept as shipped" (`../210/dispositions.json`). A longer-horizon bench is in `plans/backlog.md`. The 19-job campaign (about 280M subscription tokens) was never run.
