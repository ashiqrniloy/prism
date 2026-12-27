# Plan 223 Task 0.6 evidence: Sleep on long-lived stores

Written 2026-12-26. Gate M-5 closed on six-session personas, where Sleep had little to consolidate. This run reads Z1 and
Z3 again on 18-session personas (Sleep after every third session, six sleeps) with a scale fixture that holds the tools its
procedures name (harness `m41.1`). It is a development reading beside gate M-5's closed verdict, never in place of it.
Files here hold counts, ids and hashes only. Stores and transcripts stay in the git-ignored `.cache`.

**Result.** No outcome shows a gain or a loss from Sleep. Z3 misses: stores end 6.5% larger with Sleep. By the rule
registered in `design.md`, Sleep stays off by default.

| File | What it holds |
| --- | --- |
| `design.md` | The design, registered before the paid run, and every pause, fix and restart since. |
| `owner-gate.json` | The owner's approvals, routes and cap. |
| `manifest.json`, `manifest-smoke.json` | The pinned jobs. |
| `product-fix.patch` | The product changes on top of the pin `34dcdf68`. |
| `evidence.json`, `verdicts.json` | The readings and the rows' own tests. |
| `runs/run-223-sleep-223-sleep.nem3d.*` | The six completed jobs. |
| `runs/stopped-acquisition-nem3d.json` | The nine acquisition pairs finished when the cap stopped the run. |
| `runs/stopped-*/`, `runs/voided-smoke-1/`, `runs/smoke-2-go/`, `runs/check-*` | Earlier runs, smokes and route checks. No reading uses them. |

## Readings (`full` minus `no-sleep`, points, positive is better, 95% interval clustered by persona)

One leg: Nemotron 3 Super on Bedrock answers, runs the workers, simulates the user and is Sleep's model. DeepSeek v4.1
Flash and Ergo 1.0 judge claims.

| Reading | No Sleep | Sleep | Difference | Sessions |
| --- | --- | --- | --- | --- |
| W1 | | | +3.6 [-17.9, 25.0] | 28 |
| W2 | 44.5 of 70 | 44.5 of 70 | 0.0 [-11.4, 12.9] | 70 |
| W3 | | | +6.1 [-3.9, 17.4] | 49 |
| W4 | | | -3.6 [-71.5, 57.1] | 28 |
| RF, failing command repeated (lower is better) | 133 of 156 | 130 of 156 | +1.9 [-14.7, 18.6] | 156 |
| Scale success (sessions graded in both arms) | 94.0% | 96.5% | +2.5 [-0.3, 6.4] | 315 |
| Z3 retrieval: needed note delivered | 97.5% | 97.0% | -0.5 [-2.6, 1.9] | 432 |
| Z3 store bytes saved | | | -6.5 [-9.8, -3.6] | 50 personas |
| Active text bytes saved (beside) | | | -2.2 [-7.4, 2.7] | 50 personas |
| Acquisition success, 9 of 12 pairs (beside) | 3 of 47 | 3 of 47 | 0.0 (floor) | 47 |

- **Z1** reads `missing` by rule (its question-answering suite was never adopted). No interval is above or below 0.
- **Z3 misses both tests.** Retrieval misses by width only (-2.6 against the 2-point margin). Store bytes miss outright.
  Sleep archives and never deletes, and it wrote more than it archived.
- **Z4** reads `missing` in `verdicts.json` because this gate record carries no per-run budget. Against gate M-5's budget (40
  calls, 400,000 tokens) the largest pass used 6 calls and 9,624 tokens, so it is well inside.

## What Sleep did

| Suite | Personas | Passes | Calls | Tokens | Archived by `forget` | Written: `conflicts` / `semanticize` / `procedures` / `triggers` |
| --- | --- | --- | --- | --- | --- | --- |
| Scale | 24 | 1,152 | 1,050 | 1,023,809 | 122 | 44 / 199 / 64 / 0 |
| Recurring failure | 12 | 144 | 105 | 171,669 | 21 | 8 / 66 / 2 / 22 |
| W1-W4 | 14 | 56 | 38 | 41,643 | 0 | 1 / 25 / 6 / 3 |
| Acquisition (9 pairs) | 9 | 432 | 195 | 151,282 | 41 | 12 / 1 / 0 / 0 |

No pass failed or was cut off; 2 of 1,388 model calls failed. Unlike gate M-5, `forget` archives notes at this horizon.

| Cost (USD, list prices) | No Sleep | Sleep |
| --- | --- | --- |
| Scale | 4.40 | 4.83 |
| Recurring failure, with judges | 4.26 | 4.97 |
| W1-W4, with judges | 2.16 | 2.20 |
| Acquisition, stopped (all calls) | 6.66 | 5.92 |

The task's spend was counted at $69.18 of the $70 cap, about half of it on runs stopped for the defects below.

## Why recurring failure does not move

Sleep wrote a reminder on the failing command (`bun test`) for 11 of the 12 personas. It fired in 10, and in 8 of those it was
followed by the known failure at least 12 times. But a `remind` trigger on a tool call adds its line to the **next** request, after the command has run. RF counts
the first repeat in a session, so such a reminder cannot lower it. This is the product's design (a trigger can remind or ask,
and an unverified one only reminds), not a fault in the run. Whether well-proven reminders should be shown when a session
starts is an open owner decision.

## Limits

- **Acquisition is not a result.** The cap guard stopped it at 9 of 12 pairs. Only 110 of 288 test sessions reached the graded step
  and 6 succeeded, so a difference could not show. Its tasks are all different, so Sleep had almost nothing to learn from.
- **One model.** Gate M-5 ran on Claude Haiku 5.5. Levels are not comparable between the two.
- **The product is newer than the pin of Task 0.5.** Five defects were found and fixed on the way (`product-fix.patch`): where
  the recalled block sits in a request, Rehearsal writing no episodes, short-term memory stopping after one call, Sleep's
  `procedures` job dropping proposals with empty lists, and the Bedrock codec. The memory fixes were replayed on Nemotron only.
- **Cut-off sessions** (the model repeats one tool call until the kernel stops it): 5 of 864 in scale, split 2 and 3; 20 of
  324 in acquisition, 10 in each arm; none elsewhere.
- **Sleep's proposals are often refused.** The grounding gate rejected 200 `semanticize` and 191 `procedures` proposals on
  scale; Nemotron paraphrases.

## Rebuild

```sh
timeout 600 bun scripts/memory-bench/m5-evidence.mjs --long   # evidence.json, verdicts.json
```
