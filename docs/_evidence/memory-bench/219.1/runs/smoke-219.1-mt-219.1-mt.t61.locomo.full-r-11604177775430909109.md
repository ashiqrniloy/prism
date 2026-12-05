# Memory benchmark: locomo / full-r

Status: partial. Input: 48363; cache read: 21760; ratio: 0.4499.
Attempt: 219.1-mt.t61.locomo.full-r@1; usage complete: true; resumed results: 0.
Tool calls: 7 (3.50/q); recall calls: 9; snippet tokens: 2163; recall@k: 0.5000.
Judge: anthropic/claude-haiku-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 86640.9 ms at concurrency 2 (initial 2); end-to-end questions p50 45457 ms / p95 85086.1 ms; ingestion n=0 p50/p95/mean n/a/n/a/n/a ms; restore n=2 p50/p95/mean 5649.1/5882.4/5765.8 ms; answer n=2 p50/p95/mean 6239.8/45526.9/25883.4 ms; evaluation n=2 p50/p95/mean 12073.2/16709.4/14391.3 ms; judge 4x p50 1266.1ms, rehearsal 2x p50 5702.9ms, solver 9x p50 4744.9ms, stm 2x p50 4711.1ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 0.0000 | 0.16666666666666666 | 1.0000 | 0.5 | 0 | 0.0000 |
| temporal | 1 | 0.0000 | 0 | 0.0000 | 0 | 0 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.
