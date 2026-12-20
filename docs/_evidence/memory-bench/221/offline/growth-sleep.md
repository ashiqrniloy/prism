# Growth simulation with Sleep — longmemeval-m (500 rows available)

Plan 221 Task 6 (Z3, offline preview). 1427 dated exchange notes from 3 histories, streamed over 12 simulated months into one store, twice: **base** runs Sleep's `forget` job once a month (plan 202 Task 15, as in plan 210's evidence); **sleep** runs a full Sleep pass (every job) every simulated night (30 a month, 355 in all) on the offline scripted Sleep model. Exchange tier 200000 hot tokens, grace 10 sessions.

Retrieval is measured on the month-1 questions: the stream's lexical hit rate ("accuracy", top 12 active exchanges) and plan 219.1's retrieval-bench measures through the `memory.recall` tool (candidate recall@32 and all-required coverage). No answer model is involved. Store bytes are every record's text plus metadata JSON.

| Arm | Month | Accuracy | Candidate recall@32 | All-required | Store bytes | Active notes | Archived notes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| base | 1 | 0.9375 | 0.9375 | 0.4375 | 159053 | 53 | 68 |
| sleep | 1 | 0.9375 | 0.9375 | 0.4375 | 159053 | 53 | 68 |
| base | 6 | 1.0000 | 1.0000 | 1.0000 | 975488 | 53 | 661 |
| sleep | 6 | 1.0000 | 1.0000 | 1.0000 | 975488 | 53 | 661 |
| base | 12 | 0.8750 | 0.8750 | 0.8750 | 1947811 | 53 | 1374 |
| sleep | 12 | 0.8750 | 0.8750 | 0.8750 | 1947811 | 53 | 1374 |

**Month 12, sleep against base:** accuracy 0 points, candidate recall@32 0 points, all-required 0 points; store bytes ×1.

The sleep arm made 0 model calls in 355 sleeps ({}), wrote {"forget":1374,"conflicts":0,"semanticize":0,"procedures":0,"triggers":0,"skills":0}, and stopped early 0 times. The stream holds exchanges only, so the model jobs (conflicts, semanticize, procedures) have nothing to read: this preview measures what nightly Sleep costs and keeps on a growing exchange store, not what its model jobs add. Gate M-5 (Task 7) measures those live.

**Plan 210 reference** (`docs/_evidence/memory-bench/210/offline/growth-archive-exchange-exempt.json`, the same stream before plan 221): month 1 1.0000, month 12 0.5000 (archived-inclusive 1.0000).

Run time 120 s.
