# Task 11 trajectory memory

The synthetic AMA-shaped fixture replays three steps in one user message above the 2,000-character verbatim STM limit. It plants two state changes beyond the first 400 characters and a third observation that attempts to issue an instruction. The test reads the SQLite store and checks the exact before-and-after values in Rehearsal-generated facts.

| Measurement | Prior STM prompt | Prior Rehearsal prompt | Both changes |
| --- | ---: | ---: | ---: |
| STM records offered to Rehearsal | 1 | 3 | 3 |
| Planted state changes stored as facts | 0 | 0 | 2 |
| Trust refusals | 0 | 1 | 1 |
| Rehearsal passes | 1 | 1 | 1 |
| Rehearsal model calls | 2 | 2 | 2 |

Each control temporarily omits one trajectory instruction at module load. The scripted model exercises the STM-to-LTM path and the trust gate. The controls measure fixture behavior with scripted models.

Three attempted writes produced three `invalid` refusals. The pass counted one each under `cue_time`, `cues`, and `applies_to` and stored zero notes. A separate aggregation test confirmed that older ledgers still contribute their aggregate invalid counts and that new causes add across passes. The six gate M-3 refusals have no recorded cause. Zero live model calls.
