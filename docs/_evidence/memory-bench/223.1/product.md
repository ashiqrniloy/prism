# The built pack job, read offline (plan 223.1 Task 8)

Written by `scripts/memory-bench/pack-check.mjs --write`. 50 store pairs of run `nem3d`, copies only, kept files unchanged. No
model call. Result against `design-2.md`: **pass**.

| Rule | Limit | Read | |
| --- | --- | --- | --- |
| Size, Recurring, worse half | at least 10% saved | 32.66% | pass |
| Size, W1-W4, worse half | at least 10% saved | 13.78% | pass |
| Size, Scale, worse half | at least 0% saved | 16.06% | pass |
| Answers that differ | 0 | 0 of 49482 | pass |
| Exported records that differ | 0 | 0 of 12244 | pass |
| Median `memory.recall`, largest scale stores | 7.117 ms | 6.366 ms | pass |

## Size: used pages after a rewrite, KiB

"Saved" is the packed Sleep store against the paired no-Sleep store, both in the new layout.

| Stores | Pairs | No-Sleep | Sleep, unpacked | Sleep, packed | **Saved** | Saved by packing alone | Pairs where Sleep is larger |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Recurring, development | 6 | 1,388 | 1,416 | 896 | **35.45%** | 36.72% | 0 |
| Recurring, confirmation | 6 | 1,384 | 1,496 | 932 | **32.66%** | 37.7% | 0 |
| Recurring, both | 12 | 2,772 | 2,912 | 1,828 | **34.05%** | 37.23% | 0 |
| W1-W4, development | 7 | 784 | 820 | 676 | **13.78%** | 17.56% | 1 |
| W1-W4, confirmation | 7 | 812 | 848 | 680 | **16.26%** | 19.81% | 0 |
| W1-W4, both | 14 | 1,596 | 1,668 | 1,356 | **15.04%** | 18.71% | 1 |
| Scale, development | 12 | 5,480 | 5,632 | 4,600 | **16.06%** | 18.32% | 0 |
| Scale, confirmation | 12 | 5,504 | 5,608 | 4,580 | **16.79%** | 18.33% | 0 |
| Scale, both | 24 | 10,984 | 11,240 | 9,180 | **16.42%** | 18.33% | 0 |

## The layout alone: schema 7 to schema 8, used pages, KiB. Not credited to Sleep

| Stores | No-Sleep, schema 7 | No-Sleep, schema 8 | Saved | Sleep, schema 7 | Sleep, schema 8 | Saved |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Recurring, development | 1,816 | 1,388 | 23.57% | 1,896 | 1,416 | 25.32% |
| Recurring, confirmation | 1,816 | 1,384 | 23.79% | 2,052 | 1,496 | 27.1% |
| Recurring, both | 3,632 | 2,772 | 23.68% | 3,948 | 2,912 | 26.24% |
| W1-W4, development | 1,096 | 784 | 28.47% | 1,192 | 820 | 31.21% |
| W1-W4, confirmation | 1,096 | 812 | 25.91% | 1,188 | 848 | 28.62% |
| W1-W4, both | 2,192 | 1,596 | 27.19% | 2,380 | 1,668 | 29.92% |
| Scale, development | 7,872 | 5,480 | 30.39% | 8,140 | 5,632 | 30.81% |
| Scale, confirmation | 7,844 | 5,504 | 29.83% | 8,200 | 5,608 | 31.61% |
| Scale, both | 15,716 | 10,984 | 30.11% | 16,340 | 11,240 | 31.21% |

## The file as the product leaves it, KiB, with no rewrite of ours

| Stores | Sleep, as kept (schema 7) | No-Sleep, opened | Sleep, opened | Sleep, packed | Saved vs no-Sleep | Saved vs the kept file |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Recurring, development | 2,144 | 1,388 | 1,416 | 896 | 35.45% | 58.21% |
| Recurring, confirmation | 2,344 | 1,384 | 1,496 | 932 | 32.66% | 60.24% |
| Recurring, both | 4,488 | 2,772 | 2,912 | 1,828 | 34.05% | 59.27% |
| W1-W4, development | 1,232 | 784 | 820 | 676 | 13.78% | 45.13% |
| W1-W4, confirmation | 1,220 | 812 | 848 | 680 | 16.26% | 44.26% |
| W1-W4, both | 2,452 | 1,596 | 1,668 | 1,356 | 15.04% | 44.7% |
| Scale, development | 8,660 | 5,480 | 5,632 | 4,704 | 14.16% | 45.68% |
| Scale, confirmation | 8,644 | 5,504 | 5,608 | 4,772 | 13.3% | 44.79% |
| Scale, both | 17,304 | 10,984 | 11,240 | 9,476 | 13.73% | 45.24% |

