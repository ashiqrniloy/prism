# Plan 219.2 Task 4: the trust loop for facts and decisions (LTM 4)

Written 2026-12-01. Offline only: scripted providers, 0 model calls. Counts and ids only.

## The question

Gate M-3 verified 19 of 31 procedures but 2 of 44 facts and 0 of 13 decisions. Task 1 found:
- verification is kind-agnostic, and no rule credits any kind through a `passed` outcome;
- the M-3 data cannot tell the three causes apart: not recalled, recalled but not cited, or cited but refused as `contradicted`.

So step one was an instrument by kind.

## The instrument

There are two levels.

**Product (`RehearsalNotesReport.byKind`, every live run from now on).** Per note kind, a pass reports its offered notes as `{ offered, cited, passed, harmed, used, contradicted }`:
- `cited`: the agent cited it;
- `passed`: a passed outcome after its use names its entities;
- `harmed`: a correction or a failed outcome followed its use;
- `used`: strengthened, or used by citation or by outcome;
- `contradicted`: refused strengthen calls.

A note never recalled is never offered, so exposure is read on the bench side.

**Bench (`verifiedByKind` in `multi-session-live.mjs`; the Rehearsal probe `rehearsal.use-verified`).** Per kind, Rehearsal's semantic notes are counted as `{ writes, verified, retired, exposed, exposedVerified }`:
- **exposed:** the main model was shown the note in at least `verifyAfterSessions` (2) sessions after the one that wrote it;
- **retired:** a note a correction retired, which is never counted as exposed, because retiring it was the right outcome.

The lifecycle runner also sums the product `byKind` into `notesByKind` per seed and per job.

## Offline measurement (scripted lifecycle fixture, 7 seeds, 168 sessions)

`task4-rehearsal-probes.json`, probe `rehearsal.use-verified`:

| Kind | Writes | Verified | Retired by a correction | Exposed | Exposed and verified | Seeds where every exposed note verified |
| --- | --- | --- | --- | --- | --- | --- |
| fact | 63 | 42 | 21 | 42 | 42 | 7 of 7 |
| preference | 14 | 14 | 0 | 14 | 14 | 7 of 7 |
| procedure | 35 | 21 | 0 | 21 | 21 | 7 of 7 |
| decision | 42 | 0 | 21 | **0** | 0 | not exposed |

Offered notes by kind (product `byKind`, summed over passes):

| Kind | Offered | Cited | Passed | Harmed | Used | Contradicted |
| --- | --- | --- | --- | --- | --- | --- |
| fact | 126 | 126 | 0 | 21 | 105 | 0 |
| preference | 112 | 112 | 0 | 0 | 112 | 0 |
| procedure | 56 | 56 | 0 | 0 | 56 | 0 |
| decision | 21 | 21 | 0 | 21 | 0 | 0 |
| episode | 105 | 105 | 0 | 105 | 0 | 0 |

Reading:
- **Facts are not the offline problem.** Every fact the fixture uses in two later sessions verifies, in every seed. The 21 unverified facts are the region notes the session-4 correction retired.
- **Decisions are structural: not exposed, as Task 1 found.**
  - The fixture recalls `cache` only at session 6, the session that corrects it. Those 21 offers are all harmed and corrected, and all 21 old decisions are retired.
  - The 21 superseding decisions are never recalled again.
  - No rule change can verify a note the fixture never uses. Per Task 1, the rule is not loosened.
  - The fixture is not changed either: its hash is frozen in `memory-model-criteria.json` (`fixtures.index` `multi-session-lifecycle`), and a change needs a criteria amendment. Task 21's natural-language fixture is amended to recall a decision after its supersession.
- **The scripted STM records no `passed` outcomes**, so `passed` is 0 offline. Use by outcome is proved by unit test, not on this fixture.

## Live reading (gate M-3, `219/runs/run-219-m3-219-m3.hy4.multi-session-lifecycle.full-r.json`, per seed)

The 4 hy4 live seeds offered 57 to 60 notes per seed by the `shown` channel. A shown-only note is offered only with a paired passed outcome or harm, and live passed pairing is by entity only. The seeds also show 16 to 20 `contradicted` refusals per seed against 21 to 44 strengthened.

The M-3 report has no by-kind split of these counts, so which kinds lost uses there cannot be attributed. The two live levers are:
- harm over-pairing, which refuses strengthens (LTM 7, Task 5);
- notes used without a citation or a strengthen, which earned no use (fixed here: use by outcome).

The next gate reads both from `notesByKind`.

## The fix

`session/workers/rehearsal.ts`:
- At an episode end or on dispose, a candidate no decision covered counts as the session's use when it was cited **or a `passed` outcome after its use names one of its cue entities or `appliesTo` paths**, unless harm followed. Before this task, only a citation counted.
- One rule for every kind; one use per session per note (the lifecycle's `lastSession` dedupe).
- `usedByCitation` now counts cited uses only. The new `usedByOutcome` (absent when 0) counts the rest.
- Pairing is unchanged: entity substring, as `offerRehearsalNotes` already paired `passed`. Task 5 changes the harm side.

## Before / after

| Check | Without the fix | With the fix |
| --- | --- | --- |
| `fact_used_by_passed_outcome_counts_once_per_session` | fail: the shown fact with two passed outcomes gets verdict `none`, `useSessions` undefined | pass: one use per session (2 outcomes → 1 use; a second pass in the same session adds none), verified after the second session; the harmed fact gets none; a non-episode-end pass leaves it; a decision verifies the same way |
| `verified_share_reported_by_kind` | no by-kind field | pass: per seed and summed; writes and verified sum to the pooled R1 counts |
| Rehearsal probes | 12 of 12 `works` | 12 of 12 `works`; every pre-existing count is identical to `task3-rehearsal-probes.json` (77/154 verified, 273 strengthened, 63 corrected, 420 recalled, 119 probation) |

The offline counts do not move because the scripted fixture has no `passed` outcome. The by-kind table above was measured identically before and after the product change.
