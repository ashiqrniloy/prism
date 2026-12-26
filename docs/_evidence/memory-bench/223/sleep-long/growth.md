# Why stores grow with Sleep (plan 223 Task 0.6 follow-up, 2026-12-26)

Read offline from the kept `nem3d` stores: 50 personas, paired, no model call. Sizes are bytes; row bytes are the content of
`semantic_memory` rows, without index and page overhead.

| | Recurring failure | W1-W4 | Scale |
| --- | --- | --- | --- |
| Personas | 12 | 14 | 24 |
| File size, no Sleep to Sleep | 4,206,592 to 4,595,712 | 2,326,528 to 2,510,848 | 17,166,336 to 17,719,296 |
| Difference, total | +389,120 | +184,320 | +552,960 |
| Difference after `VACUUM` of copies | +335,872 | +200,704 | +589,824 |
| Row bytes of notes Sleep wrote | 111,732 | 60,241 | 274,806 |
| of which note text | 10,434 | 6,465 | 21,537 |
| Rows Sleep left archived or retired, still stored | 79,006 | 0 | 415,548 |

**Cause.** Sleep adds and does not replace.

1. `semanticize` and `procedures` write a new note and keep every source episode. 577 of 712 episodes are cited by a Sleep note, and
   451 of those are still active.
2. `forget` changes a status. No Sleep job deletes a row, shortens one, or takes it out of the search index.
3. Duplicate merging never reads episodes or exchanges, and needs one note to hold every word of the other. `conflicts` wrote 53
   times in 543 calls.
4. The capacity limits (500 notes or 60,000 tokens a project, 200 episodes, 200,000 tokens of exchanges) were not a pressure at
   this size. `forget` archived only by disuse.
5. A Sleep note is mostly bookkeeping: 9% of its row bytes are its text. The rest is evidence ids (stored twice), use history, cues and
   search copies.

`VACUUM` does not remove the difference, so it is not free space left in the file.

**What the stores hold** (Sleep arm, share of row bytes)

| | Recurring failure | W1-W4 | Scale |
| --- | --- | --- | --- |
| Exchanges (verbatim) | 58% | 50% | 16% |
| Active episodes a Sleep note cites | 20% | 23% | 7% |
| Other active episodes | 10% | 7% | 1% |
| Archived or retired | 4% | 0% | 4% |
| Sleep's active notes | 6% | 8% | 2% |
| Everything else (on scale, the seeded notes) | 3% | 12% | 69% |

**What replacing could save, at most.** Removing the episodes a Sleep note cites and everything archived or retired would leave row bytes
about 17% (recurring failure), 15% (W1-W4) and 9% (scale) below the no-Sleep arm. This assumes nothing in those episodes is worth
keeping beyond Sleep's note, which is not tested. Exchanges are the larger part and are not in this figure.

Of Sleep's facts and procedures, 111 of 246 were used in a later session and 50 are verified.
