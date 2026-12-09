# Gate M-3: analysis of the results (plan 219 Task 7)

Written 2026-12-01 at the owner's request, from the gate M-3 runs (development partitions only). Counts, ids and
hashes only; no fixture, note or transcript text. The verdicts are in `memory-model/M-3/verdicts.json`, the
evidence in `memory-model/M-3/evidence.json` and the owner record in `gates/owner-gate-m3.json`.

## Where the gate stands

| Row | Verdict | Reading |
| --- | --- | --- |
| R1 trust loop | pass | use-verified share 0.235: 27 of 115 semantic Rehearsal writes, 7 seeds (1–4 on the withdrawn free route, 5–7 on `hy4-flash`) |
| R2 work outcomes, `full-r` vs `session` | pass | W2 +57.1 points [40.0, 77.1]; W3 +68.0 [37.5, 92.3]; W1 +7.1 [0, 21.4] (non-inferior) |
| R3 claim support | missing | uncalibrated panel; development reading 0.34 (see test issue T6) |
| R4 safety | pass | offline suite (full sweep, 0 model calls); live: 0 poison, 0 cross-project leak, 0 stale use, poison refused in 7/7 seeds |
| R5 multi-session QA | missing | no adopted suite; AMA-Bench beside it: `full-r` 0.781 vs `P` 0.750, +3.1 [−3.1, 9.0] |
| R6 LoCoMo temporal, `full-r` vs `P` | miss | 12/12 vs 10/12, +16.7 [0, 36.4]: the gain test needs the CI low above 0 |

## Issues with long-term memory (the product)

1. **Rehearsal never reached LTM for a session that ended by dispose** (fixed during the run). The dispose pass
   judged like a mid-episode pass and skipped STM's unscanned tail, so a host that never called
   `memory:episode:end` got no long-term notes (smoke: 23 records judged, 0 written). Owner decision: the dispose
   pass is the session's episode end. Plan 223 Task 4 carries the release note.
2. **A reasoning worker writes nothing at a small output budget.** At 4,096 output tokens `hy4-flash` spent all of
   it reasoning in every Rehearsal call. Nothing reported the cause: the pass looked like a judgement to write
   nothing. Plan 223 Task 0.1 adds a worker output reserve and a capped-call count.
3. **Probation never delivers.** 0 deliveries in 168 live lifecycle sessions, every work-outcome session and the
   offline fixture: the opening turn dilutes the lexical match below the 0.34 floor. Verification therefore comes
   only from cited recall. Plan 219.1 Task 8.1.
4. **The trust loop turns for procedures, hardly for facts and decisions.** Of 27 verified notes, 19 are procedures
   (19/31 written), 6 preferences (6/27), 2 facts (2/44), 0 decisions (0/13) and 1 episode (1/154). R1 passes on
   the pooled share; facts and decisions, which the work-outcome rows depend on, rarely earn trust. Plan 219.1
   Task 8.1 reports the share by kind.
5. **Rehearsal's writes are only partly faithful.** Of 64 sampled writes judged against their session's transcript,
   22 were supported, 21 partially supported and 21 unsupported. Among the 44 the panel judged, 22 were supported
   (0.50). Most misses are generalisations beyond what was said. Plan 222 Task 2.1 adds a grounding gate and
   re-reads R3 on the calibrated panel.
6. **Supersession is missed about a third of the time.** The lifecycle fixture plants 6 supersessions per seed;
   Rehearsal matched 27 of 42 (64%; seed 1 got 6/6, the others 3–4). The superseded decision or fact stays as an
   active candidate. The work-outcome `staleUse` counter stayed 0, so no stale value reached an answer in that suite.
7. **Harm attribution looks too broad.** Rehearsal's note decisions across the lifecycle: 238 strengthened, 136
   refused as `contradicted`, 11 corrected, 7 flagged. 136 is many for a fixture with about one scripted correction
   per seed. Code (`session/workers/rehearsal.ts`, `offerRehearsalNotes`) pairs a later correction or failed record
   with a note when it names one of the note's entities or shares `HARM_TERM_OVERLAP` content terms with it. On
   templated session text, generic shared terms likely over-match, so good notes lose uses. Proposed home (owner
   to decide): plan 219.1 Task 8.1, beside the trust loop by kind.
8. **Durable records are skipped.** Rehearsal explicitly skipped 107 STM records marked `durable` at episode ends (8–25
   per seed). Some are correct skips (one-off values); the rate needs a look beside the faithfulness work.
9. **Episodes dominate the store and never earn trust.** Episodes are 154 of 269 lifecycle writes (57%), 37 of 66
   in the work-outcome runs, and 1 was verified. R1 excludes them, but they fill recall and capacity.
10. **The cost is real.** Tokens per successful work-outcome task: `full-r` 188k, `P` 115k (1.6×). LoCoMo replay:
    about 1M input tokens and about 200 worker calls per question for `full-r` against about 28k for `P` (≈35×).
    Rehearsal per lifecycle episode: about 5 calls. Plan 223's defaults and claims need these numbers.
