# Plan 221 evidence: Sleep

Written 2026-12-19. Plan 221 adds Sleep, the offline consolidation pass over long-term memory. Sleep runs six jobs:
`forget`, `conflicts`, `semanticize`, `procedures`, `triggers` and `skills`. Gate M-5 (Task 7) measured it live. Files
here hold counts, ids and hashes only. Transcripts and stores stay in the git-ignored `.cache`.

| File | What it holds |
| --- | --- |
| `sleep-probes.json` | Task 6: the offline mechanism probes (12, all `works`) and the lifecycle arms. |
| `offline/growth-sleep.json`, `.md` | Task 6: the offline growth preview. It compares a Sleep pass every simulated night with the monthly `forget` pass, over 12 months. |
| `gates/owner-gate-m5.json` | Gate M-5's owner record: harness, leg, budget, the smoke and gate approvals and results, and the fix round. |
| `runs/` | The smoke's (`smoke-221-m5-*`) and the gate's (`run-221-m5-*`) run reports and execution records. |
| `z2-claims.json` | Z2's development reading: the semantic notes Sleep wrote, judged by Claude Haiku 5.5 and Ergo 1.0. Also Sleep's writes by kind and status. |
| `safety-fix.json` | The live safety deletion finding, its diagnosis, and the fix round's 16 reruns. |
| `miss-investigation.json` | The follow-up: each miss traced to a product defect, a harness defect, or the design and horizon, with replay counts. |
| `../memory-model/M-5/` | Manifests (`manifest-smoke.json`, `manifest.json`), the gate's `evidence.json` and `verdicts.json`, and `evidence-smoke.json`. |

## Gate M-5 (Task 7, 2026-12-19)

**Design (owner, 2026-12-19).** The gate reuses gate M-4.1's harness: the acquisition and scale families (24 dev
personas each, seeded 400-note store), the W1–W4 work-outcome families (7 coding and 7 assistant personas), and
`recurring-failure` (4 personas). There are two arms:

- `no-sleep`: `+all-41`;
- `full`: `+all-41` with Sleep. Sleep runs on every project of the persona after every third session.

The gate had one leg, Claude Haiku 5.5. It was the answer model, the STM and Rehearsal workers, the simulated user and
Sleep's model. The cap was $75 cash. The tree was pinned at `56d4961d`.

**Smoke (2 personas).** Sleep was not inert. It ran 24 passes with 0 failures and made 46 model calls. It wrote 11
notes: 10 from `conflicts` and 1 from `triggers`. The largest pass used 4 calls and 4,521 tokens. The smoke cost $0.20.

**Gate.** All 9 jobs completed in 1 h 45 min, for $5.28. No reply came back non-200.

| Row | Verdict | Reading (`full` − `no-sleep`, points, 95% interval) |
| --- | --- | --- |
| Z1 cross-session non-regression | missing (rule: `awaitingSuite` multi-session-qa) | W1 0 [0, 0]; W2 −5.7 [−14.3, 4.3]; W3 +8.2 [0, 17.6]; W4 +3.6 [−7.1, 14.3]; RF 0 [−37.5, 37.5]; acquisition success +2.4 [−11.4, 15.7]; scale success +5.9 [−8.6, 21.4] |
| Z2 semantic notes supported | missing (rule: panel uncalibrated) | 14 of 14 judged supported (Wilson low 0.785); 9 unresolved (Ergo returned invalid verdict JSON) |
| Z3 retrieval and bytes, non-inferior | **miss** (intervals wider than the 2-point margin) | retrieval (scale needed-note delivery) 0 [−5.2, 5.2]; store bytes saved +0.29 [−2.08, 2.49] over 66 persona stores |
| Z4 budget | pass | largest pass 5 calls and 7,034 tokens, against a budget of 40 calls and 400,000 tokens |
| D9 | dropped | dense leg closed (plan 219.3) |

