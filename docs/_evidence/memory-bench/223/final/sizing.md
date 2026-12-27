# Plan 223 Task 1: can the paired check decide anything, and what does it cost?

Read-only, no model calls, held-out partitions unread. Scratch scripts and output are in `(scratch) power223/` (`an.mjs`, `an2.mjs`, `cost.py`, `an.txt`).

## Answer
1. **At today's dev size the 2-point rule cannot be used as a pass/fail.** A truly equal product passes any single row 4-18% of the time. For W1, W2, W3 and W6 together it passed 0 of 1,500 simulated draws. "Every suite and W1-W6 non-inferior by 2 points" would send an equal product to bisection almost every time.
2. **More data does not fully fix it.** At the largest size the data allows, an equal product passes all 7 rows about 10% of the time (independence assumed). BEAM-100K is the block, then LoCoMo and W6.
3. **The rule can still pass where `full` is really better.** W2 and W6 should pass if `full` has rule capture on. That pass says nothing about whether one component does harm, because the gain hides it.
4. **A 5-point margin is reachable for about $60-65, capped near $90.** At current size, a 10-point margin is about what can be read.
5. **Three rows need a ruling before any run:** W4, W5 and MemoryAgentBench-CR (table 1 notes).

## 1. What each row can do at the current dev size
- **Rule used:** lower bound of the 95% persona/conversation-clustered interval ≥ -2 points, on every answer model (`memory-model-criteria.json` `statistics`; `robustness.mjs` `nonInferiorOf`).
- **"Equal passes":** Φ(margin/SE - 1.96) at the typical SE. Simulation from the recorded rows agrees or runs a little higher (LoCoMo 10-20% at 2 points).

| Row | Dev items / clusters | Answers that differ | Design effect | Half-width (pts) | Equal passes at 2 / 5 / 10 pts | Smallest effect seen at 80% power |
|---|---|---|---|---|---|---|
| LoCoMo | 60 q / 9 conv. | 7-18% | 0.25-2.0 | 9.0 (4.6-13.8) | 6 / 19 / 58% | 12.9 |
| BEAM-100K | 40 q / 18 conv. | 3-13% large, 14-22% small model | ~1.0-1.25 | 7.8 (4.5-16.7) | 7 / 24 / 71% | 11.2 |
| MemoryAgentBench-CR | 20 q / 7 | 0-11% | n/a | 0, or 7-11 after a flip | see note | n/a |
| AMA-Bench (beside) | 144 q / 12 ep. | 13-23% | 0.4-1.9 | 5.7 (3.0-6.6) | 10 / 41 / 93% | 8.1 |
| W1 repeats | 140 / 70 personas | 2-5% | 1.0-1.7 | 3.7 | 18 / 75 / 100% | 5.3 |
| W2 conventions | 350 / 70 | 31-38% | 1.3-1.9 | 6.1 | 9 / 36 / 90% | 8.7 |
| W3 re-asked | 250 / 70 | 26-32% | 1.0-1.6 | 7.3 | 8 / 27 / 76% | 10.5 |
| W4 orientation | 140 / 70 | 43-56% | 0.7-1.1 | 15% of base | about 25% at its own 10%-relative rule | 22% |
| W6 success | 420 / 70 | 24-33% | 2.1-3.1 | 8.0 | 7 / 23 / 68% | 11.5 |

- **W1-W6 jointly, equal product (persona-level simulation, 3 recorded pairs):** 2 pts 0%; 5 pts 3-5%; 10 pts 39-59%.
- **MemoryAgentBench-CR** sits at its ceiling (90-100%). With no changed answer the interval has zero width and it passes. In the recorded pairs, one worse answer of 20 gave a lower bound of -14.3 (fail). The same arm run twice changed 0 of 20.
- **W4** is a count of requests, so "2 points" is undefined. `work-outcome-criteria.json` uses ≤10% relative.
- **W5** is a support share (≥ 0.95), not a pair. `P` wrote no lessons or rules (0 sampled), so it has no value there.
- **Coding suites** (coding-longitudinal, memorycode, vibemembench, dreambench-swe): no paired rows in the plan folders I read, so no estimate. By count: 4, 80, 30 and 9 dev items.
- **Same arm run twice still differs.** AMA-Bench: 17% (`P`) and 15% (`full-r`) of answers changed between gates M-3 and M-T. Most of the width is model noise, so repeats narrow it as new items would. Repeats do not cure 9-10 conversations being the only clusters.
- **If the harness runs near its ceiling, noise falls.** Gate M-5's `no-sleep` re-runs on Haiku (W2 and W6 at 97-99%) differed on 1%. Those two runs also had different product hashes.

**Sources.** LoCoMo and AMA: `219.1/runs`, `219/runs`, `222/screen-rerun`. BEAM and MAB: `210/ablations` (C-1) and `222/screen*`. W rows: `223/deferred-mt/runs` (5 leave-one-outs) and `219.1` h55/h55r. Leave-one-outs stand in for "equal products".

