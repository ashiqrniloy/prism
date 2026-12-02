# Task 23: a shared LoCoMo ingest for worker arms

Executed 2026-12-02, before Task 17 (owner's order: Task 17 depends on it). Zero live model calls.

| Check | Offline result |
| --- | --- |
| Snapshot key | `full-r` keys write-side snapshots `conversation-<sha256 of the causal history>` (`writeSideSnapshotKey`). This is the hash the ingest proof already uses as `sourceHash`. Every other arm keeps `encodeURIComponent(question.id)`. |
| One ingest per history | A `full-r` producer restores an existing conversation snapshot instead of re-encoding it. A second question in flight on the same snapshot path waits for the first one's ingest (an in-process lock that every exit path releases). A restored row carries `ingest.restored` and `ingest.sharedIngest`. |
| Causal cutoff kept | A question whose date hides a later session hashes to its own key and gets its own ingest. `ingestion_respects_causal_cutoff` stays green. |
| Answers match a per-question replay | `full_r_shared_ingest_matches_per_question_replay` uses 4 questions on one scripted conversation, 3 with the full history and 1 with an earlier cutoff, at concurrency 2. Answer, `correct`, `evidenceAllRequired`, `evidenceCounts`, the Rehearsal tally and Rehearsal note evidence are identical to a per-question replay. |
| Ingest cost | STM and Rehearsal calls, net of the answers' own: 22 per question (3 × 6 + 4) and 10 shared (6 + 4). 2 snapshot directories. A relaunch restores all 4. A `--seed-snapshot` read side finds the conversation keys. |
| Protocol | `FULL_R_REPLAY_VERSION` 1 → 2, so gate M-3's cached `full-r` LoCoMo answers do not resume into the new protocol. `campaign.mjs` needed no change: it passes the producer directory, and the runner keys inside it. |

On LoCoMo dev the shared ingest is 9 histories for 60 questions. The `hy4-flash` ingest cost is $1.71 list, against
$11.39 per question (`f4FullRLegCost`, Task 17).

Not covered: `mem0` and `memory-file` still take no write-side snapshot and re-ingest per question. Their guard message
no longer names this task (backlog).