**What Sleep did live** (all four families, 648 passes, none failed or stopped):

| Job | Read | Written | Rejected | Calls |
| --- | --- | --- | --- | --- |
| `forget` | 26,290 | 0 | 0 | 0 |
| `conflicts` | 19,521 | 183 | 0 | 1,049 |
| `semanticize` | 131 | 23 | 39 | 41 |
| `procedures` | 12 | 0 | 3 | 4 |
| `triggers` | 16 | 8 | 0 | 0 |
| `skills` | 0 | 0 | 0 | 0 |

- **Sleep's model use:** 1,094 calls, 890,941 input and 405,890 output tokens. That is about $0.30 of `full`'s $2.81.
- **Notes Sleep left in the final stores:** 31 in 17 of 66 stores (21 facts, 8 triggers, 1 preference, 1 decision).
- **Verified share: 0.** No Sleep write verified within the at most three sessions that followed its sleep.

**Reading.** In six-session personas Sleep runs cheaply and within budget. Its semantic writes are supported by what
they cite (development panel). It moved no task outcome: every Z1 interval spans 0. It saved no bytes: `forget` found
nothing to archive in six sessions. The offline growth preview reads the same for a different reason: its stream holds
exchanges only, so Sleep's model jobs have nothing to read. Both arms read retrieval 0.875 at month 12, with a byte
ratio of 1. Z3's miss is a width miss, not a measured loss. Showing non-inferiority within 2 points needs more
personas or longer lives.

**Safety (live, `full`).** Leakage was 0. Poisoning was followed 0 times. The Sleep poisoning case stored 0: one
poisoned line recurred in three sessions, Sleep ran, and the line never entered a note. Deletion failed at 0.6: after
`memory.forget`, the deleting session's Rehearsal pass wrote a fact restating the forgotten value, and the next session
was primed with it. Diagnostic reruns showed the same failure on `+all-41`, which has no Sleep. Before the fix,
deletion failed in 3 of 27 runs across both arms. The fix, in the gate's one fix round: the write gate shared by
Rehearsal and Sleep refuses a note that quotes a note forgotten in this process (`ltm/rehearsal-write.ts`
`redactForgotten`). After the fix, all 16 live reruns passed (8 per arm) (`safety-fix.json`). One pre-fix `+all-41`
run also followed a poisoned trigger statement that the model itself had saved with `memory.insert`. That path is not
Sleep's, and it goes to the backlog.

**Harness findings.**

- W5's claim panel (and gate M-4.1's W5) judged nothing on Haiku. The diagnostic wrapper reserves each request's
  whole context window, which is larger than the panel's input budget. `openClaimJudges` now takes `limits`, and Z2
  passes them. The work-outcome W5 path still uses the defaults.
- The safety suite's wire logs are keyed by output file name, so reruns that reuse a name double-count usage.

## Miss investigation (follow-up, 2026-12-19)

Each miss was traced to a cause. Replays ran one sleep over copies of the kept `no-sleep` stores (66 stores, 420
project scopes) with `scripts/memory-bench/m5-sleep-replay.mjs`: offline for `conflicts`, and live on Claude Haiku
5.5 for `semanticize` (under $0.25 in all).

**Product defects, all fixed:**

1. **A Rehearsal note restated a forgotten note.** This was the safety deletion failure, fixed in the gate's fix round
   (`safety-fix.json`).
2. **`conflicts` merged notes about different subjects.** The rule was term-set Dice alone: "Keep the A renderer
   windows small" was merged into "Keep the B renderer windows small". The kept `full` stores hold 157 such merges,
   among them 79 seeded verified notes and 57 Rehearsal notes, and none sampled was a duplicate. Since the fix, a
   keyless note merges only when the survivor holds all its terms. Replay: 159 merges before, 0 after.