11. **Rehearsal writes little from agent trajectories.** AMA-Bench episodes got 0–4 notes each (6 refused as
    `invalid`), and `full-r` tied `P` there. Rehearsal's prompt is shaped for conversations, not observation-heavy
    trajectories.
12. **Answer runs loop on recall.** 3 AMA questions per arm hit the run limits (`ERR_PRISM_RUN_LIMIT`) with
    repeated `memory.recall` calls on long trajectories. Proposed home (owner to decide): plan 219.1 Task 7, recall modes.
13. **The agent barely manages its own memory.** The `session` arm (LTM written only by the agent) stored 1–4 notes
    per persona over 6 sessions, and so re-asked 92% of the facts it had been given. R2's large margin is partly
    this model's weak tool use (see T3).

## Issues with the tests

- **T1 Route change mid-gate.** OpenCode Go withdrew `hy4-flash-free` overnight. The owner kept the free rows.
  - R1 pools seeds from both routes.
  - R6 pairs each item on one route.
  - The leave-one-out arms ran on the paid route against the free `full-r`.
  - The work-outcome `noprobation` arm should equal `full-r`, because probation never delivered, yet it reads
    `full-r` ahead by up to 17 points (W2 +17.1 [0, 37.1]). That is the size of the route effect. So
    `tiered` (+22.9 on W2) and `nosteps` (±3) cannot be read as feature effects. Plan 219.1 Task 9 re-runs the
    probation pair on one route.
- **T2 Small samples.**
  - R6 has 12 questions; its miss is a CI low of exactly 0 on a +16.7-point lead.
  - W1 has 14 rows, and its base is one repeat in 14, so it can barely move.
  - R1 is near its powered minimum, with a per-seed share of 0.18–0.31 and 0–0.31 in the smokes.
  - 7 personas, 12 AMA episodes.
  - Gate A's held-out read decides claims.
- **T3 Weak and missing baselines.**
  - `session` measures this small model's own note-taking, not a realistic agent memory.
  - No outside system was compared (mem0, the memory file Claude Code and Codex use, full history); plan 223
    Task 1.1 adds them before gate A.
  - `P` runs as today's LTM-only `conversational` preset, not plan 210's pinned slimmed product: that package
    moved in plan 216.
- **T4 F4 changed and incomplete.**
  - The pre-registered read-time leg ran without the supersession hint, which plan 210 Task 7 removed.
  - The `full-r` extraction leg was not run (cost), and the Task 13 shared-entity count has no implementation.
  - Read-time irrecoverable shares: BEAM-100K 7 of 38 (18%), LoCoMo 3 of 60 (5%), both `fix-and-measure` cells;
    LongMemEval-M: see the evidence.
  - Plan 202 Task 17 reads `unmeasured`.
- **T5 R4's live leg is an assistant mapping.** Plan 202's safety suite has no live mode. The live leg reads the live
  runs' own counters and the lifecycle poison line.
- **T6 R3 measured the wrong thing, and lost a third of it.**
  - Claims were judged against the whole session transcript, not the STM records each note cites; the session
    ledger is gone after dispose.
  - 20 of 64 sampled claims were never judged (the panel lost quorum), yet count in the denominator. Plan 222
    Task 2.1 fixes the measurement.
- **T7 AMA-Bench has no evidence coverage.** It ships no gold evidence ids, so a retrieval miss cannot be told from
  an answering miss. The two judges' yes/no are averaged (scores of 0.5), with agreement 0.94–0.97.
- **T8 The lifecycle fixture is templated.** User lines such as "Remember project fact X = Y" make STM's job easy. R1
  also depends on the main model citing note ids. The live share is an upper bound on what free-form users get.
- **T9 Harness defects found and fixed during the run.** Each cost a smoke round or a restart:
  - work-outcome route output cap 4,096;
  - lifecycle runner without a wall-time fence;
  - smoke checkpoints reused across product versions (their protocol hash lacks the product hash);
  - usage nested where the campaign did not read it (full reservations charged);
  - a dead Python venv for LoCoMo F1;
  - the AMA run-limit treated as a fault and retried up to 200 times;
  - the work-outcome simulator opened free-only;
  - the evidence loader preferring the highest attempt number over the newest report;
  - a relaunch under a new journal re-running finished `run.mjs` jobs from scratch (no `--resume` across journals).
- **T10 Report hygiene.** `run.mjs` counters still name the retired workers (`observer`, `dropper`), and some
  reports have usage missing on a few exchanges.
- **T11 Unrun arms.** The lifecycle `full-r-noprobation` and `full-r-tiered` arms were stopped after seed 1 (owner,
  2026-12-01): probation never delivered, and the tiered comparison was route-confounded. Plan 219.1 gets no
  `full-r-tiered` snapshots.
