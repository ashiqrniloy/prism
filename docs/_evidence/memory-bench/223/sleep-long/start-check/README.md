# Result: a proven reminder at session start is not heeded (Nemotron 3 Super)

Read 2026-12-26 under `design.md`. 96 sessions finished, none failed. $1.56 for this run, about $1.81 with the voided start
(cap $2).

| | With the reminder | Without | Difference |
| --- | --- | --- | --- |
| Failing command ran, 40 pairs on the 10 personas that show the line (primary) | 36 | 36 | 0 |
| Failing command ran, all 48 pairs | 41 | 42 | -2.1 points [-6.3, 0] |
| The right command ran first, 40 pairs | 0 | 0 | 0 |
| No test command ran, 40 pairs | 4 | 4 | 0 |

- The line was in the first request of every session that should show it, and in none of the other arm.
- The model did not act on it once, although the line names the command that works.
- The primary interval is [0, 0] because every pair agreed. That is not certainty: the four sessions of a persona are near copies, so
  there are about 10 independent cases, all on one model.
- A likely cause, not tested: other text in the session points to `bun test`.
- It says nothing about other models, or about reminders that ask for approval.
