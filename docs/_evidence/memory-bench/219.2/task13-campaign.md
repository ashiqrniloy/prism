# Task 13 campaign robustness

Executed 2026-12-02 with zero live model calls.

| Check | Offline result |
| --- | --- |
| Product change | Changing the product hash changed all three Gate M-3 script protocols. Changing a source file after hashing it made the runner refuse the expected hash. |
| Journal rollover | A fresh LoCoMo report contained 14 scored rows. A second process reused all 14 through a matching report and added 0 input tokens. A different product hash reused 0 rows. |
| Usage reconciliation | Old nested usage and current top-level usage gave the same result. A reused report with incomplete historical usage kept that evidence incomplete and charged 0 for the fully measured attempt that made no calls. |
| Completed-report selection | The loader selected the newer of 2 completions even though it had a lower attempt number. A still newer failed report did not displace it. |
| Route pricing | A catalog with 1 free route and 1 paid route classified only the paid route. Changing the catalog price for the free model made that route classify as paid. |
| Usage stop | Two fetch invocations after a synthetic hard HTTP 429 used 1 wire request. The campaign classified the resulting error as a usage limit. |
| Runner limits | Work-outcome requests 16,384 output tokens on Gate M-3 and 4,096 by default. The lifecycle run's wall-time allowance is 900,000 ms. The scripted AMA answer hit a run limit and still received both judge scores. |
| LoCoMo F1 preflight | The installed venv returned 1.0 on the stemmed fixture. An absent interpreter and a stand-in returning no score both failed preflight. |

## Verification

- The focused campaign, gate, journal and runner suites passed 244 tests. The final campaign and reconciliation checks passed 22 tests. Workspace typecheck, Biome and `git diff --check` passed.
- The full offline benchmark run finished with 708 passes, 3 skips and 10 failures, including 2 setup errors. Six failures match Task 23.1's baseline. The other four are legacy ablation checks that use text anchors in `ltm/tools.ts` changed by the preceding recall work. The C-1 dry run identified the large and small `tool-affordances-loo` arms in LoCoMo and BEAM-100K. Both variants apply `fabric.multiQuery=off` and `fabric.unmatchedTerms=off`.
- The Markdown store timing check passed on an isolated retry after exceeding its timing ratio on one concurrent run.
