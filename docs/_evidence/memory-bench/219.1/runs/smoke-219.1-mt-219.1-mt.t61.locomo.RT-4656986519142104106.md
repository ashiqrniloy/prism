# Memory benchmark: locomo / full-r

Status: partial. Input: 72576; cache read: 39808; ratio: 0.5485.
Attempt: 219.1-mt.t61.locomo.RT@1; usage complete: true; resumed results: 0.
Tool calls: 12 (6.00/q); recall calls: 14; snippet tokens: 2204; recall@k: 0.5000.
Judge: anthropic/claude-haiku-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 73530.3 ms at concurrency 2 (initial 2); end-to-end questions p50 61023.4 ms / p95 72489.2 ms; ingestion n=0 p50/p95/mean n/a/n/a/n/a ms; restore n=2 p50/p95/mean 2237.8/2428.8/2333.3 ms; answer n=2 p50/p95/mean 29928.4/43232.9/36580.7 ms; evaluation n=2 p50/p95/mean 10779/13022.1/11900.6 ms; judge 4x p50 1936.3ms, rehearsal 2x p50 4504.8ms, solver 14x p50 4411.9ms, stm 2x p50 7682.2ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 0.0000 | 0.07407407407407407 | 1.0000 | 0.5 | 0 | 0.0000 |
| temporal | 1 | 0.0000 | 0.09090909090909091 | 0.0000 | 0 | 0 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.
