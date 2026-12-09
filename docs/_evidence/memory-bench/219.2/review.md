# Plan 219.2 Task 1: phase review of the gate M-3 findings

Written 2026-12-01. This review checks each finding in `docs/_evidence/memory-bench/219/analysis.md` against the code at HEAD on `plan-219-rehearsal`, read-only. It holds counts, ids, hashes and `file:line` only. The offline bench runs that back § Task 23.1 used scripted models and made 0 model calls.

Path roots:
- `sys/` = `packages/memory/system/src/`
- `core/` = `packages/memory/core/src/`
- `mb/` = `scripts/memory-bench/`
- `ev/` = `docs/_evidence/memory-bench/`

## Summary

| Finding | Verdict | Task | Change to the task |
| --- | --- | --- | --- |
| LTM 2 worker output | confirmed | 2 | No Sleep worker. Detection exists in core; Rehearsal discards it. |
| LTM 3 probation | **refuted live**, confirmed offline | 3 | Live delivery happened (119 items). The "0" is a harness counter bug. Fix the readers first. |
| LTM 4 facts/decisions trust | counts confirmed, cause partly structural | 4 | No passed-outcome rule exists for any kind. Decisions are structurally unverifiable on the fixture. Needs an offline by-kind instrument. |
| LTM 5 grounding | partly refuted | 6 | Of 44 judged claims: 22 supported, 21 partial, 1 unsupported. The other 20 "unsupported" are lost panels (T6). |
| LTM 6 supersession | count confirmed, attribution wrong | 7 | Only 11 of 31 superseding notes are Rehearsal's. Key shadowing cannot be reused. |
| LTM 7 harm pairing | mechanism confirmed, size overstated | 5 | About 16 correction-like lines per seed, not 1. The count is per refused call, not per note. |
| LTM 8 durable skips | count confirmed, premise partly refuted | 8 | Closed-set reasons already exist and are enforced. The reason is discarded and not reported. |
| LTM 9 episodes | confirmed | 9 | `rehearsal.episodes` is off by default; the bench arms turn it on. Ranking lives in `ltm/scope/recall.ts` and `ltm/tools.ts`; the budget in `maintain.ts`. |
| LTM 10 cost | confirmed | 10, 23 | The lever is loop termination. No empty passes occurred. The LoCoMo cost is a harness effect (Task 23). |
| LTM 11 trajectories | counts confirmed, cause undetermined | 11 | The evidence cannot separate the causes. AMA feeds trajectories as user messages, not tool results. |
| LTM 12 recall loops | partly confirmed | 12 | No memo exists, but repeated recalls are not shown. The token cap was likely hit, not the turn cap. |
| LTM 13 session arm | confirmed | 16 | No offline reproduction is possible (it is model behaviour). |
| T1 route mix | confirmed | 14 | The "17-point route effect" rests on LTM 3's refuted premise. |
| T2 samples | confirmed | 15 | `power.mjs` computes only the MDD; prospective sizing is in `paired-sizing.mjs`. |
| T3 baselines | partly confirmed | 16 | `run.mjs` already has `full` / `full-truncated` for the QA runners. P has a product hash, not a revision. |
| T4 F4 | confirmed | 17 | `evidenceCounts` has no entity or term fields; replay must record them first. |
| T5 live safety | confirmed | 18 | — |
| T6 R3 | confirmed | 19 | `summarizeGroup` is shared with O3 and W5. One existing test pins the old rule. |
| T7 AMA | confirmed, one part partly | 20 | Judge agreement is already reported (`agree`, `judgeAgreement`). |
| T8 templated fixture | confirmed | 21 | The templates are in the shared `lifecycle/persona.mjs`; use an overlay. |
| T9 harness | mixed: 2 open, 1 already fixed, 6 workarounds | 13 | See the table in § T9. |
| T10 hygiene | confirmed, broader | 22 | `reflector` is retired too. These are report fields, outside the retired-names sweep. |
| T11 unrun arms | confirmed | 14 | — |
| T12 LoCoMo ingest | confirmed; the path exists | 23 | Write-side snapshots already support `full-r`. They are keyed per question. |
| Known-red baseline | 6 fails / 693 pass / 3 skip; probes STM 5/8, Rehearsal 12/12 | 23.1 | Root causes found for all. See § Task 23.1. |

No finding is refuted in full, so no task is dropped.

The task texts that cite `analysis.md`'s old homes (plan 223 Task 0.1, plan 219.1 Task 8.1, plan 222 Task 2.1's grounding gate) are stale. The other plans already point at 219.2. `analysis.md` is evidence and is left as written; this review supersedes its homes.

## Long-term memory findings

### LTM 2: a reasoning worker writes nothing at a small output budget (Task 2). Confirmed.

- **No worker sets an output size.**
  - `MemorySystemWorkerConfig` has only `model`, `instruction` and `thinkingLevel` (`sys/session/config.ts:96-106`).
  - `rehearsalPass` passes no provider options (`sys/session/flush.ts:278-300`).
  - `clientFor` returns `prism.models.client(ref ?? session.model)` (`sys/session/setup.ts:418-428`).
  - So the cap is the model ref's `maxTokens`. In the bench that was the route's 4,096 (`mb/run.mjs:406`; `owner-gate-m3.json` `smoke.findings`).