## Answers, packed against unpacked

The whole returned text, character for character. `Date` stood still at 2026-12-26T12:00:00.000Z for both copies; nothing else was
frozen or normalised. "Structured" is the tool's JSON value beside the text; it does not decide.

| Set | Compared | Found something | Tool errors | Text differs | Structured differs |
| --- | ---: | ---: | ---: | ---: | ---: |
| P2 | 706 | 706 | 0 | 0 | 0 |
| P3 | 12044 | 12044 | 0 | 0 | 0 |
| note | 12244 | 12244 | 0 | 0 | 0 |
| archived | 12244 | 12244 | 0 | 0 | 0 |
| read | 12244 | 12242 | 0 | 0 | 0 |

`archived` (first line with `includeArchived`) and `read` (`memory.read`) are beyond the registered sets. Stores whose counters, invalidations,
marks or association edges differ: none (the job's own status mark apart). Notes left plain by the job: 0.

## Speed, median ms

6 scale stores with the most notes (ns34: 477, ns24: 476, ns26: 476, ns4: 476, ns15: 475, ns25: 474), 5 rounds of up to 60 registered queries a store, the copies in turn, load average 48.9 / 39 / 36.9 on 16 cores.

| | Reads | Unpacked | Packed | Change | Limit |
| --- | ---: | ---: | ---: | ---: | --- |
| `memory.recall`, every query once after opening | 1800 | 5.117 | 6.366 | 24.4% (1.249 ms) | 7.117: pass |
| `memory.recall`, the same queries again | 1800 | 4.34 | 5.273 | 21.5% (0.933 ms) | 6.34: pass |
| The first recall after opening (reported apart) | 30 | 7.391 | 9.919 | 34.2% (2.528 ms) | 9.391: **miss** |
| Opening the store | 30 | 2.657 | 2.558 | -3.7% (-0.099 ms) | none |

One pack of a whole store: median 297.1 ms, at most 869.5 ms (30 runs).

## Growth stream on SQLite: 1427 exchanges in one scope, twelve months

| Arm | File, KiB | Used, KiB | Month 1 all-required | Month 6 | Month 12 | Month 12 recall@32 | Sleeps | Sleep time, s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Monthly `forget` only | 5,964 | 5,756 | 0.4375 | 0.9375 | 0.9375 | 0.9375 | 12 | not timed |
| Sleep every night, no `pack` | 5,864 | 5,756 | 0.4375 | 0.9375 | 0.9375 | 0.9375 | 355 | 125 |
| Sleep every night, with `pack` | 2,120 | 2,044 | 0.4375 | 0.9375 | 0.9375 | 0.9375 | 355 | 93.9 |
| The unpacked store, packed once at the end | 2,044 | 2,044 | | | | | | |

Every question's reading is the same with and without `pack` at months 1, 6 and 12. Packed once against unpacked: 0 of 1427 records and
0 of 1831 answers differ.

| One scope of 1427 notes, median ms | Reads | Unpacked | Packed | Change | Limit, for scale only |
| --- | ---: | ---: | ---: | ---: | --- |
| `memory.recall`, every query once after opening | 180 | 45.045 | 28.933 | -35.8% (-16.111 ms) | 54.053: pass |
| `memory.recall`, the same queries again | 180 | 38.894 | 26.113 | -32.9% (-12.78 ms) | 46.672: pass |
| The first recall after opening | 3 | 52.357 | 42.011 | -19.8% (-10.346 ms) | 62.828: pass |
| Opening the store | 3 | 23.966 | 11.778 | -50.9% (-12.188 ms) | none |

## Criteria rows

- Z3: `pass` (retrieval pass, store-bytes.recurring pass, store-bytes.w1-w4 pass, store-bytes.scale pass)
- Z5: `pass` (answers pass, records pass)

Z3's retrieval test reads the growth stream's 16 questions at month 12, nightly Sleep against the monthly `forget`. It is not one of design-2's rules.
