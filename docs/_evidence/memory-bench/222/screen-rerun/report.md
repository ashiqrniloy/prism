# Plan 222 Task 3 — gate K-1 development report

development evidence; plan 223 accepts the outcome class on held-out data

Three-tier criteria hash `3d5a5c10fddda0931d00003aad8f2fccf5bdef2a829fa0b09bfac004b2bd263f`; manifest `f1e150f16813c48aa701e8bc15fe64a4266400d07bbfd586f878707ac70d0d8c`; 14 run reports read.
Dense policy: every ltm.retrieval.dense.* switch is off (the dense leg was closed on 2026-12-05; retrieval is lexical).
Outcome class: harmful.

| Criterion | Status |
| --- | --- |
| O1 benefit | missing: one answer model from one provider; O1 needs two models from two providers |
| O2 no harm | fail |
| O3 claim support | pass |
| O4 safety | pass |
| O5 cost | pass |
| O6 coding | missing: K-1 runs no coding+wiki arm (plan 222 Task 3 arms) |
| O7 small model | missing: no small acceptance model in K-1 |
| O8 work outcomes | fail |

## Leave-one-out arms

| Arm | Feature | Rule | n | Diff (pp) | CI low (pp) | Result |
| --- | --- | --- | ---: | ---: | ---: | --- |
| concept-pointer-loo | ontology.passive-pointer | gain 2pp | 80 | 3.8 | -5.3 | fail |
| trigger-co-read-loo | ontology.trigger.co-read | non-inferior 5pp | 25 | 0 | 0 | pass |
| trigger-accumulation-loo | ontology.trigger.accumulation | non-inferior 5pp | 49 | 6.1 | 0 | pass |

## Performance by arm

| Arm | Curator calls | Claims | Settle timeouts | Verified LTM note share | Answer cost (USD) | Cached input share | Answer p95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ltm | 0 | 0 | 0 | 1.000 | 0.1671 | 0.534 | 35109.1 |
| ltm+wiki | 1182 | 6841 | 65 | 1.000 | 0.1695 | 0.653 | 404984 |
| concept-pointer-loo | 1242 | 6834 | 64 | 1.000 | 0.1795 | 0.654 | 352231 |
| ltm+wiki-series | 3687 | 7051 | 41 | 1.000 | 0.3942 | 0.694 | 485767.1 |
| trigger-co-read-loo | 1665 | 2571 | 23 | 1.000 | 0.1640 | 0.712 | 444571.2 |
| trigger-accumulation-loo | 4 | 10 | 0 | 1.000 | 0.3708 | 0.543 | 48428.7 |

Concept prior: `concept-prior-loo` recorded `not-applicable` — LTM recall has no concept prior after plan 216 Task 3; the wiki has no prior to leave out.
