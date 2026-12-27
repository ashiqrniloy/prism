# Memory benchmark: locomo / full-r

Status: completed. Input: 67684; cache read: 33530; ratio: 0.4954.
Attempt: 223-adevs.locomo.full-r@1; usage complete: true; resumed results: 0.
Tool calls: 1 (0.50/q); recall calls: 3; snippet tokens: 3751; recall@k: 1.0000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 50945 ms at concurrency 4 (initial 4); end-to-end questions p50 41419.1 ms / p95 46567.1 ms; ingestion n=2 p50/p95/mean 10694.1/10715.3/10704.7 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=2 p50/p95/mean 3014.2/4991.2/4002.7 ms; evaluation n=2 p50/p95/mean 10142.7/17225.6/13684.2 ms; judge 4x p50 2367.6ms, rehearsal 5x p50 1696.5ms, solver 3x p50 1918.8ms, stm 3x p50 3059ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 0.0000 | 0.07692307692307693 | 1.0000 | 0.5 | 0 | 0.0000 |
| temporal | 1 | 1.0000 | 0.2857142857142857 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.