### If `full` is really better (chance to pass the 2-point rule at dev size)
| Row | Recorded gain | Passes |
|---|---|---|
| W2 | +14.3 (M-3, `P` to `full-r`, 7 personas); +24.3 (`RT` to `+all-41`, Haiku, 14 personas) | ~100% |
| W6 | +16.7; +31.0 (same pairs) | ~100% |
| W1 | +7.1 (M-3) | 85-100% |
| W3 | 0 (M-3); +6.1 (`RT` to `+all-41`); +4 to +8 assumed | 8%; 36-76% |
| LoCoMo | +1.7, +3.3 | ~16% |
| AMA-Bench | +1.7, +3.1 | ~33% |

`P` against `full` with Sleep, triggers, capture and wiki was never run. `P` and `full-r` were never paired on all 70 personas on one model.

## 2. Items for 80% power (true difference 0, typical SE)
| Row | 2 pts | 5 pts | 10 pts | Dev supply |
|---|---|---|---|---|
| LoCoMo | 2,491 q | 399 | 100 | 1,926 q, only 10 conversations |
| BEAM-100K | 1,256 q | 201 | 50 | 360 q |
| AMA-Bench | 198 ep. | 32 | 8 | 160 ep. (`219.2/task15`) |
| W1 | 496 personas | 79 | 20 | 70 personas |
| W2 | 1,320 | 211 | 53 | 70 |
| W3 | 1,932 | 309 | 77 | 70 |
| W6 | 2,309 | 369 | 92 | 70 |
| W4 (10% relative) | - | - | 326 personas | 70 |

- More than 70 personas needs new synthetic personas (a criteria amendment) or repeats.
- LoCoMo and BEAM additions would come from the residual pools, not from held-out ids.

## 3. Price per arm at current dev size
**Prices, USD per 1M tokens (input / cache read / output):**

| Model | Price | Source and date |
|---|---|---|
| Claude Haiku 5.5 | 0.10 / 0.01 / 0.50 | `anthropic/src/models.ts`; prompts over 100K tokens cost 5x (`owner-gate-m5.json`) |
| DeepSeek v4.1 Flash | 0.14 / 0.0028 / 0.28 | OpenCode Go, `rates.json`, 2026-10-29 |
| Hy4 Flash | 0.07 / 0.003 / 0.281 | `power.mjs`, from M-3 wire logs; allowance bills 60% |
| Nemotron 3 Super | 0.15 / none / 0.65 | Bedrock, `sleep-gate.mjs`, 2026-12-24 |
| Ergo 1.0 (judge) | 1 / 0.03 / 3 | third-party list, 2026-12-24; the bill is authoritative |

**Allowances:** OpenCode Go read 90% of its week (resets 2026-12-28) and 45% of its month at Task 0.6's approval. Command Code refused Hy4 Flash for spent credits on 2026-12-24.

| Suite | `full` on Haiku | `P` on Haiku | Judges, both arms | Other models |
|---|---|---|---|---|
| Work outcome, 70 personas | $2.80 recorded (`full-r`); ~$3.4 est. with Sleep and wiki | $2.16 (Hy4 `P` tokens repriced) | ~$2.6 (claim audit only; W1-W4 and W6 need none) | Hy4: `P` $1.26 recorded, `full` ~$4.3 est. DeepSeek: `full-r` ~$4.1 scaled. Nemotron: ~$6 scaled |
| LoCoMo, 60 q | $1.06 recorded; wiki adds ~$4 est. | $0.04 recorded | $0.12 | DeepSeek: `P` $0.25, `ltm+wiki` $2.53, recorded |
| AMA-Bench, 12 ep. | $1.40 recorded (`RT`) | $1.00 (Hy4 repriced) | $0.8 | Hy4: `full-r` $1.30. DeepSeek: `RT` $2.38 |
| BEAM-100K, 40 q | **~$14 est., never run** | $0.13 repriced | $0.15 | Hy4 ingest ~$23 (`219.2/task17`) |
| MemoryAgentBench-CR, 20 q | **not priced** | $0.04 | 0 | DeepSeek: `ltm` $0.04, `ltm+wiki` $0.18 |

- **BEAM** scales LoCoMo's recorded Haiku ingest by task17's history sizes (13.5x).
- **MemoryAgentBench-CR `full`** has no recorded run with short-term memory and Rehearsal. Its 7 histories hold about 51,000 one-fact sessions, so per-session workers could cost far more than any other suite. Settle this before the manifest.
- **Third arm:** `memory-off` or `no-sleep` on work outcome costs at most a `full` arm (~$3.4 plus ~$1.3 audit). `no-sleep` on gate M-5's 14 personas was $0.45. The whole M-5 pair (4 suites) was about $5.3 on Haiku before judges.
- **Each extra answer model** adds the full cost again and lowers the pass chance, because every model must pass.