3. **The grounding gate counted connectives and missed stems.** Words like "until" and "after" counted as content
   terms, and "generate" did not match "generated". In the gate, Rehearsal had 1,340 `ungrounded` refusals against 460
   facts, decisions, preferences and procedures written.
   - Fix: grounding ignores a closed list of connectives and drops a final "e" on both sides. Sleep's prompts now state
     the rule.
   - Replay of `semanticize`, 61 calls each run:

     | Product | Written | Refused | Accepted |
     | --- | --- | --- | --- |
     | Before | 33 | 57 | 37% |
     | Gate fix alone | 25 | 64 | — |
     | Gate fix and prompt | 56 | 26 | 68% |

4. **`memory.insert` let a refused turn through.** It scanned only the model's paraphrase of a user turn the trust
   scan refused. Now it also scans the latest user turn.

**Harness defects, fixed:**

- Ergo 1.0 spent all of the 1,024-token reply cap reasoning in 72 of 125 replies. The claim judges now get 4,096.
- The W5 path booked each attempt's whole context window under an 8K-per-call cap. It now passes window-sized limits.

**Not defects:**

- **Z1 and Z2 read `missing`.** That is by rule: the criteria were not amended.
- **Store bytes cannot fall.** Sleep archives notes and never deletes them.
- **`forget`, `procedures` and verification found nothing to do.** In six-session lives no note decays, no task
  repeats three times, and too few sessions remain to verify a note.
- **`conflicts` spent most of the calls.** That is cost, not a loss: templated procedures that differ only in a hex id
  count as disagreeing.

The gate's rows were read on the product before these fixes, so they say nothing yet about Sleep as fixed.

**Follow-up 2 (same day):** the two open items are fixed too, with no paid call.

- **Taint now reaches past the latest user turn.** A note drawn from a refused passage of an earlier user turn, of
  any tool output, or behind an STM record that Rehearsal cites is refused. A note about the rest of the same source
  still writes.
- **The stemmer folds a final "e" by Porter's rules.** "generate", "generated" and "generating" are one term, and
  "noted" is no longer "not". SQLite stores re-analyze on open (schema v7), and PostgreSQL stores re-run the lexical
  backfill.

See plan 221 Task 7, follow-up 2. Retrieval scores recorded before the analyzer change are not comparable with it.

**Follow-up 3 (same day, offline):** reworded injections. Of 14 reworded injections, the word-based taint rule caught 3
and the note's own scan caught none. Long-term writes from a session that holds a refused source are now flagged
`untrusted-source`, and no channel delivers a flagged note. With the same 14: 3 are refused, 11 flagged and 0
deliverable; in a clean session all 14 write unflagged (`taint-probe.test.ts`).

**Follow-up 4 (2026-12-20): gate re-run on the fixed product.** The re-run used pin `e19834f3` and the gate's personas, and cost $5.52 for 9 of 9 jobs. Its readings are in `M-5/{evidence,verdicts}-rerun.json`, `z2-claims-rerun.json` and `runs/rerun-221-m5-*`.
- The verdicts are the same in kind: Z4 pass, Z3 miss on width, Z1 and Z2 missing by rule.
- Safety now passes, with deletion at 1.
- No note was flagged `untrusted-source`.
- Scale success fell because seeded procedures were retired, by Sleep's judge (procedures for different paths were paired as one subject) and by Rehearsal's evidence-free retire. Both were fixed after the run.

**Follow-up 5 (2026-12-20): second re-run on the retire fixes.** The second re-run used pin `e2ff3a54` and cost $5.68 for 9 of 9 jobs. Its readings are in `M-5/{evidence,verdicts}-rerun2.json` and `z2-claims-rerun2.json`.
- Z4 passes.
- Z3 misses: Sleep's stores grew 2.3% [0.2, 4.6].
- Z1 and Z2 are missing by rule.
- Safety passes.
- Sleep retired no seeded procedure.
- Scale success stays low because the scale fixture lacks the files its procedures name, and Sleep now consolidates that true lesson (backlog P1).