- **Detection exists but Rehearsal drops it.**
  - `runMemoryWorkerLoop` returns `endedAtOutputCap` (`core/worker.ts:194-200,304`).
  - STM retries with thinking off, then falls back as `output_cap` (`sys/session/workers/stm.ts:432-438`; tests `tool-round.test.ts:83,127`).
  - Rehearsal ignores it (`sys/session/workers/rehearsal.ts:691`). Its report then shows `modelCalls > 0` with nothing written, and every record `undecided` (`rehearsal.ts:707-740`).
- **No Sleep worker exists.** It is a no-op until plan 221 (`sys/session/config.ts:14`).
- **Plan 239's pattern** is in `resolveMemoryWorkerLimits` (`core/worker.ts:73`).
- **Offline reproduction (new):** a scripted Rehearsal turn that ends `max_output_tokens` with no call, mirroring `tool-round.test.ts:83`.
- **Surfaces:**
  - a new worker config key (`session/config.ts` schema and key list);
  - `RehearsalReport.outputCapped` (`sys/session/types.ts:201-232`; compat baseline `scripts/compat-baseline/arnilo__prism-memory-system.txt:146`);
  - `memory:session:status` (`sys/session/commands.ts:197-202`);
  - `mb/defaults.json` `observational.{worker,stm,rehearsal}`;
  - ledger row `om.worker-limits` (`mb/feature-ledger-features.mjs:1441`).
- **Not affected:** the removal golden, `216/preservation.json` and `210/slimmed/record.json`. The added `maxTokens` reaches worker requests only.

### LTM 3: probation never delivers (Task 3). Refuted for live runs; confirmed offline.

**The live "0" is a measurement bug.**
- `withTailContext` puts `source` and `itemIds` under `message.metadata.contextBlocks[]` (`core/tail-context.ts:22-29`).
- The lifecycle runner reads the top-level `message.metadata.source` (`mb/multi-session-live.mjs:457-463`), so `probationSessions` (`:642-643`) is always 0.
- The Rehearsal probe has the same reader (`mb/mechanism-probes/rehearsal.mjs:276-278`, counter `:846-851`).
- The work-outcome reports carry no probation counter at all.

**Probation did deliver live.**
- `via.probation` is written only by `probation.delivered` (`sys/ltm/index.ts:511`).
- That runs only on a fresh, non-empty block (`sys/ltm/context.ts:459-471`).
- Live `byChannel.probation` is 119 across 7 seeds, 8–29 per seed (`ev/memory-model/M-3/evidence.json` `beside.lifecycleArms.full-r.byChannel`).
- In the seed-1 smoke, `full-r-noprobation` verified 0 with 30 `contradicted`; `full-r` verified 5.

**Offline the claim holds.**
- `219/rehearsal-probes.json` `rehearsal.verified-share` has `byChannel` `{recalled: 420}`.
- The query is the whole opening user turn, cut to 2,000 characters (`sys/ltm/context.ts:459-466`, `sys/ltm/delivery/probation.ts:91`).
- The floor is `RECALL_NO_MATCH_CONFIDENCE = 0.34` (`sys/ltm/recall.ts:61`, `probation.ts:63`).
- Confidence is matched query terms over query terms (`core/lexical.ts:53-58`).
- Fixture opening turns carry 16–20 terms, so a note needs at least 6 matches; notes share 2–4.

**Plan errors.**
- `notes.byChannel.probation` counts notes offered to Rehearsal (`rehearsal.ts:146-148`), not deliveries. Count deliveries from `contextBlocks` or the ledger `via.probation` (`sys/session/setup.ts:190`).
- The query is built in `ltm/context.ts`.

**Reproduction:** the existing probe, plus a new unit test scoring the fixture's opening lines against a planted note. The existing unit tests (`sys/ltm/__tests__/reconsolidation.test.ts:405-476`) use matching queries.

**Surfaces:**
- ledger row `delivery.probation` (`mb/feature-ledger-features.mjs:883`): its cost text says one query;
- the main-agent tail bytes, only where delivery changes;
- run the removal golden test;
- re-record `219/rehearsal-probes.json`.

### LTM 4: facts and decisions rarely verify (Task 4). Counts confirmed; the plan's causal premise refuted.

- **Verification is kind-agnostic.** One use per session; verified at `verifyAfterSessions` (2) with `harmful == 0` (`sys/ltm/lifecycle/index.ts:76,241-276`).
- **Uses come from two places only:**
  - a model `strengthen`, refused when `harm.length > 0` (`rehearsal.ts:457-475`);
  - a citation auto-credited at episode end (`rehearsal.ts:697-705`; deferral `sys/ltm/index.ts:687,713-716`).
- **No rule credits procedures through a `passed` outcome.** `passed` (an entity substring, `rehearsal.ts:127,134`) only gets a shown-only note offered (`:137`). The plan's "the rule procedures already earn through" does not exist. The asymmetry: harm pairs by entity OR term overlap; `passed` pairs by entity only.
- **The fixture explains most of the gap** (`mb/lifecycle/persona.mjs:40-49,66-75`; `mb/fixtures/memory-model/multi-session/scenario.json`):
  - The procedure (folder convention) is used in every session.
  - Decision `cache` is recalled only at session 6, the session that corrects it (`mb/multi-session.mjs:56`). So 0/13 decisions is structural.
  - Fact `database` is needed at sessions 2 and 4. Session 4 carries the region correction, so it is likely harm-paired (LTM 7).
