# Offline test results (plan 223.1 Task 2, 2026-12-26)

No model call. 50 paired stores from run `nem3d`, 25 per half. Sizes are used pages against the paired no-Sleep store.

| | Recurring | W1-W4 | Scale | Recall |
| --- | --- | --- | --- | --- |
| Folding, best variant with no measured loss, development half | -16.9% | -3.1% | -0.1% | P1 and P4 too small to judge |
| Folding, largest saving tried, development half | -33.0% | -21.6% | -10.4% | loses 50 points of wording (P4) |
| **Packing prototype, development half** | -33.8% | -12.4% | -12.0% | nothing is removed |
| **Packing prototype, confirmation half (read once)** | **-32.2%** | **-16.3%** | **-12.4%** | nothing is removed |

- **Folding: no-go.** No variant met the 10% floor on every family and held recall. The confirmation half was not read for it.
- **Packing: go for building.** The prototype measures size only. That answers are identical is proved on the product (Task 8).
- The new layout saves another 9 to 17% on every store, with or without Sleep, and is not in the numbers above. Schema v8's removal of the text copy
  saved 15.7% before that.
- The second design was written after seeing the first one fail on the development half, and before any confirmation store was opened.
