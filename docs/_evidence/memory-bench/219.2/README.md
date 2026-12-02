# Plan 219.2 evidence: gate M-3 fixes, proved offline

Written 2026-12-02. Plan 219.2 fixes the long-term memory defects and test-harness faults found by gate M-3 (`../219/analysis.md`). Every fix is proved offline with scripted models: 0 live or paid calls. Files hold counts, ids and hashes only.

## The before/after report (Task 24)

`offline.json` (built by `scripts/memory-bench/offline-fixes.mjs`) reads two probe reports:

- `rehearsal-probes-templated.json`: plan 219 Task 6's lifecycle fixture.
- `rehearsal-probes-paraphrased.json`: Task 21's paraphrased variant.

Both runs cover 7 seeds and 168 sessions, and all 15 Rehearsal probes read `works` on each fixture.

| Fix | Measure | Templated before | Templated after | Paraphrased after |
| --- | --- | ---: | ---: | ---: |
| Task 3 | probation reach (sessions / notes) | 0 / 0 | 98 / 119 | 98 / 119 |
| Task 4 | decisions exposed / verified | 0 / 0 | 0 / 0 | 21 / 21 |
| Task 4 | facts exposed / verified | 42 / 42 | 42 / 42 | 42 / 42 |
| Task 4 | use-verified share | 0.5 | 0.5 | 0.636 |
| Task 5 | harmed offered notes vs 63 planted pairs | 147 | 63 | 63 |
| Task 5 | `contradicted` | 0 | 0 | 0 |
| Task 6 | ungrounded writes refused / stored | none (no check) | 7 / 0 | 7 / 0 |
| Task 7 | planted supersessions matched (uncited control) | 0 / 42 | 42 / 42 | 42 / 42 |
| Task 8 | durable skips `one_off` / undecided | none (no reasons) | 0 / 0 | 0 / 0 |
| Task 9 | episode share of offered notes | 0.25 | 0.25 | 0.227 |
| Task 10 | Rehearsal calls per episode (target ≤ 3) | 2.08 | 2.08 | 2.08 |

### Where the before values come from

- **Plan 219's report and the earlier task reports.** Task 3's before is plan 219's `../219/rehearsal-probes.json`. Task 4's by-kind instrument arrived with Task 4, so its first reading (`task4-rehearsal-probes.json`) is the before.
- **Task 7.** The before is Task 7's own control run with collision refusals off.
- **Task 10.** The before is in `task10-rehearsal-cost.md`.
- **Tasks 6 and 8.** These have no fixture before: the probe arrived with the fix. `offline.json` names the regression tests that fail without each fix.
- **The paraphrased variant.** It was built by Task 21, after the fixes, so it has no before.

### Why a count stays the same or changes

- **Tasks 4 and 21 (decisions).** On the templated fixture, the `cache` decision is recalled only in the session that corrects it, so decisions cannot be exposed (0 / 0). The paraphrased variant adds Task 4's beat: the superseding decision is used in sessions 7 and 8. It is then exposed and verifies in every seed (21 / 21), which lifts the overall share from 0.5 to 0.636.
- **Task 9.** The episode share does not move on the templated fixture. The tie rule and the separate episode capacity are proved on their own fixture (`task9-episode-recall-and-capacity.md`).
- **Task 10.** The lifecycle script already stops after one productive round, so calls per episode stay at 2.08. The empty-end and repeated-round savings are proved by focused tests (`task10-rehearsal-cost.md`).
- **Task 5.** `contradicted` is 0 by script: the scripted Rehearsal never strengthens a harmed note. Counting per note is proved in the unit test.

Two fixes are reported beside the table, each on its own fixture:

- **Task 11 (`task11-trajectories.md`).** The two planted state changes stored as facts went from 0 to 2.
- **Task 12 (`task12-recall-loop.md`).** A repeated recall makes 0 store queries, and the third distinct empty search advises answering.

## Other files

- `review.md`: the Task 1 phase review.
- `task2` to `task23` files: each task's own evidence. `task15-powered-sizing.*` (sizes) and `task18-safety-live*` (the live safety leg, scripted) feed the criteria amendments.
- `../219/rehearsal-probes.json` stays as plan 219's record.

## Rebuild

```sh
timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal --out docs/_evidence/memory-bench/219.2/rehearsal-probes-templated.json
timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal --variant paraphrased --out docs/_evidence/memory-bench/219.2/rehearsal-probes-paraphrased.json
timeout 60 bun scripts/memory-bench/offline-fixes.mjs --out
```
