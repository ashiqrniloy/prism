> **Approved by the owner, 2026-12-26**, all eight recommendations of section 7, with one added rule: **a LoCoMo or AMA-Bench estimate more than 10 points worse blocks a pass and reads "not decided"**. Why: nine conversations are too few for the "no row worse" guard, and a 20-point LoCoMo loss passed 17% of simulated checks at the 2-point margin. Harm is read before pass. Registered before any paid run; the text below is the approved proposal. Power and prices: `sizing.md`. Rates of the rule: `scripts/memory-bench/pooled-work.mjs`, README.

# Plan 223 Task 1: one design (read-only synthesis, nothing in the repo changed)

HEAD is now `ccb885a1` (Task 0.6 committed). `MB` = `scripts/memory-bench`, `EV` = `docs/_evidence/memory-bench`.

## Answer
- **Run a small check:** Haiku 5.5, development data at its current size, about **$22-32, cap $45**. Do not buy more items.
- **Keep the 2-point margin, but apply it to one pooled agent-work score**, not to every row. Add a guard that no single row is worse.
- **Merge `release/0.17.0` into `wip/0.17.0` first.** Run and freeze on that merged commit.
- **Building can start now, free.** Paid runs need the owner's answers in section 7.

**Why pool.** I computed the mean of the paired W1, W2, W3 and W6 differences from Task 0.5's nine 70-persona pairs.
- Its 95% half-width is **3.4-4.6 points** (standard error about 2). Single rows run 3.7-8.
- Scaled to 70 personas, the bigger `RT` to `+all-41` change gives a similar width (4.2 on Haiku, 2.9 on Savant).

| True difference in the pooled score | Passes at 2 points | Passes at 5 points |
|---|---|---|
| 0 (equal product) | 16% | 69% |
| +2 | 50% | 93% |
| +4 | 84% | 99% |
| +6 | 97% | 100% |

- A real loss of about 5.7 points is detected 80% of the time.
- Gate M-3 (`P` to `full-r`, only 7 personas) averages about +9.5, so `full` can plausibly pass at 2 points with no new data.
- SIZING's $60-65 five-point plan is therefore not needed.

## 1. Corrections to the four reports

