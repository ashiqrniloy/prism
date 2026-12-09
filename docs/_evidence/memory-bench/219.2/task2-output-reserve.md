# Plan 219.2 Task 2: worker output reserve, and visible capped calls (LTM 2)

Written 2026-12-01. Offline only: scripted providers, 0 model calls. Counts and ids only.

## Before / after

The new tests were run against the tree with the source change reversed (tests kept), then with it applied.

| Test (`packages/memory/system/src/session/__tests__/rehearsal.test.ts`) | Before | After |
| --- | --- | --- |
| `worker_requests_output_reserve_within_model_limit` | fail: STM and Rehearsal requests carry no `maxTokens` (the model ref's own value, 4,096 on the gate M-3 route) | pass: 16,384; 8,000 (declared on the model object); 6,000 (described by the provider for `mock/limited`); 4,096 ref value replaced by 16,384; main-agent request untouched |
| `host_value_caps_the_reserve` | fail | pass: host 2,048 and 40,000 both honoured; the declared 6,000 still bounds 40,000; `outputTokens: 0` refused |
| `capped_worker_call_counted_and_falls_back` | fail: one call, no retry, report has no `outputCapped`, no `skipped` (reads as a pass that judged nothing) | pass: calls at `low` then `none`; `outputCapped: 2`, `skipped: "output_cap"`, 0 released, 2 retained; a retry that judges reports `outputCapped: 1` and no `skipped`; ledger fold sums 3 |
| `commands_and_service_run_passes_and_writes_are_ltm_candidates` (status assertion added) | fail: no `outputCapped` in `memory:session:status` | pass: `{ stmFallbackRecords: 0, rehearsalCalls: 0 }` |

## Unchanged checks

- `bun test packages/memory`: 800 pass, 0 fail.
- `bun test --timeout=60000 scripts/memory-bench`: 693 pass, 3 skip, 6 fail: the known six of Task 23.1, no new failure.
- Mechanism probes (scripted): Rehearsal 12 of 12 works; STM 5 of 8 works (the known `stm.outcome`, `stm.habituation`, `stm.cost`).
- Feature ledger: the same 22 known problems; none names `outputTokens` or `om.worker-limits`.
- Removal golden, `216/preservation.json`, `210/slimmed/record.json`: not touched (the session tiers are off there; `maxTokens` reaches worker requests only).