- **Cause separation:** the M-3 data cannot separate not-recalled / recalled-not-cited / cited-but-`contradicted`. `byChannel` and `notesDecisions` are not by kind, and the ledger verdict is `{id, decision}`.
- **Instrument (new):** on the offline fixture, per offered note and session, by kind, log:
  - exposure;
  - the `via` channel;
  - offered with `harm > 0`;
  - `passed > 0`;
  - strengthened or used.

  Task 4 decides its fix from that.
- **Plan error:** Rehearsal notes carry no key (`RehearsalNoteView`, `sys/ltm/rehearsal-write.ts:114-128`; `write_note` schema `rehearsal.ts:290-317`).
- **Surfaces:**
  - ledger row `lifecycle.verification` (`:527`);
  - `RehearsalNotesReport` (`sys/session/types.ts:243-254`) if a counter is added;
  - `REHEARSAL_NOTES_RULE` worker bytes. These are not in the removal golden.

### LTM 5: Rehearsal writes are partly faithful (Task 6). Partly refuted.

- `R3` detail: sampled 64, judged 44; labels supported 22, partially-supported 21, unsupported 21.
- A lost panel is labelled `unsupported, judged: false` (`mb/ontology-audit.mjs:259`), and partial labels come only from judged rows. So the judged split is **22 supported, 21 partial, 1 unsupported**, and 20 "unsupported" are unjudged.
- The over-generalisation reading rests on the 21 partial claims, which still warrants Task 6.
- The read is on an uncalibrated panel against whole transcripts (T6), so Task 6's planted-fixture proof is the real bar.
- **Surfaces:** the Rehearsal prompt bytes (not in the removal golden: the golden runs with the session tiers off, `sys/ltm/__tests__/removal-byte-identical.test.ts:84,137-138`); `REHEARSAL_REJECTIONS` (`rehearsal-write.ts:85`).

### LTM 6: supersession missed (Task 7). Count confirmed, attribution wrong.

- **The count:** 16/24 (hy4) + 11/18 (hy4f) = 27/42.
- **How it is measured** (`mb/multi-session-live.mjs:613-618`): any project note whose `supersedes` names a retired note and whose text holds the key. There is no writer filter.
- **Attribution:** Rehearsal `corrected` totals 11 (per seed 1,0,1,0,1,8,0) against 31 superseding notes. At least 20 came from the main agent's `memory.insert {supersedes}` (`sys/ltm/tools.ts:628`).
- **How Rehearsal supersedes:**
  - `write_note` has no `supersedes`, only `overrides` (`rehearsal.ts:290-316`).
  - It supersedes only through `correct` (`rehearsal.ts:478-555`).
  - `correct` is offered only for notes that `offerRehearsalNotes` puts forward (`:100-143`).
- **No code-side collision lookup.** `sys/ltm/create.ts:375-411` (planner `sys/ltm/consolidate.ts:38-53`) updates only on identical normalised text.
- **Key shadowing is not reusable here.** It is read-time and cross-scope only (`sys/ltm/scope/recall.ts:169-187`), and Rehearsal notes have no key. The reusable lookup is the consolidation candidate search (`create.ts:375-392`).
- **Offline:** probe `rehearsal.lifecycle` (`mb/mechanism-probes/rehearsal.mjs:883-915`) needs a variant where the old note is not cited. The fixture plants 6 per seed; 42 is the live total.
- **Surfaces:** `write_note` schema and `REHEARSAL_SYSTEM` bytes; a `collision` rejection. The removal golden is touched only if the check moves into `create.ts`.

### LTM 7: harm attribution too broad (Task 5). Mechanism confirmed, size overstated.

- **The code:**
  - `HARM_TERM_OVERLAP = 2` (`rehearsal.ts:78`).
  - Pairing: entity substring (cues and `appliesTo`, 3 or more characters) OR 2 or more shared `lexicalTerms` (`rehearsal.ts:125-135`).
  - Only function words are dropped (`core/lexical.ts:12-18`).
  - Without a use `entryId`, every record counts as later (`:123-124`).
- **Over-matching terms (seed-1 user lines):**
  - shares: `session` 0.58, `project` 0.53, `decision` 0.38, `use` 0.34, `region` 0.27;
  - "project" plus the project name alone reach 2, so any correction pairs with every note in that project.
- **Size:** seed 1 has about 16 correction-like lines, not 1. `contradicted` counts refused `strengthen` calls, not notes (`rehearsal.ts:464-466`); a refused note can be retried and recounted. Per seed it is 16–26, so the excess is about 5–10 per seed.
- **Decision record:** `{id, decision}` only (`sys/session/types.ts:256-260`, `flush.ts:316`), with no pairing reason.
- **Plan errors:**
  - Task 5's target "one correction per seed" is wrong. Use the planted pairs per seed, counted per note.
  - "Note's key" needs a new `write_note` field.
  - Leave core `STOPWORDS` alone (it moves recall and the golden); use a separate harm stoplist.
- **Offline:** `offerRehearsalNotes` is pure. Count pairs on fixture-shaped notes and records.
- **Surfaces:** `RehearsalNoteVerdict` / `RehearsalRecordedData` (compat row); `RehearsalOfferedNote` (exported). There is no ledger row for Rehearsal note judgement; add one.

### LTM 8: durable records skipped (Task 8). Count confirmed, premise partly refuted.