| Claim | Finding |
|---|---|
| FREEZE: Task 0.6 is uncommitted | Out of date: it is in `ccb885a1`. The only uncommitted product source is `packages/memory/system/src/ltm/scope/identity.ts` (SUITES' fix) |
| FREEZE: dry merge has 3 conflicts | Now **4**: `packages/hosts/host-builder/data/api.json`, `plans/backlog.md`, and compat baselines `arnilo__prism-memory-system.txt` and `arnilo__prism.txt`. Still none in product source |
| FREEZE: the slimmed-record test is red | Fixed by SUITES' uncommitted edit. I ran `readiness.test.mjs` and `deferred-mt.test.mjs`: 18 pass, 0 fail |
| ARMS: which partition `1651acc7` ran on | ARMS is right: `heldout-a`. The report's `partition: dev` is a hardcoded label (its README says so). The dev run used 12 other sessions: STM-only beat LLM compaction by +58.3 [49.4, 66.7]. Three pilot sessions already gave +58.7 [43.8, 75.0] |
| Plan text: start reminders default to 2 | Wrong. The code says `startPairings: false` |
| Cache pin | Confirmed: it fails now with `cache-stability-product-changed, cache-stability-equivalence-missing` |
| FREEZE: a full-product manifest is refused by the pin | Confirmed: `manifestProductHashes` compares it with the `ltm`-only hash |
| ARMS: arms file location | It is `MB/work-outcome/memory-arms.mjs` |
| FREEZE: measure cost against tree `37ee1a24` | Not needed if `P` is a config on the frozen tree. Compare the two configs interleaved in one process |

**Contradictions settled**
- **What `P` is:** the owner re-pinned it on 2026-12-02 (`EV/memory-model/baselines.json`): today's LTM alone, `conversational` preset. `867f8277` "is never run". SIZING's and FREEZE's open question is closed.
- **What `P` cannot show:** whether plan 210's removals did harm, because both arms lack those features.

## 2. What the registered rule can decide
"Non-inferior by 2 points on every robustness suite and every W row" cannot be a pass/fail at this size.
- An equal product passes any one row 4-18% of the time, and all of them almost never.
- It can pass W2 and W6 only if `full` is clearly better there.
- W4 is a request count and W5 a support share, so "2 points" fits neither.
- Read literally, "on a miss, bisect" would start a hunt through noise.

The per-row 2-point verdicts are still computed and published. The owner chooses whether they decide.

## 3. Design

**Arms** (one route, identical items, one pinned commit)

| Arm | Config | Runs on |
|---|---|---|
| `P` | LTM only, `conversational` | work-outcome, LoCoMo, AMA-Bench |
| `agent` (new) | STM + Rehearsal with episodes + `ltm.preset: "agent"` | work-outcome, AMA-Bench |
| `agent-sleep` (new; this is `full`) | `agent` + Sleep after every 3rd session | work-outcome |
| `full-r` (exists) | the same without triggers and procedures | LoCoMo, lifecycle |
| `STM-only`, `memory-off-llm` | as in plan 218.5 | session-bench-long, 3 dev sessions |

- **Why not the M-5 `full` arm:** it forces on the lesson nudge (N7 regressed), rule capture (N11 no gain) and scope priming (N5 no gain). Preset `agent` is the setup the owner chose, and no benchmark arm has run it.
- **What this costs:** capture may be what lifted W2 by 24 points in `+all-41`, and this design will not show that.
- **Say it in the report:** the QA rows cover STM, Rehearsal and LTM, not Sleep.

**Items**

| Block | Size | Cost |
|---|---|---|
| Work-outcome, 3 arms | 70 personas, 6 sessions each | ~$8.6 |
| W5 claim audit | `agent-sleep` only (`P` writes no claims) | $1.3-3.6 |
| LoCoMo | 60 questions, 9 conversations | ~$1.2 |
| AMA-Bench | 144 questions, 12 episodes | ~$3.2 |
| Lifecycle, `full-r` | 7 seeds | ~$1 |
| session-bench-long | first dev session of each family, 2 arms | ~$5-10 (my estimate) |
| Smoke, plus one BEAM and one MemoryAgentBench-CR history | hard cap per probe | ~$2-4 |

- **session-bench-long is worth it:** Task 0.6 changed STM, which is the shipped default. The known effect is about 58 points, so 3 sessions show its direction.
- **Lifecycle:** reads Task 0.6's Rehearsal change beside Task 0.5's R1 (27 of 112 notes verified) on the same model and seeds.
- **BEAM-100K and MemoryAgentBench-CR leave the paired check.** BEAM is about $14 and decides least; MemoryAgentBench-CR sits at its ceiling and `full-r` on it is unpriced. The probes give the price and catch runner faults before Task 2, where these suites are still mandatory.
- **All-required evidence coverage** is reported on both QA suites.

**Statistic.** Paired, clustered by persona, conversation or episode, percentile bootstrap, 95%. Pooled score C = equal-weight mean of the W1, W2, W3 and W6 differences, oriented so positive is better, resampled by persona.

**Decision, `agent-sleep` against `P`, fixed before the run**
1. **Pass:** C's lower bound is at least -2, and no row is worse. Rows: W1, W2, W3, W4, W6, LoCoMo, AMA-Bench. "Worse" means significantly below 0 after a Holm correction over the seven. The LoCoMo pair is `full-r` against `P`; the AMA-Bench pair is `agent` against `P`.
2. **Harm:** C's upper bound is below 0, or a row is worse. Go to section 5.
3. **Not decided:** anything else. No bisection; the owner accepts it or pays for repeats. I recommend accepting if C's lower bound is at least -5.

Also reported:
- **Sleep alone:** `agent-sleep` against `agent`, same three-way reading. `P` against `full` could hide harm by Sleep behind other gains.
- W5 against its 0.95 share.
- Tokens and dollars per successful task.

**Earlier gate directions**

| Gate | How it is covered |
|---|---|
| M-3 | R6 and the W rows against `P`; R1 from the lifecycle. R2 only if the ladder runs |
| M-5 | `agent-sleep` against `agent`. Expected now: no Z1 change and **smaller** stores, because of `pack`. The plan still says larger |
| `1651acc7` | session-bench-long, dev only |
| M-T | offline rows T1-T6 and T8, re-run on the commit |
| M-1, M-4, M-4.1 | offline probes and exact rows; live verdicts are quoted, not re-read |
| K-1 | quoted as `harmful`, not re-read |

The plan says each direction "must" be reproduced, so this needs the owner's word.

## 4. Run order
1. Commit SUITES' fixes. Ignore `MB/.cache/`; do not commit it.
2. Merge, regenerate generated files, and run the memory, wiki, typecheck and offline suites on the merged commit. Set `PRISM_MEMORY_BENCH_SOURCE` for the evidence readings. Do not use `retrieval-gate.mjs --offline`: it overwrites M-T's files.
3. Pass the prefix suite and re-attest the cache pin on that commit.
4. Build the manifest; the owner approves its hash.
5. Smoke and the two probes.
6. Work-outcome, LoCoMo, AMA-Bench and lifecycle, at most 5 jobs in parallel. Recorded work-outcome arms took 2.5-3 h each.
7. session-bench-long.
8. Report, then the freeze record.

A guard stops new jobs at the cap. Watch the run while it runs: Task 0.6 lost about half its spend to runs stopped for defects. Prompts over 100K tokens cost 5 times more on Haiku, so meter them.

## 5. Bisection (only on harm)
The arms form a ladder in the plan's order, so the first step is already paid for.

| Step removed | Comparison | Extra cost, work-outcome |
|---|---|---|
| Sleep | `agent-sleep` vs `agent` | none |
| Triggers, procedures | `agent` vs `full-r` | ~$2.8 |
| Retrieval stages | Task 0.5's leave-one-outs; re-run only a suspect one | $0, or ~$2.7 |
| Probation | `full-r` vs `full-r-noprobation` | ~$2.5 |
| Rehearsal and exchange capture | `full-r` vs `session` | ~$2.5 (my estimate) |
| STM | `session` vs `P`; also differs in exchange capture | none |

- Run it only on the suite that showed harm. Stop at the first step whose own interval excludes 0. The owner then reverts or holds that default.
- **Not possible as the plan writes it:** separate steps for STM fields, automatic chunks and the session query (no switches exist), and plan 210's removals against the old product (no runner can use that tree).

## 6. Freeze
1. **Frozen hash:** `memory/system/src`, `memory/core/src`, kernel `src` and `knowledge/wiki/src`, tests excluded. Add it beside the old hashes in `MB/product-fingerprint.mjs`; old evidence pins those.
2. **Own pin check:** give A-dev and gate A an `assertFreezePin`, and keep both out of `SCREEN_MODES`.
3. **Cache pin:** re-attest against a clean `34dcdf68` worktree with `--base-harness own`. The expected status is `different`, meaning "old and new cells may not be merged", never "unchanged". Add the session prefix-stability test to the freeze suite.
4. **`--freeze` goes in `MB/audit/readiness.mjs`;** the plan's path is wrong. It refuses on a dirty tree, a failing pin, a missing source, an open owner item, or no A-dev report.
5. **The record is generated.** It lists:
   - both product hashes (Task 0.5's `26d6f212` and the frozen one);
   - resolved defaults and the measured `agent-sleep` config, as separate things;
   - plan 202 levers, and plan 209 tuning (`none`);
   - the 14 removals, and every gate verdict and disposition with a computed sha256.
   - M-T has no `verdicts.json`, so it cites `evidence.json` and `laterGates`.
6. **Write it after the check, on the same commit.** If a default changes, re-attest and rewrite. Any later product change goes through Task 2's remediation round.

Do not run `readiness.mjs --slimmed`: it overwrites `P`'s record.

## 7. Owner decisions

| # | Question | Recommendation |
|---|---|---|
| 1 | What decides the check? | The pooled score at **2 points**, plus "no row worse"; per-row verdicts published only. Record it in the plan and the gate record, not the criteria file, so its hash does not move |
| 2 | What is "full"? | Preset `agent` + STM + Rehearsal + Sleep, not gate M-5's `+all` |
| 3 | Models and cap | **Haiku 5.5** for answer, worker and simulator; Task 0.5's judges after a one-call check; **cap $45**, including the bisection ladder. One model is enough here; gate A needs three |
| 4 | Cut BEAM-100K and MemoryAgentBench-CR to one-history probes, and quote M-1, M-4, M-4.1 and K-1 instead of re-running them? | Yes |
| 5 | `RT-assoc` (association in retrieval) | **Keep on.** Removing it is worse on W2 (-5.0 [-9.9, -0.1]) and better on the use-verified share (+10.4). Pooled: -1.8 [-5.2, 1.5]. It fails the registered switch-off rule |
| 6 | Wiki | **Keep it out of the paid arm.** It stays opt-in, in the offline suites and in the frozen hash. K-1 read it as harmful, and gate A has its own wiki rows |
| 7 | Which branch to freeze | `wip/0.17.0` **after merging `release/0.17.0`**. That branch adds large session-tier changes (`flush`, `recall`, `ledger`, `commands`, `sources`), so a freeze before the merge pins a product that never ships |
| 8 | Drop "first paid check of plan 210's removals", and confirm start reminders stay off | Yes to both. Neither removal arm can be run, and the reminder changed nothing live (36 of 40 repeats either way) |

## 8. Free now
**No owner answer needed**
- Commit-ready state of SUITES' fixes, and the ignore rule for `MB/.cache/`.
- Frozen hash, `--freeze`, `assertFreezePin` and their tests: `freeze_record_lists_every_plan_change_and_gate_verdict`, `freeze_refuses_product_without_cache_stability_record`, plus dirty-tree and hash-coverage tests.
- The pooled statistic and three-way report, with `full_product_non_inferior_report_rows`, checked by replaying Task 0.5's records.
- The interleaved load and per-turn cost comparison with a mock provider.

**Follows decisions 1-4, still free**
- Arms `agent` and `agent-sleep`. Set scope priming off explicitly, because `withMeasuredScopePriming` forces it on.
- One A-dev module modelled on `MB/deferred-mt.mjs`, `--gate A-dev` in `campaign.mjs`, the Sleep cadence for the new gate, and offline smokes.
- A new rule for session-bench-long: `live.mjs` hardcodes Hy4 Flash free and Muse Spark. This is the largest piece. If it proves slow, defer that block to gate A and say so in the record.

**After decision 7, free:** the merge, regeneration, full suites and the pin.

Refresh `EV/220.1/prechecks/activation.json` last, after all harness edits.

## Not verified
- Whether the merged tree builds; I only did a dry merge.
- The estimated costs for Sleep on Haiku, session-bench-long and the probes. The rest come from recorded runs.
- The pooled width for `P` against `agent-sleep`: that pair has never run, so the width comes from closer pairs.
- Whether the codex judge works now. Every call failed in two Task 0.5 jobs, cause unconfirmed.
