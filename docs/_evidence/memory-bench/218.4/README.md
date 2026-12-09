# Plan 218.4 evidence: STM-only after working memory left

Plan 218.4 removed working memory (WM) from `@arnilo/prism-memory-system`. Task 5 checks that STM-only still holds:
one offline run of every remaining Session-Bench arm, and one paid live check of STM-only. Counts and hashes only;
captured bodies stay in the run root (`~/.cache/prism/session-bench/live/b884465a39cd7b50/`).

| File | What it holds |
| --- | --- |
| `gates/owner-gate-stm-check.json` | The check's rule (`sessionBenchStmCheck`, hash `b884465a…`), its live pins (`sessionBench.stmCheckLive`) and the owner's approval (2026-11-29) |
| `session-bench-stm-check.json` | The live report: per-session scores, cost, faults and the verdict |

## The rule

- **Arm.** STM-only as it is after plan 218.4: `{ enabled: true, stm: { model: worker } }`, with no `wm` key. The 218.3
  arm listed `wm` but set no scope, so WM never ran in it.
- **Sessions.** `sb-rt-11`, `sb-sc-18` and `sb-id-14`, the three dev sessions that rules aff9613b and a1c6df8d were
  validated on. One per family. The held-out partitions stay unread.
- **Treatment.** The a1c6df8d screen's model (`opencode-go/hy4-flash-free`), worker
  (`opencode-go/muse-spark-1.3-contributor` at reasoning low, the window's output room), sampling, window, limits and
  fault rules. The shared config hash is the screen's (`0ab8322c…`). Only STM-only's memory config hash differs: the
  `wm` key is gone.
- **No smoke stage.** One arm runs on sessions every earlier rule ran. The 30M input ceiling is checked before each job.
- **Bar.** The check holds at 23 of the 34 tasks or more. That is rule a1c6df8d's own 3-session validation. Fewer
  would be a drop outside the 3-session noise and would stop the plan for the owner.

## Results

### Offline, mock provider (`session-bench/run.mjs --offline`, 36 dev sessions, 67 s)

| Arm | Tasks | Faults | Overflows |
| --- | --- | --- | --- |
| `memory-off-llm`, `STM-only`, `claude-code-prompt`, `codex-prompt`, `mem0`, `oracle-context` | 384/384 | 0 | 0 |
| `memory-off-drop`, `amnesic` (the floors) | 272/384; D2, D3 and D4 all fail | 0 | 0 |

`STM+WM` is not a runnable arm. Building it throws `SessionBenchArmRetired`.

### Live, rule `b884465a…` (2026-11-29, 13:16 to 13:28 UTC)

| Session | Tasks | Checks | Input tokens | Wall time |
| --- | --- | --- | --- | --- |
| `sb-rt-11` | 13/13 | 20/20 | 1.61M | 7 min |
| `sb-sc-18` | 11/11 | 17/17 | 1.97M | 7 min |
| `sb-id-14` | 10/10 | 16/16 | 2.99M | 12 min |
| **Total** | **34/34** | **53/53** | **6.59M** | |

- **Checks by class:** C 40/40, D1 3/3, D2 4/4, D3 3/3, D4 3/3. Re-derivations: 28.
- **Workers:** 110 calls, 1.10M input and 97.6K output tokens.
- **Main agent:** 277 calls, 5.47M input and 32.4K output tokens. The cache share is 0.21.
- **Faults:** 0 worker faults, 0 failed worker calls, 0 STM fallback records and 0 window overflows.
- **Provider errors:** one main-agent provider error on `sb-rt-11` was answered on a retry, so it is not a fault.
- **Other counts:** 8 deferred tool calls (the one-call-per-turn rule). Task 7 of `sb-id-14` ended `stopped` with its
  checks passing.

**Verdict: holds.** STM-only passed 34/34 tasks against the bar of 23. The references:

| Reading | Tasks |
| --- | --- |
| Rule a1c6df8d's validation | 23/34 |
| The screen's STM-only on these three sessions | 31/34 |
| The screen's STM-only rate overall | 333/384 = 0.87 |
| Rule aff9613b's validations (worker gpt-oss:20b) | 19/34 and 26/34 |

So the removal moved STM-only no lower than any earlier reading. Three sessions cannot show a gain: the earlier
readings on the same sessions spread from 23 to 31.