- **The count:** 107 = 10+15+25+15+17+17+8 (`rehearsal.ts:732`; summed at `mb/multi-session-live.mjs:674`).
- **What already exists:**
  - `skip` already requires a closed-set reason, `SKIP_REASONS = ephemeral | duplicate | already-known` (`rehearsal.ts:68`). The schema requires it (`:363-364`) and a bad one is refused (`:370-371`).
  - A skipped durable record is still protected from release (`rehearsal.ts:238-239`). It is lost only because the session ends.
- **The gap:** the reason is discarded (`rehearsal.ts:372`), there are no counts by reason, and `durableUndecided` (`:717-719`) is not summarised by the runner.
- **Plan errors:**
  - Task 8 renames or extends the codes and reports them.
  - It does not re-pin the removal golden. It re-pins the compat row `RehearsalReport` (`arnilo__prism-memory-system.txt:146`), `sys/session/__tests__/rehearsal.test.ts` and the scripted probe.
  - `seedMetrics.skipped` already means dispose timeouts (`multi-session-live.mjs:597-598`); pick another name.
  - The offline test proves the gate and the scripted path only, not the real model.

### LTM 9: episodes dominate (Task 9). Confirmed.

- **Counts:** 154/269 lifecycle writes; 37/66 work-outcome writes; 1 verified (seed 4).
- **Default:** `rehearsal.episodes` is off by default (`sys/session/config.ts:710`; `mb/defaults.json` `observational.rehearsal.episodes: false`). The bench arms turn it on (`mb/work-outcome/memory-arms.mjs:24`, `mb/multi-session-live.mjs:479`).
- **Ranking:**
  - In `memory.recall`, episodes rank like other kinds. The default is all kinds (`sys/ltm/tools.ts:102,904`), with only the scope and strength priors (`sys/ltm/scope/recall.ts:205-210`) and RRF (`tools.ts:935`).
  - Passive delivery already excludes episodes (`sys/ltm/types.ts:107`, `probation.ts:34`, `rules.ts:67`).
- **Capacity:**
  - Episodes share the regular budget; only `exchange` is split out (`sys/ltm/lifecycle/maintain.ts:236-241`).
  - Episodes are evictable (`capacity.ts:88-100`). The budget was never under pressure in M-3.
- **Files:** ranking is in `ltm/scope/recall.ts` and `ltm/tools.ts`; the budget in `ltm/lifecycle/maintain.ts`; config in `sys/ltm/config.ts:186,255,337`. `capacity.ts` is arithmetic only.
- **Surfaces:**
  - a capacity key: compat rows `MemoryFabricLifecycleConfig` / `ResolvedLifecycleConfig` (`:61,157`);
  - `mb/defaults.json` `fabric`;
  - ledger row `lifecycle.capacity-eviction` (`:563`);
  - the golden is unchanged (the LTM-only replay writes no episodes).

### LTM 10: cost (Task 10). Confirmed.

- **Work-outcome:** 187,672 vs 114,794 tokens per success (1.63×).
- **Lifecycle:** 4.99 (hy4) and 5.59 (hy4f) calls per pass, one pass per session.
- **The lever is loop termination:**
  - The core loop ends only on a turn with no tool calls, or at 16 turns / 128 calls (`core/worker.ts:27-29,304,338-340`).
  - STM uses `endAfterCleanTurn` (`stm.ts:430`); Rehearsal does not (`rehearsal.ts:691`).
- **No empty passes occurred.** `rehearse()` always calls the worker (`flush.ts:136-142`), so the `empty` rule is right but will not move the ~5.
- **Surfaces:**
  - `RehearsalReport.skipped` is `"timeout" | "error"`; adding `empty` touches compat row 146, `multi-session-live.mjs:687-689` and `mb/work-outcome/run.mjs:420`.
  - A core loop option changes `MemoryWorkerLoopOptions` (`packages/hosts/host-builder/data/api.json:4245`).
- **LoCoMo:** about 203–248 worker calls and 0.78–0.99M input tokens per question.
  - `P` is 28k (hy4) or 13.9k (hy4f), so the ratio is ≈35× on hy4 and ≈56× on hy4f.
  - The cause is the per-question re-ingest (`mb/replay.mjs:1339-1349,1453`): a harness effect, fixed by Task 23.
- **AMA:** STM also runs during answering (`mb/ama-bench/run.mjs:221-224`).

### LTM 11: trajectories (Task 11). Counts confirmed; cause undetermined.

- **Counts:** writes per episode are 2,2,2,0,3,3,4,3,1,3,0,1; 6 refused `invalid` (episodes 41, 32 and 7 once each; 162 three times). Attempts `-2` to `-11` repeat identical ingest numbers (reused checkpoints).
- **Why the cause cannot be decided:**
  - `rehearsalStats` (`mb/ama-bench/run.mjs:355-373`) drops `judged`, `retained` and the durable counts.
  - The `invalid` error text is not kept (`rehearsal.ts:281`).
  - `sys/ltm/rehearsal-write.ts:329` collapses every other `MemoryError` into `invalid`.
- **Candidates:**
  1. A non-ISO `cues.when` (`sys/ltm/types.ts:318-345`); hypothesis, likely for undated trajectories.
  2. Length or `appliesTo` checks (`sys/ltm/create.ts:197-208`).
  3. AMA feeds trajectories as **user messages, not tool results** (`mb/ama-bench/run.mjs:175-193,409-410`), so "STM's records of tool observations" does not apply.
  4. Chunks of about 3k tokens exceed `verbatimUserChars` 2,000 (`stm.ts:476`). STM folds an exchange into one event (`stm.ts:41-42`).
  5. Rehearsal's prompt rules out momentary state (`rehearsal.ts:46,66`).
