# Memory benchmark: locomo / fabric-x-tools

Status: completed. Input: 21860; cache read: 13713; ratio: 0.6273.
Attempt: 223-adevs.locomo.P@1; usage complete: true; resumed results: 0.
Tool calls: 1 (0.50/q); recall calls: 3; snippet tokens: 3619; recall@k: 1.0000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 34568.6 ms at concurrency 4 (initial 4); end-to-end questions p50 22909.7 ms / p95 30071.5 ms; ingestion n=2 p50/p95/mean 11179.8/11204.7/11192.3 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=2 p50/p95/mean 2994.5/4627.3/3810.9 ms; evaluation n=2 p50/p95/mean 7077.3/13850.3/10463.8 ms; judge 4x p50 1954.3ms, solver 3x p50 2291.6ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 0.0000 | 0.13333333333333333 | 1.0000 | 0.5 | 0 | 0.0000 |
| temporal | 1 | 1.0000 | 0.2777777777777778 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.
