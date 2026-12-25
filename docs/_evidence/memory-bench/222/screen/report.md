# Plan 222 Task 3 — gate K-1 development report

development evidence; plan 223 accepts the outcome class on held-out data

Three-tier criteria hash `3d5a5c10fddda0931d00003aad8f2fccf5bdef2a829fa0b09bfac004b2bd263f`; manifest `aab3f9604b821bc3b6baee516c19902d4837d8f25af537c0256c0880417594cc`; 12 run reports read.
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
| trigger-co-read-loo | ontology.trigger.co-read | non-inferior 5pp | 24 | 4.2 | 0 | pass |
| trigger-accumulation-loo | ontology.trigger.accumulation | non-inferior 5pp | 24 | 4.2 | 0 | pass |
| concept-pointer-loo | ontology.passive-pointer | gain 2pp | 24 | 8.3 | 0 | fail |

## Performance by arm

| Arm | Curator calls | Claims | Settle timeouts | Verified LTM note share | Answer cost (USD) | Cached input share | Answer p95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ltm | 0 | 0 | 0 | 1.000 | 0.0438 | 0.600 | 28079.8 |
| ltm+wiki | 171 | 630 | 7 | 1.000 | 0.0408 | 0.667 | 92609.2 |
| trigger-co-read-loo | 161 | 485 | 16 | 1.000 | 0.0745 | 0.653 | 189804.4 |
| trigger-accumulation-loo | 0 | 0 | 0 | 1.000 | 0.0525 | 0.620 | 109128.3 |
| concept-pointer-loo | 170 | 609 | 7 | 1.000 | 0.0472 | 0.649 | 84917.9 |

Concept prior: `concept-prior-loo` recorded `not-applicable` — LTM recall has no concept prior after plan 216 Task 3; the wiki has no prior to leave out.