- **What Task 11 does first:** instrument the run (the `invalid` cause, `judged` in `rehearsalStats`), then fix.
- **Surfaces:** STM and Rehearsal prompt bytes (not in the removal golden), and `RehearsalReport` (compat row 146).

### LTM 12: recall loops (Task 12). Partly confirmed.

- **Run-limit questions:** 3 per arm, all scored 0, with 307k–389k answer tokens.
- **No memo:** none in `memory.recall` (`sys/ltm/tools.ts:823-940`).
- **Repeated recalls are not shown:** the stored reports carry no tool names. One run-limit question has 14 exchanges (under `maxTurns` 16) at about 389k tokens against `maxInputTokens` 400k (`mb/ama-bench/run.mjs:51-57`). The token cap, not a loop, is the likelier stop.
- **Task 12 must first record tool names per run-limit question** in the AMA report. The guard still holds as a cost fix.
- **Feasibility:**
  - `ToolExecutionContext.runId` exists (`src/contracts-protocol.ts:639`), so no session import is needed.
  - The memo lives in the `createLongTermMemoryTools` closure (`tools.ts:286`), because definitions are rebuilt per call (`:279`).
- **Surfaces:** keep the `memory.recall` description and schema unchanged, or the removal golden, the 210 slimmed comparison and the 216 preservation chain all re-pin.

### LTM 13: the agent manages its own memory poorly (Task 16). Confirmed.

- **Arm:** `session` = `{ enabled, stm, rehearsal: false, ltm: { preset: "conversational", exchanges: false } }` (`mb/work-outcome/memory-arms.mjs:30`).
- **Counts:** 2,1,2,2,1,4,2 notes per persona over 42 sessions; W3 0.92.
- **The "weak tool use" reading is an inference:** no tool-attempt count exists.
- **AMA:** `session` is in `AMA_ARMS` (`mb/ama-bench/run.mjs:203-207`) but did not run.
- **Offline reproduction:** none (model behaviour).

## Test findings

### T1: route change mid-gate (Task 14). Confirmed.

- **No route check:**
  - `assertM3Paired` checks only that jobs differ by arm (`mb/rehearsal-gate.mjs:422-433`).
  - `m3WorkPair` uses the route as a label (`:696`; R2 `:915`; leave-one-out `:968-969`).
  - `m3QaPair` pools free and paid R6 items under one model label (`:733-750`).
  - `mergeLifecycle` pools seeds across routes (`:870-891`).
- **Preflight runs once** (`preflightM3`, `:623-652`):
  - The 400 "isn't included" is not a `permanentFailure` (`mb/campaign.mjs:269-276`).
  - It retries to `stalledJob` (`:248-256`); the campaign never halts.
- **The "17-point route effect" is unsupported.** It assumes `noprobation` equals `full-r` because probation never delivered, which LTM 3 refutes. The probation pair has a real arm effect too.
- **Plan error:** plan 219.1's amendment (`:515`) covers the probation pair only. The `tiered` pair is absent, and 219.1 `:111` still assumes `full-r-tiered` snapshots.
- **Tests to extend:** `gate_m3_arms_paired_on_identical_items` and `gate_m3_pairs_work_rows_and_qa_items_on_identical_ids` (`mb/rehearsal-gate.test.mjs:40,122`).

### T2: small samples (Task 15). Confirmed.

- **Sizes:**
  - R6: n=12 in 7 clusters, CI [0, 36.36].
  - W1: n=14, base 1/14.
  - R1: per-seed 0.18–0.31, pooled 27/115 against 0.2.
  - AMA: 12 episodes / 144 questions (`mb/rehearsal-gate.mjs:289,528`).
