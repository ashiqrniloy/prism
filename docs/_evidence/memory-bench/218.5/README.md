# Plan 218.5 evidence

Evidence for plan 218.5 (memory system: STM recording fixes and a long-session bench that decides working memory). Every file here holds ids, counts and hashes only, and is written by a runner, never by hand.

| File | Task | What it holds |
| --- | --- | --- |
| `stm-fixes-replay.json` | 1 | The 36-session replay of the STM recording fixes. |
| `gates/owner-gate-long.json` | 2, 6, 7 | The owner's design decisions, the frozen rule `sessionBenchLong` with its hash, and the owner's approval of the hash. |
| `session-bench-long.json` | 8 | The dev run's report under rule `bf61d430`: 54 rows (18 carried from `c64c5b97`), the live guardrails (all held) and the dev verdict. |
| `session-bench-long-heldout.json` | 8 | The held-out claims run under rule `1651acc7`: 42 rows on `heldout-a`, the live guardrails (all held) and step 3, read once. Its `partition` field reads `dev` (a label hardcoded in `run.mjs`); its sessions are heldout-a's. |
| `session-bench-long-pilot.json` | 7 | The live pilot's report under rule `c64c5b97`: 24 rows (smoke, calibration and the pilot stage on 3 sessions), the live guardrails (all held) and the pilot verdict. |

## Task 7: the live pilot (rule `eb3b5269` held every live guardrail; rerun after the WM fixes)

Rule `eb3b5269` (benchmark version 2: 150-task sessions; main agent `opencode-go/hy4-flash-free` at thinking low with a 16,384-token output reserve; memory worker `opencode-go/muse-spark-1.3-contributor`; input cap 29,952) ran on 2026-11-24/25: 24 rows, 0 window overflows, 520M input tokens. Every live guardrail held:

| Live guardrail | Value | Min |
| --- | --- | --- |
| `oracle-notes` tasks passed | 90% | 60% |
| `amnesic` fails D2 / D4 / D2R | 100% / 70.4% / 100% | 70% |
| `G11-live`: STM-only's pool overflows before the first `after` dependent | 2 of 3 sessions | 2 |
| Rows that overflow W | 0 | 0 |

Tasks passed: `STM-only` 93.6%, `STM-only-protect` 91.1%, `STM+WM` 90.4%, `STM+WM-deterministic` 91.1%, `memory-off-llm` 81.3%, `mem0` 85.1% (side arm). Three sessions cannot decide: the pilot's verdict keeps `STM-only` as the reference and `relevance` as the eviction default, and leaves WM to the owner. Task 8 decides on the 12 dev sessions.

