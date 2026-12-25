# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 574351; cache read: 352023; ratio: 0.6129.
Attempt: 222-screen.ltm.memoryagentbench-cr@1; usage complete: true; resumed results: 0.
Tool calls: 90 (4.50/q); recall calls: 108; snippet tokens: 74798; recall@k: 0.9000.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 1854823.8 ms at concurrency 4 (initial 4); end-to-end questions p50 22152.3 ms / p95 1759419.6 ms; ingestion n=20 p50/p95/mean 7293/1742754.5/186089.4 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=20 p50/p95/mean 10900.7/28079.8/12782 ms; evaluation n=20 p50/p95/mean 0/0.1/0.1 ms; solver 71x p50 2296.8ms.
USD: campaign 0.037032; product measured/cold/warm 0.037032/0.085332/0.037032; evaluation 0.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 10 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 10 | 1.0000 | n/a | 0.8000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.