- **`mb/power.mjs` exists** (MDD only, `minDetectableDifference`). Prospective sizing is in `mb/paired-sizing.mjs`. R6, W1 and AMA have no power block (R1's is at `mb/memory-model-criteria.json:290-300`).
- **Re-pins:**
  - a criteria amendment;
  - the work-outcome draw (`mb/work-outcome/{draw,personas}.mjs`), which moves `work-outcome-criteria.json` `pins.partitionIdsHash` and `workOutcomeManifestPin`.

### T3: baselines (Task 16). Partly confirmed.

- **mem0:** exists only in Session-Bench (`mb/session-bench/arms/third-party.mjs:109,145,169,197`).
- **memory-file:** none.
- **full history:** `mb/run.mjs` already has `full` / `full-truncated` (`:868,1351-1354`), so LoCoMo and BEAM have it. Work-outcome, lifecycle and AMA do not.
- **`P` is today's preset**, not the pinned product:
  - `preset: "conversational"` in `memory-arms.mjs`; `M3_LOCOMO_CONFIGS.P = "fabric-x-tools"` (`rehearsal-gate.mjs:315`).
  - The criteria pin `baselines.P.productHash 867f…` with nothing enforcing it (`memory-model-criteria.json:126`).
  - `210/slimmed/record.json` `productPaths` names the deleted `packages/memory/fabric/src`, and P has no revision.
- **Plan errors:**
  - `baselines.json` is at `ev/memory-model/baselines.json`.
  - "Rebuild from its pinned revision" needs the commit whose fabric fingerprint is 867f… found first.
- **Test:** extend `baselines_om_before_and_p_resolve_to_recorded_revisions` (`mb/memory-model-criteria.test.mjs:266`).

### T4: F4 (Task 17). Confirmed.

- **Where things stand:**
  - `f4LegRow` / `f4Disposition` are at `mb/cleanup-campaign.mjs:1534-1575`.
  - The hint was dropped at `rehearsal-gate.mjs:178-185`; C-1 had it at `cleanup-campaign.mjs:271-277`.
  - The protocol text (`mb/cleanup-criteria.json:262-263`) names grouping, not the hint; the amendment reconciles both.
  - The `full-r` leg was not run (`M3_F4_NOT_RUN`, `:186-192`).
  - The Task 13 count is a stub, `{status: "unmeasured"}` (`:1002-1005`).
- **Shares:** BEAM-100K 7/38, LoCoMo 3/60, LongMemEval-M 3/49.
- **Plan error:** `evidenceCounts` (`mb/replay.mjs:2121-2131`) has no entity or term-set fields, so replay must record entity-overlap counts first.
- **Re-pins:** `f4_protocol_pinned_and_unchanged` (`rehearsal-gate.test.mjs:145`); the `cleanup-criteria.json` hash.

### T5: live safety leg (Task 18). Confirmed.

- `mb/safety/run.mjs` has the `offline` / `full` suites only (`:553-563`), with 0 model calls.
- `M3_R4_LIVE_RULE` (`rehearsal-gate.mjs:661-662`, applied `:928-941`) is a mapping onto work-outcome counters.
- The R4 row already names `live: ["plan-202-safety"]` (`memory-model-criteria.json:314`).
- **Plan error:** the test file is `mb/safety/safety.test.mjs`.

### T6: R3 (Task 19). Confirmed.

- **A lost panel counts as unsupported:**
  - A failed panel is `unsupported, judged: false, failed: true` (`mb/ontology-audit.mjs:259`).
  - `summarizeGroup` divides by `rows.length` (`:282-301`).
  - Uncited claims are pushed as unsupported (`mb/work-outcome/run.mjs:687-699`).
- **Claims are judged against whole transcripts:** `snapshotStore` cites `session:<id>` with the whole transcript (`work-outcome/run.mjs:336-400`, `:376-393`).
  - The ledger is readable before dispose (`sessionStore.list`, `:601`).
- **Shared code:** `summarizeGroup` also serves O3 (`ontology-audit.mjs:403`) and W5 (`work-outcome/run.mjs:701`). Task 19 scopes the change to R3, or amends both criteria.
- **Existing test pins the old rule:** `unresolved_citation_and_failed_panel_count_against_the_claim` (`mb/ontology-audit.test.mjs:138`).

### T7: AMA diagnostics (Task 20). Confirmed, one part partly.

- **Missing:** the question row records no recall ids or kinds (`mb/ama-bench/run.mjs:645-653`, `answerQuestion` `:436-460`), and `coverage` is `{}`.
- **Already present:** the score is the mean of two judges (`:648`), and agreement is reported (`agree`, `:650`; `judgeAgreement`, `:506-511`).
- **Plan error:** the test file is `mb/ama-bench/ama-bench.test.mjs`.

### T8: templated fixture (Task 21). Confirmed.

- **Where the templates are:** `` `${Correction|Remember} ${scope} ${kind} ${key} = ${value}` `` (`mb/lifecycle/persona.mjs:70`), shared with the lifecycle suite, and the overlay `scenario.json`. R1 = `verifiedShare` (`mb/multi-session-live.mjs:581,655,767`).
- **Plan gap:** the variant must not edit `persona.mjs`; it needs an overlay or expansion in `multi-session.mjs`.
- **Re-pins:** a new index and the criteria fixtures entry (`multi-session-lifecycle` 9600c271…, `memory-model-criteria.json:529`). Keep `criteria_amendment_13_hashes_the_m3_fixtures_only` (`:792`) green.

### T9: harness defects (Task 13). Mixed.

| Defect | State | Where |
| --- | --- | --- |
| work-outcome output cap 4,096 | fixed, M-3 only, no test | `mb/work-outcome/live.mjs:26,159,168` |
| lifecycle wall-time fence | fixed, no test | `mb/multi-session-live.mjs:49-57,491,539-540` |
| checkpoint hash lacks product hash | **open** for script runners (`run.mjs` is covered via `sourceRevision`, `run.mjs:779`; `campaign.mjs:1363,1401`) | `live.mjs:177-185`, `multi-session-live.mjs:149-165`, `ama-bench/run.mjs:564-583` |
| usage nested | workaround | campaign fallback `campaign.mjs:1454-1460`; shapes differ (`live.mjs:222` vs `multi-session-live.mjs:931`, `ama-bench/run.mjs:857,1080`); `pushResult` reads top-level `usageComplete` only (`campaign.mjs:1482`), a live bug |
| dead venv | environment only, no preflight | `campaign.mjs:1402`; fails late at `mb/judge.mjs:202-211` |
| AMA run limit retried | fixed, no test | `ama-bench/run.mjs:445-454` |
| simulator free-only | workaround (job flag) | `rehearsal-gate.mjs:245-249`; `live.mjs:166` default |
| loader preferred highest attempt | **already fixed**, no test | `loadM3Reports`, `rehearsal-gate.mjs:667-686` |
| no `--resume` across journals | **open** for `run.mjs` jobs (script runners' checkpoints already survive) | `campaign.mjs:1354-1359` |

More:
- **Paid flags** still come from job fields (`mb/work-outcome/argv.mjs:31-32`, `live.mjs:158,166,175`).
- **Usage limit:** lifecycle and AMA exit 5 on `QuotaExhausted` (`multi-session-live.mjs:63-65,231-233,942-956`; `ama-bench/run.mjs:295,932-943,1065-1088`). The campaign has its own regex (`campaign.mjs:130`, `haltOnQuotaWindow` `:1529-1534`), and `work-outcome/live.mjs` has none (exit 1).
- **Task 13 adds tests** for the fixed-but-untested rows (output cap, wall-time fence, AMA run limit, loader) and a venv preflight.

### T10: report hygiene (Task 22). Confirmed, broader.

- **Counters:** `calls.observer` / `reflector` / `dropper` and `workerUsage` (`mb/run.mjs:978-996`); `workerKind` (`mb/replay.mjs:786-794,835-837`). `consolidate` and `decider` look dead (`:842`).
- **`reflector` is retired too** (WM, plan 218.4).
- **`report.mjs` is not a fix site:** it prints only `usageComplete` (`:256`).
- **Outside the retired-names sweep:** these are report JSON fields, not exports, codes, flags or tool names.
- **Missing usage** is already reported (`run.mjs:1180-1183`; test `usage_less_exchanges_are_flagged_not_fatal`, `mb/run.test.mjs:133`): LoCoMo `full-r` 4 (paid) + 1 (free); lifecycle 1 (free).

### T11: unrun arms (Task 14). Confirmed.

- `M-3/evidence.json` `jobs` marks lifecycle `full-r-noprobation` and `full-r-tiered` `not-run`.
- Only seed-1 smoke reports exist.

### T12: shared LoCoMo ingest (Task 23). Confirmed; the path exists.

- **Per-question replay:** `ingestProductSessions(..., rehearse: fullR)` runs per question (`mb/replay.mjs:1814-1823`).
- **Write-side snapshots already support `full-r`:**
  - the store plus `REHEARSAL_ROUNDS_FILE` (`:1831-1840`, restore `:1467-1476`);
  - `localWrite` excludes `full-r` (`run.mjs:890`);
  - the M-3 job passes `writeSnapshot` (`rehearsal-gate.mjs:358`).
- **The gap is the key:** snapshots are keyed per question (`replay.mjs:1467,1832`; `run.mjs:1446`). Task 23 keys them per conversation and keeps the causal-cutoff check (`ingestion_respects_causal_cutoff`, `run.test.mjs:2368`).
- **Re-pin:** `FULL_R_REPLAY_VERSION` (`run.mjs:970`), which moves the `full-r` protocol hash and invalidates the cached M-3 LoCoMo answers.

## Task 23.1: the known-red bench baseline

Offline runs, 2026-12-01, 0 model calls:
- `env -u CLAUDECODE bun test --timeout=60000 scripts/memory-bench`: 702 tests in 65 files; **693 pass, 3 skip, 6 fail** (408 s).
- `mechanism-probes/run.mjs --only stm`: 5 works, 2 `wrong-effect`, 1 error.
- `--only rehearsal`: 12/12 works.
- `feature-ledger.mjs --check`: 22 problems.

Every red check is on the plan's list, every listed check is still red, and there are no new failures.

`run.mjs` ignores `--help` and runs every plan 210 group (offline, writes nothing). That run also showed non-`works` rows outside this task's acceptance, all on removed config (the probe side of ledger groups A/B):
- errors: `recall.supersession-hint`, `write.consolidate-model-decider`, `recall.state-wrapper`;
- `wrong-effect`: `write.consolidate-default`, `timeline`;
- `never-fires`: `lifecycle.widen-narrow`, `workers.linker`, `workers.evolution`, `write.keyword-enrichment`.

| Check | Failing at | Root cause | Fix |
| --- | --- | --- | --- |
| `stm.outcome`, `stm.habituation` (`wrong-effect`) | `mb/mechanism-probes/stm.mjs:519,624` | Plan 239 Task 9's stall fence `maxRepeatedToolRounds: 5` (`src/run-limits.ts:63`) cuts fixture turn t4 (8 identical polls). The probe's `RUN_LIMITS` (`stm.mjs:24`) does not lift it, and the probes check `h.failures`, not `h.runFailures`. | Add `maxRepeatedToolRounds: null`; require `h.runFailures.length === 0`. A patched scratch copy ran 8/8 correct. Re-record the 217 evidence (`stm.boundaries` now counts 8). |
| `stm.cost` (error) | `stm.mjs:396`, via the old kernel's `loader.ts:309` | b773c38f (plan 240 Task 8) bumped `requires: { api }` to 2 at `stm.mjs:434`. The package is loaded into the pinned pre-216 kernel (API 1). | Restore `api: 1` there (ran green in the scratch copy). Owner call: a missing `.cache` worktree is fail or skip (`stm.mjs:797`). |
| `replay_scores_scripted_worker_exactly` | `mb/worker-replay/worker-replay.test.mjs:147` vs `worker-replay/run.mjs:402-417`: `events` 366→540, `correction` `[30,12,12,6]`→`[30,12,24,12]` | Plan 218.5 Task 1 fix 1 (6c625ae9): STM records short user turns verbatim (`sys/session/workers/stm.ts:133-135`) | Score only worker-written records: skip `verbatim === true` in `score.mjs` (inferred to restore the frozen numbers). Re-recording would dilute precision. |
| `loca_run_is_not_cut_by_the_kernel_default_fence` | `mb/external/loca-bench/adapter.test.mjs:151` | Same stall fence. `adapter.mjs:312-321` lifts the counts but not `maxRepeatedToolRounds`. Live polling would be cut too. (Inferred: the test reports only the code.) | Set it at `adapter.mjs:312`. |
| `loca_pinned_checkout_and_seam_hold` | `adapter.test.mjs:261` → `mb/external/loca-bench/fetch.mjs:108-109` | Environment: an untracked `emails_export.json` (2026-11-17, the pilot date) in the pinned LOCA checkout under `~/.cache/prism/loca-bench/`. Most likely written by an upstream MCP server run from the checkout root (`seam.py:101`). | Delete it, and run the seam servers from a workspace directory outside the checkout. |
| Task 5 fixture git-archive (`task5-comparison.test.mjs`, 14 tests never load) | `mb/task5-comparison.test.mjs:53` → `mb/task5-comparison.mjs:719` | `TASK5_PRODUCT_PATHS` (`:51`) names the deleted `packages/memory/fabric/src`; red since c8d97b33 (2026-11-09) | Owner call: retire the closed plan 202 Task 5 harness, or pin its candidate to the last revision that still has fabric. |
| Feature ledger, 22 problems (`feature-ledger.test.mjs` dies at load, `:16`; throws at `mb/feature-ledger.mjs:376`) | `mb/feature-ledger-features.mjs` | Stale since 2026-11-07. See the groups below. | Mark A/B rows removed or `EXCLUDED` (cite plan 210 Task 7); add C rows; regenerate with `--out`. |

The 22 ledger problems by group:
- **A: 5 stale `defaultRef`s** (`:143,171,297,505,612`), keys removed in 37ee1a24 (plan 210 Task 7 / 216).
- **B: 12 rows naming removed config** (`:141,170,233,246,296,360,504,611,1738`); `passive` was dropped again in plan 219.
- **C: 5 new fields with no row:**
  - `fabric:tools.maxViewEntries` and `fabric:recall.window` (218.3);
  - `om:context.keepRecentTokens` (218.3/219);
  - `wiki:search.maxSearchHits` and `wiki:search.maxReadIds` (Phase 19).

**Release gate `ranges`:** the expected red (version bump), documented at plan 218.4 `:685` onwards (backlog P1 `:1214`), plan 219 `:798` and plan 219.2 Task 23.1. It was not run here.

## Public surfaces the plan touches, and what each change re-pins

| Task | Config keys | Report / type fields | Tool schemas, provider-visible bytes | Re-pins |
| --- | --- | --- | --- | --- |
| 2 | new worker output key (`stm`, `rehearsal`) | `RehearsalReport.outputCapped`, `memory:session:status` | worker request `maxTokens` | compat row 146; `defaults.json` `observational.*`; ledger `om.worker-limits`; README config rows |
| 3 | none | delivery counter (bench) | main-agent tail block (when delivery changes) | removal golden test re-run; ledger `delivery.probation` cost text; `219/rehearsal-probes.json` |
| 4 | none (unless a per-kind rule needs one) | by-kind instrument; possibly `RehearsalNotesReport` | possibly `REHEARSAL_NOTES_RULE` | ledger `lifecycle.verification`; compat row if a type changes |
| 5 | none | `RehearsalNoteVerdict`, `RehearsalRecordedData` pairing reason | `notesBlock` if the reason is shown | compat rows; new ledger row for note judgement |
| 6 | none | `rejected.ungrounded` | Rehearsal prompt | compat row 146; `rehearsal.test.ts`; probes. Not the removal golden. |
| 7 | none | `rejected.collision` | `write_note` schema, `REHEARSAL_SYSTEM` | compat row 146; the golden only if `create.ts` changes |
| 8 | none | skips by reason, `durableUndecided` | `skip` reason enum | compat row 146; `rehearsal.test.ts`; probe; `seedMetrics` |
| 9 | new capacity key | — | `memory.recall` ranking only (no schema change) | compat rows 61, 157; `defaults.json` `fabric`; ledger `lifecycle.capacity-eviction` |
| 10 | none | `skipped: "empty"` | none (or a core loop option) | compat row 146; `host-builder/data/api.json` if core changes; bench readers |
| 11 | none | `invalid` by cause | STM and Rehearsal prompts | compat row 146; `stm.test.ts`, `rehearsal.test.ts`; probes |
| 12 | none | recall output on a repeat only | none (keep the description) | none if the schema is unchanged |
| 13–23 | none (product) | bench report shapes | none | `memory-model-criteria.json`, `cleanup-criteria.json`, `work-outcome-criteria.json` amendments (owner); `baselines.json`; fixture hashes; `FULL_R_REPLAY_VERSION`; `M3_HARNESS_PATHS` harness hash; `f4_protocol_pinned_and_unchanged` |
| 23.1 | none | — | none | 217 STM probe evidence; `feature-ledger.json`; `worker-replay` scoring |

Changes to provider-visible `memory.*` tool bytes re-pin a chain in order:
1. `sys/ltm/__tests__/fixtures/removal-byte-identical.json` (`PRISM_UPDATE_REMOVAL_GOLDEN=1`);
2. `ev/210/slimmed/record.json`;
3. `ev/216/preservation.json`, which is then re-sealed.

As planned, no task needs that chain (Task 12 must keep the description unchanged). STM and Rehearsal prompt changes do not reach the golden, because it runs with the session tiers off.