## 4. Three budgets (Haiku 5.5, one model, `full` against `P`)
Cap = estimate x 1.36, Task 0.5's overrun ($38 estimated, $51.71 spent). Task 0.6 lost about half its spend to stopped runs. MemoryAgentBench-CR `full` is excluded from all three.

| | Small | Middle | Full |
|---|---|---|---|
| Size | dev as is: 70 personas, 60 LoCoMo, 40 BEAM, 12 AMA | 300 personas, 400 LoCoMo, 200 BEAM, 48 AMA | 2,300 personas, 1,900 LoCoMo, 360 BEAM, 160 AMA |
| Work outcome | $8 | $27 | $187 |
| LoCoMo (+$4 with wiki) | $1.2 | $2.6 | $9 |
| AMA-Bench | $3.2 | $13 | $43 |
| BEAM-100K (est.) | $15 | $18 | $20 |
| **Estimate / cap** | **$27-31 / ~$42** (without BEAM $13-17 / ~$23) | **$60-64 / ~$87** | **$258-262 / ~$355** |
| Wall time | ~3 h, but BEAM ~18 h | ~12.5 h per work arm; BEAM ~20 h | ~95 h per work arm unsharded |
| Equal product passes, 2 pts | 6-18% a row | 17-59% a row | W1 100, W2 96, W3 86, W6 80, AMA 71, LoCoMo 69, **BEAM 32%** |
| Equal product passes, 5 pts | 19-75% a row | W1 100, W2 92, W3 79, W6 71, LoCoMo 80, BEAM 80, AMA 93% | 96-100% a row |
| All 7 rows pass, equal product | ~0 at 2 pts | ~31% at 5 pts | ~10% at 2 pts |
| **Can decide** | large gains (W2, W6); losses of about 9-13 points; W1 to about 5 | 5-point margin row by row; losses of about 4-5.5 points (W1 2.6) | 2 points on W1-W3 and W6 |
| **Cannot decide** | 2 or 5 points on any QA suite, W3 or W6 | 2 points on any row; all rows at once | BEAM at 2 points; LoCoMo is weak (10 conversations); a joint pass |

- **Wall time basis:** work arms recorded 2.5-3.0 h per 70 personas, LoCoMo `full-r` 1.3 h, AMA ~0.6 h on Haiku (file times). BEAM scales LoCoMo at concurrency 2. Recorded campaigns ran 5 jobs in parallel; more sharding is untested.
- **Joint figures** multiply the rows as if independent.

## 5. Bisection on a miss
| Step | Cost and time on Haiku |
|---|---|
| One extra arm: work outcome | ~$3.4, 3 h |
| One extra arm: LoCoMo / AMA / BEAM | ~$1 (wiki +$4) / ~$1.3-1.8 / ~$14 est. |
| All 6 components, work outcome only | ~$20, 18 h in sequence |
| All 6 components, all four suites | ~$120-145 |
| Plan 210's 14 removals, work outcome | ~$30 at `P` prices; also needs the pre-cleanup tree |
| Any of these at middle size | x 4.3 for work outcome |

- **Bisection at dev size mostly chases noise.** It sees only effects of about 5 points on W1 and 9-13 elsewhere, while a miss on width alone is the expected result for an equal product.
- **Suggested trigger:** bisect only when an interval lies wholly below 0, or the estimate is below a pre-set floor. Otherwise record "not decided".

## 6. For the owner, before a manifest
1. **Margin.** Keep 2 points and accept "not decided", or register 5 points for this development check. My recommendation is 5 points at the middle size, with 2 points reported beside it.
2. **All rows at once.** Even at 5 points an equal product passes all 7 only ~31% of the time. Name one or two primary rows, or pool them; the rest report only.
3. **BEAM and MemoryAgentBench-CR.** BEAM is about half the small budget and decides least. MemoryAgentBench-CR `full` needs a cost probe, or exclusion.
4. **What `P` is.** The criteria pin product hash `867f8277`. Gate M-3's `P` was the then-current tree with the `conversational` preset (`219/analysis.md` T4). The variances here come from that second kind.
5. **What `full` is.** With rule capture on or off, W2 and W6 change by tens of points.

## Limits
- Prices for BEAM `full`, the wiki on Haiku, and Haiku `P` on work outcome and AMA are estimates from other models' token counts.
- I left Hy4's LoCoMo `full-r` cost out, because its final report counts only the resumed attempt.
- LoCoMo's 9 dev conversations are few for a cluster bootstrap, so its intervals are probably too narrow.
- Not priced: the replays of the M-1, M-4, M-T and K-1 directions, and rule `1651acc7` (its dev run used 825M input tokens over 54 rows; I found no dollar figure).