Earlier rules under Task 7, each a new hash: `c2e39021` stopped at calibration (the main agent's 2,048-token output reserve: hy4 spent it all on reasoning), `60898b62` paused in the pilot stage (live STM pressure overflowed after every version-1 `after` dependent), `0d6beef6` stopped on `beam-free`'s free daily allowance, `cddf6f16` stopped for `deepseek-v4.1-flash`'s 10–35 s worker latency. The plan's Task 7 notes record each.

After the `eb3b5269` pilot the owner ordered four fixes and a rerun of Task 7 from the start (2026-11-25): WM items count against the pool, finished task requests are batched for WM, request protection lapses after 3 newer user requests, deterministic WM keeps only high or critical outcomes, and the control guard leaves out the noisy `count-errors` job (analysis v2). `session-bench-long-pilot.json` is rewritten by the rerun.

### The rerun after the WM fixes (rule `f42e1fe0`, 2026-11-25/26)

24 rows; calibration held (`oracle-notes` 94.0%; `amnesic` fails D2 100%, D4 70.4% against a 60% floor, D2R 100%). Two pilot guardrails missed: `G11-live` 1 of 3 (STM-only's pool overflowed at tasks 93-102, at the first `after` dependents) and no-overflow (mem0 overflowed W 4 times on one session). Tasks passed: `STM-only` 95.8%, `STM-only-protect` 93.6%, `STM+WM-deterministic` 90.4%, `STM+WM` 88.4%, `oracle-notes` 94.0%, `mem0` 85.1%, `memory-off-llm` 78.7%, `amnesic` 78.7%.

The fixes made WM run early (first pass at tasks 26-32) and stay bounded, but letting WM judge finished task requests cost the user's rules: STM+WM-deterministic passed 18 of 27 D2 checks and 3 of 6 D2R checks against STM-only's 26 and 6. The 3-session verdict reads WM `drop` (STM+WM `after` -6.3 points, STM+WM-deterministic -20.8). Task 8 decides on the 12 dev sessions, after the owner's call on that fix and on the G11 margin. The plan's Task 7 notes hold the details.

### The owner's calls after `f42e1fe0` (2026-11-26): rules `a7dd52a3` and `c64c5b97`

The owner set the objective: decide WM objectively, and show objectively whether the memory system beats simple compaction and mem0. Fix 1 is reverted (a user task request kept word for word stays out of WM batches). Benchmark version 3 puts every `after` dependent in tasks 111-150, and analysis v3 scores an `after` check only at or past STM-only's measured first overflow in its session plus 10 tasks. mem0 becomes a baseline, beside `memory-off-llm`, in a new verdict step. The no-overflow guardrail now counts tasks that ended on an overflow: `f42e1fe0`'s 4 mem0 overflows were compacted around and every task completed. The claims against the baselines will be read on held-out sessions after Task 8.

The kernel's compaction vote then gained the request's instructions, context blocks and tool declarations (owner: "Fix this already"), and rule `c64c5b97` pins those kernel files. `a7dd52a3` was stopped in its smoke job with no row.

### The `c64c5b97` pilot (2026-11-26): every live guardrail held

24 rows, 494M input tokens, 0 faults, 0 overflows on any row. `oracle-notes` passed 94.0% of tasks; `amnesic` failed 100% of D2 and D2R and 70.4% of D4; STM-only's pool first overflowed at tasks 99, 96 and 104, so 100%, 100% and 89% of the `after` dependents were scored. Tasks passed: `STM-only` 94.0%, `STM-only-protect` 94.0%, `STM+WM-deterministic` 92.0%, `STM+WM` 88.9%, `mem0` 87.6%, `memory-off-llm` 84.7%, `amnesic` 77.6%, `oracle-notes` 94.0%.

The 3-session verdict (not the decision): reference `STM-only`, eviction `relevance`; WM `drop` (both WM arms -4.3 points on pressured `after` checks, upper bounds 0, costs 1.09-1.19x); the reference beats `memory-off-llm` (`after` +58.7 points, lower bound +43.8) and is ahead of `mem0` (`after` +37.0) without a lower bound above 0. Three sessions cannot reach significance; Task 8 runs the 12 dev sessions and the held-out run carries the claims.

## Task 8: the dev run (rule `bf61d430`, 2026-11-27/28)

The owner dropped WM on the Task 7 pilots (2026-11-27), so Task 8 ran without the WM arms: STM-only, STM-only-protect, `memory-off-llm` and `mem0` on the 12 dev sessions. Rule `bf61d430` carried `c64c5b97`'s 18 smoke, calibration and pilot rows, each only where its arm's config hash matched (all 18 did). 54 rows, 0 faults, 0 overflows, 825M input tokens on this rule. The run paused at 31 rows when the OpenCode Go workspace reached its monthly usage limit and resumed on a new key the owner supplied; the key is not part of the rule.

Every live guardrail held. The dev verdict (analysis v4):

| Step | Result |
| --- | --- |
| 1: reference | `STM-only`, eviction `relevance` (protect-user `after` +3.4 points [-2.9, 9.6]) |
| 2: WM | `drop` (the owner's, 2026-11-27) |
| 3: against `memory-off-llm` | beats: `after` +58.3 [48.1, 68.0], tasks +8.2 [4.6, 11.4], `C-stable` -0.2 |
| 3: against `mem0` | beats: `after` +41.1 [28.9, 52.6], tasks +6.6 [2.7, 10.2], `C-stable` -0.2 |

The main agent sometimes spends its whole 16,384-token output reserve counting log lines and records no answer; the arms with a memory block reach that cap about twice as often as compaction, which lowers STM's raw task rate only (`C-stable` leaves `count-errors` out). Without the `count-errors` tasks: STM-only 99.2%, `mem0` 90.5%, `memory-off-llm` 87.1%.

Dev sessions fix the configuration; the claims are read once on `heldout-a` under the next rule.

## Task 8: the held-out claims (rule `1651acc7`, 2026-11-28/29)

STM-only (the dev run's reference), `memory-off-llm` and `mem0` on the 12 `heldout-a` sessions, which no arm or analysis had read, with the calibration arms on 3 of them; every pin is the dev rule's. 42 rows, 0 overflows, 849M input tokens; every live guardrail held (`oracle-notes` 90.7%; `amnesic` fails D2 100%, D4 85.2%, D2R 100%; G11-live 3 of 3).

| STM-only against | `after` | `before` | Tasks passed | `C-stable` | Step 3 |
| --- | --- | --- | --- | --- | --- |
| `memory-off-llm` | +62.8 [54.0, 71.2] | +62.5 [46.9, 74.0] | +12.7 [10.7, 14.8] | -0.1 | beats (adjusted p 0.001) |
| `mem0` | +51.7 [40.8, 62.4] | +34.4 [18.8, 49.0] | +7.8 [5.3, 10.1] | -0.2 | beats (adjusted p 0.001) |

The gap is the facts that exist only in the conversation: a rule the user stated (D2 `after`: STM-only 99%, `mem0` 25%, `memory-off-llm` 7%), a revoked rule (D2R: 96% / 0% / 0%) and a changed fact (D4 `after`: 99% / 35% / 25%). STM-only spends more tokens per passed task on these sessions: 171K against 153K and 143K.
