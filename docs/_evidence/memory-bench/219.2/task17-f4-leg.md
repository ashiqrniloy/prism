# Task 17: a complete F4 leg

Executed 2026-12-02. Zero live model calls. Owner decision `f4LegAmended` (2026-12-02) is memory-model criteria
amendment 15: `74f1e8f7…` → `85a27c78…`. Closed plan 210's `cleanup-criteria.json` stays at `ee1a7b58…`.

## Owner decision

- **Suites:** `beam-100k/dev` and `locomo/dev`. `longmemeval-m` leaves the leg as it left every row
  (`qaSuitesRemoved`). With it, `f4Disposition` could only read `unmeasured`.
- **Read-time arm:** gather + expansion + card excerpt (query) + grouping.
  - "Grouping" is the recall grouping the product always runs (`groupRecallHits`, `ltm/recall.ts`).
  - C-1's `supersessionHint=keyed-only` control left with `recall.supersession-hint` (plan 210 Task 7).
  - This reconciles the cleanup criteria's protocol text ("grouping") with the hint's removal.
- **`full-r` leg:** plan 219's product on the QA replay, against the same oracle, on Task 23's shared
  per-conversation ingest.
- **Unchanged:** the rule, the 5% thresholds, the attribution conditions, the abilities, and the Task 13 condition.
- **Status:** approved at the cost below.

## Cost, reported before approval

`f4FullRLegCost` scales gate M-3's LoCoMo `full-r` worker usage per history token to each suite's dev histories:
42.4 input and 26.1 output tokens per history token, 64% of input cached, 8.8 worker calls per session. The basis is 6
questions and 131,358 history tokens. The figures are ingest only, on `hy4-flash`:

| Suite | Questions | Histories | Shared: calls, list (allowance) | Per question: list |
| --- | ---: | ---: | --- | --- |
| LoCoMo dev | 60 | 9 | 2,285 calls, $1.71 ($1.03) | $11.39 |
| BEAM-100K dev | 40 | 18 | 30,865 calls, $23.13 ($13.88) | $50.06 |
| LongMemEval-M dev (dropped) | 50 | 50 | 656,381 calls, $491.92 ($295.15) | $491.92 |

History sizes come from the pinned datasets: message characters / 4, one entry per distinct causal history. Counts only.

## Task 13 shared-entity count

`evidenceCounts.sharedEntity` (`entity-overlap.mjs`, version 1) holds counts only:

- `goldRounds` and `hitRounds`.
- `goldMissed`.
- `goldMissedNotInQuery`: gold rounds not recalled that share no `lexicalTerms` term with the query.
- `goldMissedSharedEntityNotInQuery`: of those, rounds that share an entity with a recalled round.

An entity follows the probation cue rule: a capitalised word inside a sentence, or an identifier. Entities on more than
half of the history's rounds, such as speaker names, are dropped. `task13SharedEntityRow` reads the share of a suite x
model's failures carrying the residual:

- 5% or more: `reconsider` (owner gate on typed links).
- Below 5%: `stays-closed`.
- A failure without the counts: `unmeasured`.

Held-out partitions are refused.

Gate M-3's evidence now builds through `f4LegEvidence` with `M3_F4_NOT_RUN`. Its reports predate the counts, so Task 13
reads `unmeasured` there, as before, now with the reason "incomplete attribution" or "leg incomplete".

## Tests

| Test | What it proves |
| --- | --- |
| `task13_shared_entity_count_from_counts_only` | Query-term misses, speaker-name links and found gold are not counted. The residual is counted, and the function returns numbers only. The gate row reads 1 of 4 failures (25%) as `reconsider`, 0 as `stays-closed` and missing counts as `unmeasured`, and refuses `heldout-a`. |
| `f4_full_r_leg_uses_shared_ingest` | `f4LegJobs` gives the `full-r` job the worker and a snapshot directory, and the other arms neither. Two questions on one conversation write 1 snapshot, and the second restores it. |
| `f4_leg_evidence_reads_both_paths_and_task13` | Both paths and both Task 13 readings resolve on two suites. A missing `full-r` report keeps only that path `unmeasured`. |
| `f4_protocol_pinned_and_unchanged` (re-pinned) | M-3's table is unchanged. The next leg's suites, arms and read-time controls match the owner decision, with no supersession-hint control. |
| `criteria_amendment_15_records_the_f4_leg_owner_decision` | Amendment 15's `previousHash` chain holds. No row, gate, arm or fixture moved. The recorded cost equals `f4FullRLegCost()`. The cleanup criteria hash is unchanged. |
