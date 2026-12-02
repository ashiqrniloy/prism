# Plan 219.2 Task 3: probation that reaches the agent (LTM 3)

Written 2026-12-01. Offline only: scripted providers, 0 model calls. Counts and ids only.

## What was wrong

- **The readers (live and offline).** `withTailContext` carries a tail block's `source` and `itemIds` under `message.metadata.contextBlocks[]`. The lifecycle runner (`multi-session-live.mjs`) and the Rehearsal probe (`mechanism-probes/rehearsal.mjs`) read the top-level `message.metadata.source`, so every probation delivery counted 0. That is the gate M-3 "0" (Task 1 review). A prefix block (for example `fabric-rules`) does carry its source on its own message, so the fixed reader, `requestContextBlocks`, reads both places.
- **The query (offline).** The probation query was the whole opening line. On the lifecycle fixture that line has 16 to 20 lexical terms, and a Rehearsal note shares 1 to 4 of them. Confidence is matched terms over query terms, so no note cleared the 0.34 floor. Offline, probation delivered to no session.
- **A harness defect that the fix exposed.** The fabric tail is appended after every message, so on a tool round the request's last message is the probation block, not the tool result. The scripted main model (the Rehearsal probe and the offline `multi-session-live` route) read `messages.at(-1).role === "tool"` to tell a tool round from a new turn. With probation in the tail it restarted its recall script on every round, and each delivering session's first turn failed at the turn cap (`t0: failed`). The new `mainTurn` reads the last message that is not a tail block.

## The fix

`ltm/delivery/probation.ts`, `probationCueGroups`:
- **Cues, in order:** keys (backticked spans, `key=` names, the items of a colon list), then paths (the file name, then its directories), then entities (capitalised words inside a sentence, identifiers with digits, `-`, `_` or inner capitals).
- **Fallback:** with no cue, the longest content words of at least 4 characters.
- **Groups:** distinct lexical terms, two per group (one shared term scores 1/2, above the floor; three would score 0.33), at most 3 groups. Each group gets one recall (`PROBATION_QUERY_TOP_K` 8, archive off).
- **Delivery:** a hit is eligible on its own group's confidence. The groups' eligible hits are taken in turn by rank.
- **Unchanged:** `maxNotes`, `budgetTokens`, eligibility, the untrusted envelope and tail-only placement.

On the fixture's opening line (`Project alpha, session 2. Read src/index.ts. Write a TypeScript module … with fields: region, database, folder, manager, commit.`), the groups are `region database`, `folder manager` and `commit index`.

## Before / after

### Unit tests (`packages/memory/system/src/__tests__/reconsolidation.test.ts`)

These were run with the whole-line query put back (tests kept), then with the fix.

| Test | Before | After |
| --- | --- | --- |
| `probation_queries_cue_groups_not_the_whole_turn` | fail: one whole-line query; the planted `region = eu-west-1` candidate scores 1/20 and is not delivered | pass: 3 queries (`region database`, `folder manager`, `commit index`); the candidate is delivered |
| `probation_bounds_and_envelope_unchanged` | fail: nothing delivered | pass: 2 notes, one from each of two groups; untrusted envelope; `(unverified fact)`; flagged and verified notes excluded; tail only; within budget; once per session |

### Scripted lifecycle fixture (7 seeds, 168 sessions)

| Measure | Before (`219/rehearsal-probes.json`) | After (`task3-rehearsal-probes.json`) |
| --- | --- | --- |
| Sessions with a probation block (`rehearsal.use-verified` `probationDelivered`) | 0 | 98 (14 in every seed) |
| Notes offered to Rehearsal by the probation channel (`byChannel.probation`) | 0 | 119 |
| Rehearsal probes `works` | 12 of 12 | 12 of 12 |
| Other probe counts | — | unchanged (every count of the other 11 probes, and the rest of `rehearsal.use-verified`: 154 notes, 77 verified, share 0.5, `recalled` 420) |

Before the `mainTurn` fix, the same run showed 3 probes off `works`:
- `rehearsal.preference`: no-effect, because the first reader dropped the prefix block's source.
- `rehearsal.episodes`: wrong-effect, from the failed turns.
- `rehearsal.lifecycle`: wrong-effect, from the failed turns.

Both causes were harness defects, and both are fixed. The probe results are not re-recorded in `219/`. That file stays as plan 219's record and is the "before" here.

### Offline lifecycle job (`multi-session-live.mjs --offline --seeds 1,…,7`, dev partition)

| Arm | `summary.probation` | Failures | Verified / semantic writes |
| --- | --- | --- | --- |
| `full-r` | 98 sessions, 119 notes (every seed: 14 sessions, 17 notes) | 0 | 77 / 154 |
| `full-r-noprobation` | 0, 0 | 0 | 77 / 154 |

Before the fix, the reader counted 0 for both arms. Offline, the scripted main model's verification does not depend on probation: it cites what it recalls either way, so verified is equal across the arms. The arms' live difference is a model-behaviour question for the next gate.

### Work-outcome runner

`work-outcome/run.mjs` now reports `persona.probation { sessionsDelivered, notesDelivered }` on Rehearsal arms. Its observer reads the same `contextBlocks` places. There was no probation counter before.

## Unchanged checks

- `bun test packages/memory`: 0 fail. This includes the removal golden: the presets run no Rehearsal, so no candidate is eligible and the provider bytes are unchanged.
- `bun test --timeout=1300000 scripts/memory-bench`: 695 pass, 3 skip, 6 fail. These are the known six of Task 23.1. The 2 new passes are this task's tests.
- `bun run typecheck` green.
- Release gate: only the expected `ranges` line. No export moved, so there is no baseline diff.
- Feature ledger: the same 22 known problems.
